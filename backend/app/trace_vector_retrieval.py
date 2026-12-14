"""Exact cosine retrieval over historical subtask embeddings, without LLM reranking."""

import argparse
import hashlib
import json
import tempfile
import threading
import time
from functools import lru_cache
from pathlib import Path

import httpx
import numpy as np
from pydantic import SecretStr

from app.model_transport import AuthMode, ModelMode, auth_headers, endpoint_url
from app.trace_retrieval import UTILITY_WEIGHT, clean, connect, eligible_cards
from app.trace_coverage import select_coverage


TEMPLATE_VERSION = 'goal-constraints-observations-v2'
QUERY_INSTRUCTION = ('Retrieve execution experience that helps achieve the current goal under the original task '
                     'constraints and observed state, resolving the remaining questions. '
                     'Historical failed calls and their evidenced repairs can be useful.')


def document_text(card):
    # Only observations available BEFORE the historical subtask; no final outputs.
    prior = '\n'.join(row['excerpt'] for row in card.get('observed_before', []))
    return '\n'.join([
        'Task: ' + clean(card['title'])[:512] + '\n' + clean(card['instruction'])[:4096],
        'Success criteria: ' + clean(card.get('success_criteria', ''))[:1024],
        'Environment: ' + card['service'],
        'Prior observations: ' + clean(prior)[-6000:],
    ])


def bounded_text(value, limit):
    text = clean(value)
    if len(text) <= limit:
        return text
    marker = ' [... middle omitted; full source in frozen context ...] '
    size = (limit - len(marker)) // 2
    return text[:size] + marker + text[-size:]


def query_text(request):
    state = request['state']
    questions = state.get('unresolved_questions', [])
    return '\n'.join([
        f'Instruct: {QUERY_INSTRUCTION}',
        'Query: Task: ' + bounded_text(state.get('subtask_goal', request['description']), 1200),
        'Original task constraints: ' + bounded_text(state.get('task_constraints', request.get('constraints', '')), 2400),
        'Current environment facts: ' + bounded_text(json.dumps(state.get('environment', {}), ensure_ascii=False), 600),
        'Known facts / actual calls and results: ' + clean(state.get('text', ''))[:4200],
        'Unresolved questions: ' + clean(' '.join(q['question'] for q in questions))[:1000],
        'Environment: ' + request.get('service', ''),
    ])


def normalized(vectors, rows, dimensions):
    matrix = np.asarray(vectors, dtype=np.float32)
    if matrix.shape != (rows, dimensions) or not np.isfinite(matrix).all():
        raise ValueError('Invalid embedding shape or non-finite values')
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    if not np.isfinite(norms).all() or np.any(norms <= 0):
        raise ValueError('Invalid embedding norm for cosine retrieval')
    return matrix / norms


