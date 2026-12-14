"""Index teacher trace fragments and read their AgentTraceDB step evidence."""

import argparse
import hashlib
import io
import json
import lzma
import re
import sqlite3
import subprocess
import time
from collections import defaultdict
from itertools import groupby
from pathlib import Path


STOPWORDS = set("a an the to of in on at for and or with from by as into is are be been "
                "it its their this that these those all any each then before after using "
                "use used current currently specified requested should must ensure "
                "have has do does also through need only new".split())
STATE_WEIGHT = 0.35
UTILITY_WEIGHT = 0.30
FTS_WEIGHTS = (4.0, 2.0, 0.5, 1.0, 0.15)
BUNDLED_EVIDENCE_FORMAT = 'atb-trace-xz-v1'


def read_jsonl(path):
    with Path(path).open() as handle:
        return [json.loads(line) for line in handle if line.strip()]


def clean(text):
    # Normalize absolute paths to run workspaces, regardless of the host directory layout.
    pattern = r"""(?<![\w./-])/(?:[^/\s"'`]+/)+workspace(?![\w-]|\.\w)"""
    return re.sub(pattern, "<workspace>", str(text))


def terms(text):
    return list(dict.fromkeys(token for token in re.findall(r"[^\W_]+", clean(text).lower())
                             if len(token) > 1 and token not in STOPWORDS))[:64]


def connect(path):
    connection = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def eligible_cards(cards, request):
    selected = {}
    for key, card in cards.items():
        if request.get('service') and card['service'] != request['service']:
            continue
        if card['trace_id'] in request.get('hidden_trace_ids', []):
            continue
        if card['task_id'] in request.get('exclude_task_ids', []):
            continue
        available = request.get('available_tools')
        if available is not None and not set(card['tools']).issubset(available):
            continue
        selected[key] = card
    return selected


