"""Local Qwen embedding service; one forward pass, last-token pooling, L2 norm."""

import argparse
import hashlib
import logging
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field


class EmbeddingRequest(BaseModel):
    model: str
    input: list[str] = Field(min_length=1, max_length=128)


def model_revision(path: Path, max_length: int, device: str) -> str:
    digest = hashlib.sha256(f'last-token-l2-v1:{max_length}:{device}'.encode())
    files = [path / name for name in ('config.json', 'tokenizer_config.json', 'tokenizer.json')]
    files += sorted(path.glob('*.safetensors'))
    if not files[3:]:
        raise ValueError('Local safetensors embedding weights are required')
    for file in files:
        digest.update(file.name.encode())
        with file.open('rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
    return digest.hexdigest()


def create_embedding_app(model_path: Path, model_name: str, *, device='cuda',
                         max_length=4096, batch_size=8) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app):
        log = logging.getLogger("uvicorn.error")
        log.info("Importing PyTorch and Transformers (target device: %s)", device)
        import torch
        from transformers import AutoModel, AutoTokenizer

        if device == 'cuda' and not torch.cuda.is_available():
            raise RuntimeError('CUDA is unavailable for the embedding service')
        torch.set_num_threads(8)
        log.info("Loading tokenizer from %s", model_path)
        app.state.tokenizer = AutoTokenizer.from_pretrained(
            model_path, local_files_only=True, padding_side='left')
        log.info("Loading local weights for %s", model_name)
        model = AutoModel.from_pretrained(
            model_path, local_files_only=True, use_safetensors=True,
            torch_dtype=torch.bfloat16 if device == 'cuda' else torch.float32,
            attn_implementation='sdpa')
        log.info("Moving model to %s", device)
        app.state.model = model.to(device).eval()
        del model
        log.info("Computing the SHA-256 hash of the model files for the retrieval cache")
        app.state.identity = {
            'model': model_name, 'revision': model_revision(model_path, max_length, device),
            'dimensions': app.state.model.config.hidden_size, 'max_length': max_length,
        }
        app.state.lock = threading.Lock()
        log.info("Loaded %s with %s-dimensional embeddings", model_name, app.state.identity['dimensions'])
        yield
        del app.state.model
        if device == 'cuda':
            torch.cuda.empty_cache()

    app = FastAPI(title='TraceRace local embeddings', lifespan=lifespan)

    @app.get('/healthz')
    def health():
        return {'status': 'ok', **app.state.identity}

    @app.post('/v1/embeddings')
    def embed(body: EmbeddingRequest):
        import torch
        import torch.nn.functional as F

        if body.model != model_name:
            raise HTTPException(404, 'Unknown embedding model')
        if any(not text.strip() or len(text) > 65536 for text in body.input):
            raise HTTPException(422, 'Embedding inputs must contain 1–65536 characters')
        started = time.perf_counter()
        vectors, token_count = [], 0
        with app.state.lock, torch.inference_mode():
            for offset in range(0, len(body.input), batch_size):
                inputs = app.state.tokenizer(
                    body.input[offset:offset + batch_size], padding=True, truncation=True,
                    max_length=max_length, return_tensors='pt').to(device)
                token_count += int(inputs.attention_mask.sum().item())
                # Left padding puts the last non-padding token at position -1.
                hidden = app.state.model(**inputs, use_cache=False).last_hidden_state[:, -1]
                pooled = F.normalize(hidden.float(), p=2, dim=1)
                vectors.extend(pooled.cpu().tolist())
        return {
            'object': 'list', **app.state.identity,
            'data': [{'object': 'embedding', 'index': i, 'embedding': vector}
                     for i, vector in enumerate(vectors)],
            'usage': {'prompt_tokens': token_count, 'total_tokens': token_count},
            'inference_ms': (time.perf_counter() - started) * 1000,
        }

    return app


if __name__ == '__main__':
    import uvicorn

    parser = argparse.ArgumentParser()
    model_dir = Path(__file__).resolve().parents[1] / 'data/models'
    parser.add_argument('--model-path', type=Path, default=model_dir / 'Qwen3-Embedding-0.6B')
    parser.add_argument('--model-name', default='Qwen3-Embedding-0.6B')
    parser.add_argument('--port', type=int, default=8003)
    parser.add_argument('--device', choices=['cuda', 'cpu'], default='cuda')
    args = parser.parse_args()
    uvicorn.run(create_embedding_app(args.model_path.resolve(), args.model_name, device=args.device),
                host='127.0.0.1', port=args.port)