class EmbeddingClient:
    def __init__(self, base_url, model, *, mode: ModelMode = 'local', api_key: SecretStr = SecretStr(''),
                 auth_mode: AuthMode = 'bearer', revision: str = ''):
        self.endpoint = endpoint_url(base_url, '/embeddings')
        self.model, self.mode, self.revision = model, mode, revision
        self.headers = auth_headers(api_key, auth_mode)
        self._api_identity = None

    def _embeddings(self, texts):
        with httpx.Client(timeout=60, trust_env=False) as client:
            response = client.post(self.endpoint, headers=self.headers, json={'model': self.model, 'input': texts})
            response.raise_for_status()
            return response.json()

    @staticmethod
    def _vectors(value, rows):
        data = sorted(value['data'], key=lambda row: row['index'])
        if [row['index'] for row in data] != list(range(rows)):
            raise ValueError('Embedding response has missing or duplicate input indices')
        return [row['embedding'] for row in data]

    def identity(self):
        if self.mode == 'api':
            # Standard Embeddings APIs expose dimensions in the vectors themselves.
            if self._api_identity is None:
                value = self._embeddings(['TraceRace embedding dimension check'])
                vectors = self._vectors(value, 1)
                dimensions = len(vectors[0])
                normalized(vectors, 1, dimensions)
                self._api_identity = {
                    'mode': 'api', 'model': self.model, 'served_model': value.get('model', self.model),
                    'dimensions': dimensions, 'revision': self.revision,
                    'endpoint_sha256': hashlib.sha256(self.endpoint.encode()).hexdigest(),
                }
            return self._api_identity

        base = self.endpoint.removesuffix('/embeddings').removesuffix('/v1')
        with httpx.Client(timeout=60, trust_env=False) as client:
            response = client.get(base + '/healthz', headers=self.headers)
            response.raise_for_status()
            value = response.json()
        identity = {key: value[key] for key in ('model', 'revision', 'dimensions', 'max_length')}
        if identity['model'] != self.model or not identity['revision'] or identity['dimensions'] <= 0:
            raise ValueError('Embedding service identity does not match configuration')
        return identity

    def encode(self, texts, identity):
        value = self._embeddings(texts)
        vectors = self._vectors(value, len(texts))
        if self.mode == 'api':
            changed = (value.get('model', self.model) != identity['served_model']
                       or any(len(vector) != identity['dimensions'] for vector in vectors))
            if changed and self._api_identity is identity:
                self._api_identity = None
        else:
            changed = any(value.get(key) != expected for key, expected in identity.items())
        if changed:
            raise ValueError('Embedding model changed during retrieval; rebuild the vector index')
        return normalized(vectors, len(texts), identity['dimensions'])