def build_index(collection, database, dataset, binary):
    collection, database, dataset = map(Path, (collection, database, dataset))
    if database.exists():
        raise FileExistsError(database)
    manifest = json.loads((collection / 'collection.json').read_text())
    validation = json.loads((collection / 'validation.json').read_text())
    native = json.loads((collection / validation['native_agenttracedb_validation']).read_text())
    if not validation['all_checks_passed'] or not native['all_checks_passed']:
        raise ValueError('Use an already validated collection and native dataset')
    if dataset.resolve() != Path(native['dataset_directory']).resolve():
        raise ValueError('Dataset does not match the validated source collection')
    descriptor = dataset / 'dataset.atbd'
    source_index = read_jsonl(collection / 'index.jsonl')
    fragments = []
    for entry in source_index:
        operations = read_jsonl(collection / entry['operations'])
        plan = json.loads((collection / entry['plan']).read_text())['subtasks']
        by_subtask = {s['id']: s for s in plan}
        task_text = next(row['text'] for row in operations if row.get('event') == 'task_input')
        steps = defaultdict(list)
        for row in operations:
            steps[row['step_num']].append(row)
        for subtask in plan:
            selected = sorted(step for step, rows in steps.items()
                              if any(row.get('event') == 'model_request'
                                     and row.get('subtask_id') == subtask['id'] for row in rows))
            if not selected:
                raise ValueError(f"No model execution for {entry['trace_id']}/{subtask['id']}")
            rows = [row for step in selected for row in steps[step]]
            if any(row.get('subtask_id') != subtask['id'] for row in rows):
                raise ValueError('Step crosses a subtask boundary')
            calls = [row for row in rows if row.get('event') == 'tool_call']
            results = [row for row in rows if row.get('event') == 'tool_result']
            if {r['tool_call_id'] for r in calls} != {r['tool_call_id'] for r in results}:
                raise ValueError('Incomplete tool call/result pair')
            dependencies = [by_subtask[s] for s in subtask.get('depends_on', [])]
            # Only observations available before this historical fragment started.
            prior = [r for r in operations if r['line_no'] < rows[0]['line_no']
                     and r.get('event') == 'tool_result'
                     and r.get('subtask_id') in subtask.get('depends_on', [])]
            observed = [{'step_id': r['step_num'], 'operation_id': [r['line_no'], r['sequence_id']],
                         'excerpt': clean(json.dumps(r['result'], ensure_ascii=False))[:1500]}
                        for r in prior[-4:]]
            goal = clean(subtask['title'] + '\n' + subtask['instruction'])
            criterion = clean(subtask.get('success_criteria', ''))
            tool_names = sorted({r['tool_name'] for r in calls})
            context = '\n'.join([clean(s['title'] + ' ' + s['instruction']) for s in dependencies]
                                + [r['excerpt'] for r in observed])
            method = '\n'.join(clean(json.dumps(r['arguments'], ensure_ascii=False))[:1200]
                               for r in calls[:8])
            card = {
                'fragment_id': entry['trace_id'] + '/' + subtask['id'],
                'trace_id': entry['trace_id'], 'task_id': entry['task_id'],
                'source_subtask_id': subtask['id'],
                'service': entry.get('service') or entry['task_id'].split('/')[1],
                'title': clean(subtask['title']), 'instruction': clean(subtask['instruction']),
                'step_ids': selected, 'operation_ids': [[r['line_no'], r['sequence_id']] for r in rows],
                'step_members': {str(step): [[r['line_no'], r['sequence_id']] for r in steps[step]]
                                 for step in selected},
                'tools': tool_names, 'depends_on': subtask.get('depends_on', []),
                'dependency_step_ids': sorted(step for step, members in steps.items()
                    if any(r.get('event') == 'model_request'
                           and r.get('subtask_id') in subtask.get('depends_on', []) for r in members)),
                'success_criteria': criterion, 'task_verified': True,
                'subtask_verified_independently': False,
                'tool_error_count': sum(bool(r.get('isError')) for r in results),
                'observed_before': observed, 'applicability': 'unknown; check against current state',
            }
            if 'provenance' in entry:
                card['provenance'] = entry['provenance']
            fragments.append((card, (goal, criterion, ' '.join(tool_names), context + '\n' + method,
                                      clean(task_text)[:4000])))
    database.parent.mkdir(parents=True, exist_ok=True)
    metadata = {
        'collection': str(collection.resolve()), 'dataset': str(dataset.resolve()),
        'binary': str(Path(binary).resolve()),
        'descriptor_sha256': hashlib.sha256(descriptor.read_bytes()).hexdigest(),
        'source_files': manifest['files'], 'agenttracedb_commit': native['agenttracedb_commit'],
        'trace_count': len(source_index), 'fragment_count': len(fragments),
        'execution_step_count': sum(len(card['step_ids']) for card, _ in fragments),
        'index_version': 1, 'sqlite_version': sqlite3.sqlite_version,
        'parameters': {'fts_weights': FTS_WEIGHTS, 'state_weight': STATE_WEIGHT,
                       'utility_weight': UTILITY_WEIGHT, 'default_utility': 0.5,
                       'context_excerpts': 'last 4 dependency tool results, first 1500 chars each',
                       'method_excerpts': 'first 8 calls, first 1200 chars per argument object',
                       'task_excerpt_chars': 4000},
    }
    with sqlite3.connect(database) as db:
        db.executescript('''
            CREATE TABLE metadata (value TEXT NOT NULL);
            CREATE TABLE fragments (id INTEGER PRIMARY KEY, card TEXT NOT NULL);
            CREATE VIRTUAL TABLE search USING fts5(goal, criterion, tools, context, task,
                                                  tokenize='porter unicode61');
        ''')
        db.execute('INSERT INTO metadata VALUES (?)', (json.dumps(metadata),))
        for i, (card, fields) in enumerate(fragments, 1):
            db.execute('INSERT INTO fragments VALUES (?, ?)', (i, json.dumps(card, ensure_ascii=False)))
            db.execute('INSERT INTO search(rowid,goal,criterion,tools,context,task) VALUES (?,?,?,?,?,?)',
                       (i, *fields))
    return metadata