class CosineRetriever:
    def __init__(self, database, encoder, cache_dir):
        self.database, self.encoder, self.cache_dir = Path(database), encoder, Path(cache_dir)
        self.lock = threading.Lock()
        self.cached = None

    def prepare(self):
        """Build/load the offline document vectors; fingerprint all inputs and the encoder."""
        with self.lock:
            identity = self.encoder.identity()
            with connect(self.database) as db:
                cards = {row['id']: json.loads(row['card'])
                         for row in db.execute('SELECT id,card FROM fragments ORDER BY id')}
            if len({c['fragment_id'] for c in cards.values()}) != len(cards):
                raise ValueError('Duplicate historical fragment IDs')
            texts = [document_text(card) for card in cards.values()]
            digest = hashlib.sha256(json.dumps({
                'template': TEMPLATE_VERSION, 'query_instruction': QUERY_INSTRUCTION,
                'encoder': identity, 'cards': cards, 'documents': texts,
            }, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
            if self.cached is not None and self.cached['fingerprint'] == digest:
                return self.cached, False
            cache_file = self.cache_dir / (digest + '.npz')
            matrix = None
            if cache_file.is_file():
                # Corrupt caches are reported, never used as plausible search results.
                with np.load(cache_file, allow_pickle=False) as saved:
                    if str(saved['fingerprint'].item()) != digest:
                        raise ValueError('Vector cache fingerprint mismatch')
                    matrix = normalized(saved['vectors'], len(cards), identity['dimensions'])
            built = matrix is None
            if built:
                batches = [self.encoder.encode(texts[start:start + 8], identity)
                           for start in range(0, len(texts), 8)]
                matrix = (normalized(np.concatenate(batches), len(cards), identity['dimensions'])
                          if batches else np.empty((0, identity['dimensions']), dtype=np.float32))
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                temporary = None
                try:
                    with tempfile.NamedTemporaryFile(dir=self.cache_dir, suffix='.npz', delete=False) as handle:
                        temporary = Path(handle.name)
                        np.savez(handle, fingerprint=digest, vectors=matrix)
                    temporary.replace(cache_file)
                finally:
                    if temporary is not None:
                        temporary.unlink(missing_ok=True)
            self.cached = dict(fingerprint=digest, cards=cards, vectors=matrix, encoder=identity)
            return self.cached, built

    def search(self, request, *, min_similarity=None):
        started = time.perf_counter()
        state = request.get('state')
        if request.get('kind') != 'contextual' or not state or state.get('version') is None:
            raise ValueError('Cosine retrieval requires an explicit frozen contextual state version')
        top_k, limit = request.get('top_k', 3), request.get('candidate_limit', 30)
        if not 1 <= top_k <= limit <= 100:
            raise ValueError('Require 1 <= top_k <= candidate_limit <= 100')
        if min_similarity is not None and not -1 <= min_similarity <= 1:
            raise ValueError('Minimum cosine similarity must be between -1 and 1')
        prepared = time.perf_counter()
        index, built = self.prepare()
        preparation_ms = (time.perf_counter() - prepared) * 1000
        cards = index['cards']
        eligible = eligible_cards(cards, request)
        candidates, embedding_ms, cosine_ms = [], 0.0, 0.0
        if eligible:
            encoded = time.perf_counter()
            query = normalized(self.encoder.encode([query_text(request)], index['encoder']),
                               1, index['encoder']['dimensions'])[0]
            embedding_ms = (time.perf_counter() - encoded) * 1000
            scored = time.perf_counter()
            # Filter first, then score EVERY eligible fragment. BM25 never gates recall.
            positions = [i for i, key in enumerate(cards) if key in eligible]
            similarities = np.clip(index['vectors'][positions] @ query, -1.0, 1.0)
            for card, score in zip(eligible.values(), similarities.tolist()):
                if min_similarity is None or score >= min_similarity:
                    candidates.append(dict(card, cosine_similarity=score, relevance=score,
                                           rank_score=score, state_version=state['version']))
            candidates.sort(key=lambda c: (-c['cosine_similarity'], c['fragment_id']))
            candidates = candidates[:limit]
            # Utility only reranks the semantic candidate pool; vectors stay unchanged.
            for card in candidates:
                utility = request.get('utility', {}).get(card['trace_id'], 0.5)
                if not 0 <= utility <= 1:
                    raise ValueError('Trace utility must be between 0 and 1')
                card['utility_at_retrieval'] = utility
                card['rank_score'] = card['cosine_similarity'] + UTILITY_WEIGHT * (utility - 0.5)
            candidates.sort(key=lambda c: (-c['rank_score'], c['fragment_id']))
            cosine_ms = (time.perf_counter() - scored) * 1000
        selected = select_coverage(candidates, top_k, request.get('coverage'))
        return {
            'request': request, 'method': 'cosine', 'embedding_model': index['encoder']['model'],
            'utility_weight': UTILITY_WEIGHT,
            'query_template': TEMPLATE_VERSION, 'query_text': query_text(request),
            'encoder': index['encoder'], 'index_fingerprint': index['fingerprint'],
            'index_rebuilt': built, 'index_preparation_ms': preparation_ms,
            'query_embedding_ms': embedding_ms, 'cosine_ms': cosine_ms,
            'elapsed_ms': (time.perf_counter() - started) * 1000,
            'eligible_fragments': len(eligible), 'scored_fragments': len(eligible),
            'min_similarity': min_similarity, 'candidates': candidates, 'selected': selected,
            'status': 'candidates_found' if selected else 'no_candidates',
        }


@lru_cache(maxsize=4)
def retriever(database, base_url, model, cache_dir, **encoder_options):
    return CosineRetriever(database, EmbeddingClient(base_url, model, **encoder_options), cache_dir)


def search(database, request, *, base_url, model, cache_dir, min_similarity=None, **encoder_options):
    return retriever(str(database), base_url, model, str(cache_dir), **encoder_options).search(
        request, min_similarity=min_similarity)


if __name__ == '__main__':
    from app.config import Settings

    parser = argparse.ArgumentParser(description='Precompute historical subtask embeddings')
    parser.add_argument('--database', type=Path)
    args = parser.parse_args()
    settings = Settings()
    database = args.database or settings.trace_database_path
    if database is None:
        parser.error('Configure TRACERACE_TRACE_DATABASE_PATH or pass --database')
    started = time.perf_counter()
    index, built = retriever(str(database), cache_dir=str(settings.trace_vector_cache_dir),
                             **settings.embedding_options()).prepare()
    print(json.dumps({'fragments': len(index['cards']), 'encoder': index['encoder'],
                      'fingerprint': index['fingerprint'], 'rebuilt': built,
                      'elapsed_ms': (time.perf_counter() - started) * 1000}))