def search(database, request):
    start = time.perf_counter()
    kind = request.get('kind', 'bootstrap')
    state = request.get('state')
    if kind not in {'bootstrap', 'contextual'}:
        raise ValueError('kind must be bootstrap or contextual')
    if kind == 'bootstrap' and state is not None:
        raise ValueError('Bootstrap must not consume runtime state')
    if kind == 'contextual' and (not state or state.get('version') is None):
        raise ValueError('Contextual retrieval requires an explicit frozen state version')
    query_terms = terms(request['description'] + ' ' + request.get('constraints', ''))
    state_terms = terms(state.get('text', '')) if state else []
    limit = request.get('candidate_limit', 10)
    top_k = request.get('top_k', 3)
    if not 1 <= top_k <= limit <= 100:
        raise ValueError('Require 1 <= top_k <= candidate_limit <= 100')
    with connect(database) as db:
        cards = {r['id']: json.loads(r['card']) for r in db.execute('SELECT * FROM fragments')}
        eligible = eligible_cards(cards, request)

        def scores(tokens, columns):
            if not tokens:
                return {}
            expression = '{' + columns + '} : (' + ' OR '.join('"' + t + '"' for t in tokens) + ')'
            rows = db.execute('SELECT rowid,bm25(search,4,2,0.5,1,0.15) AS score '
                              'FROM search WHERE search MATCH ? ORDER BY score,rowid', (expression,))
            values = {row['rowid']: max(0.0, -row['score']) for row in rows if row['rowid'] in eligible}
            best = max(values.values(), default=1.0) or 1.0
            return {key: value / best for key, value in values.items()}

        relevance = scores(query_terms, 'goal criterion tools')
        context_scores = scores(state_terms, 'goal criterion tools context task')
        # Context can introduce candidates outside the Bootstrap top-k, but a goal
        # match remains mandatory. Utility never admits an unrelated fragment.
        first = sorted(relevance, key=lambda key: (-relevance[key], key))[:limit]
        contextual = sorted((key for key in context_scores if key in relevance),
                            key=lambda key: (-context_scores[key], key))[:limit]
        candidates = []
        for key in set(first + contextual):
            card = eligible[key]
            utility = request.get('utility', {}).get(card['trace_id'], 0.5)
            if not 0 <= utility <= 1:
                raise ValueError('Utility must be in [0,1]')
            state_match = context_scores.get(key, 0.0)
            score = relevance[key] + STATE_WEIGHT * state_match + UTILITY_WEIGHT * (utility - 0.5)
            candidates.append(dict(card, relevance=relevance[key], state_match=state_match,
                                   utility_at_retrieval=utility, rank_score=score,
                                   state_version=state['version'] if state else None))
        candidates.sort(key=lambda c: (-c['rank_score'], c['fragment_id']))
        selected, traces = [], set()
        for candidate in candidates:
            if candidate['trace_id'] not in traces:
                selected.append(candidate)
                traces.add(candidate['trace_id'])
            if len(selected) == top_k:
                break
    return {'request': request, 'candidates': candidates, 'selected': selected,
            'query_terms': query_terms, 'eligible_fragments': len(eligible),
            'status': 'candidates_found' if selected else 'no_lexical_match',
            'elapsed_ms': (time.perf_counter() - start) * 1000,
            'boundary': 'Lexical state relevance; no semantic applicability verifier or learned utility'}


def native_contexts(metadata, requested, max_bytes, timeout):
    descriptor = Path(metadata['dataset']) / 'dataset.atbd'
    if hashlib.sha256(descriptor.read_bytes()).hexdigest() != metadata['descriptor_sha256']:
        raise ValueError('Native descriptor changed since indexing')
    requests = [dict(kind=1, turn_id=trace, key=step, key2=0) for trace, step in requested]
    result = subprocess.run([metadata['binary'], 'context', metadata['dataset'],
                             '--max-result', str(max_bytes)],
                            input=''.join(json.dumps(r) + '\n' for r in requests),
                            text=True, capture_output=True, check=True, timeout=timeout)
    if len(result.stdout.encode()) > max_bytes:
        raise ValueError('Complete evidence exceeds caller output budget; no partial result returned')
    return [json.loads(line) for line in result.stdout.splitlines()]


def bundled_contexts(db, requested, max_bytes):
    contexts = []
    remaining = max_bytes
    for trace_id, steps in groupby(requested, key=lambda item: item[0]):
        trace = db.execute('SELECT contexts FROM teacher_traces WHERE trace_id = ?', (trace_id,)).fetchone()
        if trace is None:
            raise ValueError(f'Missing bundled teacher trace {trace_id}')
        with lzma.open(io.BytesIO(trace['contexts'])) as stream:
            for _, step in steps:
                row = db.execute('SELECT byte_offset, byte_length FROM teacher_steps WHERE trace_id = ? AND step = ?',
                                 (trace_id, step)).fetchone()
                if row is None:
                    raise ValueError(f'Missing bundled teacher Step {trace_id}/{step}')
                offset, size = row
                remaining -= size + 1  # Include the native JSONL newline in the budget.
                if remaining < 0:
                    raise ValueError('Complete evidence exceeds caller output budget; no partial result returned')
                stream.seek(offset)
                data = stream.read(size)
                if len(data) != size:
                    raise ValueError('Incomplete bundled teacher Step')
                contexts.append(json.loads(data))
    return contexts


def read_evidence(database, selected, *, include_dependencies=False, max_bytes=64 * 1024 * 1024, timeout=None):
    requested = sorted({(card['trace_id'], step) for card in selected
                        for step in card['step_ids'] + (card['dependency_step_ids'] if include_dependencies else [])})
    if not requested:
        return {'contexts': [], 'step_count': 0, 'operation_count': 0, 'tool_pair_count': 0}
    start = time.perf_counter()
    with connect(database) as db:
        metadata = json.loads(db.execute('SELECT value FROM metadata').fetchone()[0])
        if metadata.get('evidence_format') == BUNDLED_EVIDENCE_FORMAT:
            contexts = bundled_contexts(db, requested, max_bytes)
        else:
            contexts = native_contexts(metadata, requested, max_bytes, timeout)
    if len(contexts) != len(requested):
        raise ValueError('Incomplete native response batch')
    expected = {(card['trace_id'], int(step)): members for card in selected
                for step, members in card['step_members'].items()}
    operations, pair_count = 0, 0
    for (trace, step), context in zip(requested, contexts):
        if len(context['objects']) != len(context['parents']):
            raise ValueError('Incomplete native parent links')
        rows = [obj for obj in context['objects'] if obj['id'][0] == 2]
        ids = [[obj['id'][2], obj['id'][3]] for obj in rows]
        if (trace, step) in expected and ids != expected[(trace, step)]:
            raise ValueError('Native Step members differ from indexed members')
        if not any(obj['id'] == [1, trace, step, 0] for obj in context['objects']):
            raise ValueError('Requested Step root missing')
        for obj, parent in zip(context['objects'], context['parents']):
            wanted = [0, trace, 0, 0] if obj['id'][0] == 1 else [1, trace, step, 0]
            if parent != wanted:
                raise ValueError('Incorrect native parent')
        attrs = [obj['attributes'] for obj in rows]
        calls = {r['tool_call_id'] for r in attrs if r.get('event') == 'tool_call'}
        returns = {r['tool_call_id'] for r in attrs if r.get('event') == 'tool_result'}
        if calls != returns:
            raise ValueError('Native Step has incomplete tool pairs')
        operations += len(rows)
        pair_count += len(calls)
    return dict(contexts=contexts, step_count=len(contexts), operation_count=operations,
                tool_pair_count=pair_count, elapsed_ms=(time.perf_counter() - start) * 1000)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    build = commands.add_parser('build')
    for name in ('collection', 'database', 'dataset', 'binary'):
        build.add_argument('--' + name, required=True)
    query = commands.add_parser('query')
    query.add_argument('--database', required=True)
    query.add_argument('--request', required=True, help='JSON file')
    query.add_argument('--output', required=True, help='Retrieval result JSON file')
    query.add_argument('--evidence', help='Optional full native Step context JSON file')
    query.add_argument('--include-dependencies', action='store_true')
    args = parser.parse_args()
    if args.command == 'build':
        print(json.dumps(build_index(args.collection, args.database, args.dataset, args.binary), indent=2))
    else:
        request = json.loads(Path(args.request).read_text())
        result = search(args.database, request)
        if args.evidence:
            evidence = read_evidence(args.database, result['selected'],
                                     include_dependencies=args.include_dependencies)
            Path(args.evidence).write_text(json.dumps(evidence, ensure_ascii=False) + '\n')
            result['native_evidence'] = {k: v for k, v in evidence.items() if k != 'contexts'}
        Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
        print(json.dumps({'status': result['status'], 'selected': [c['fragment_id'] for c in result['selected']]}, indent=2))


if __name__ == '__main__':
    main()
