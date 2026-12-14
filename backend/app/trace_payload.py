"""Bound teacher evidence without dropping calls, errors or provenance.

The native evidence and frozen state remain untouched in their audit files.
Only oversized argument/result values become explicitly marked excerpts.
"""

from copy import deepcopy
import hashlib
import json
import re


MAX_INPUT_CHARACTERS = 140_000


def serialize_payload(payload, *, compact=False):
    text = json.dumps(payload, ensure_ascii=False, separators=(',', ':') if compact else None)
    return re.sub(r'/(?:home/[^/\s"\\]+|data/temp)/[^\s"\\]+/workspace\b', '<workspace>', text)


def _plain_text_blocks(value):
    if not isinstance(value, list):
        return None
    output = []
    for block in value:
        if not isinstance(block, dict) or block.get('type') != 'text' or not isinstance(block.get('text'), str):
            return None
        if any(key not in {'type', 'text'} and (key not in {'meta', '_meta', 'annotations'} or item is not None)
               for key, item in block.items()):
            return None
        output.append({'type': 'text', 'text': block['text']})
    return output


def deduplicate_result(result):
    """Recognize exact MCP text/structured mirrors; never evaluate row reprs."""
    if not isinstance(result, dict) or 'structuredContent' not in result:
        return result
    content = _plain_text_blocks(result.get('content'))
    structured = result['structuredContent']
    if not content:
        return result
    duplicate = (isinstance(structured, dict) and set(structured) == {'result'}
                 and content == _plain_text_blocks(structured['result']))
    if len(content) == 1:
        text = content[0]['text']
        duplicate |= structured == {'content': text}
        try:
            duplicate |= json.loads(text) == structured
        except ValueError:
            pass
    return {key: value for key, value in result.items() if key != 'content'} if duplicate else result


def _records(payload):
    for i, step in enumerate(payload['trace_steps']):
        for j, event in enumerate(step['events']):
            yield event, f'/trace_steps/{i}/events/{j}'
    for i, row in enumerate(payload['frozen_state'].get('observations', [])):
        yield row, f'/frozen_state/observations/{i}'


def _text_excerpt(value, limit, terms):
    # Keep both boundaries and at most four goal-relevant windows. Ranges are
    # offsets in the original string, not guessed locations in a live file.
    edge = limit // 4
    spans = [(0, edge), (len(value) - edge, len(value))]
    lower = value.lower()
    for term in terms:
        start = lower.find(term)
        if start < edge or start >= len(value) - edge:
            continue
        half = limit // 16
        window = (max(edge, start - half), min(len(value) - edge, start + half))
        if any(a <= start < b for a, b in spans):
            continue
        spans.append(window)
        if len(spans) == 6:
            break
    merged = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return {'_trace_excerpt': 'string', 'original_characters': len(value),
            'sha256': hashlib.sha256(value.encode()).hexdigest(),
            'omitted_characters': len(value) - sum(end - start for start, end in merged),
            'ranges': [{'start': start, 'end': end, 'text': value[start:end]} for start, end in merged]}


def _bounded(value, path, limit, terms, omissions):
    if isinstance(value, str) and len(value) > limit:
        result = _text_excerpt(value, limit, terms)
        omissions.append({'path': path, 'kind': 'string', 'original_characters': len(value),
                          'omitted_characters': result['omitted_characters'], 'sha256': result['sha256']})
        return result
    if isinstance(value, list):
        # Lists of calls/observations never pass here, only argument/result data.
        # Preserve small complete lists; large lists retain boundaries and items
        # that match the goal. The omitted count is explicit, never a full listing.
        count = max(4, limit // 40)
        indices = list(range(len(value)))
        if len(value) > count:
            edge = count // 4
            selected = set(range(edge)) | set(range(len(value) - edge, len(value)))
            scored = sorted(range(edge, len(value) - edge), key=lambda i: (
                -sum(term in json.dumps(value[i], ensure_ascii=False).lower() for term in terms), i))
            selected.update(scored[:count - len(selected)])
            indices = sorted(selected)
            omissions.append({'path': path, 'kind': 'list', 'original_items': len(value),
                              'omitted_items': len(value) - len(indices)})
        items = [_bounded(value[i], f'{path}/{i}', limit, terms, omissions) for i in indices]
        if len(indices) != len(value):
            return {'_trace_excerpt': 'list', 'original_items': len(value),
                    'omitted_items': len(value) - len(indices),
                    'items': [{'index': i, 'value': item} for i, item in zip(indices, items)]}
        return items
    if isinstance(value, dict):
        return {key: _bounded(item, f'{path}/{key}', limit, terms, omissions) for key, item in value.items()}
    return value


def prepare_payload(payload, *, max_characters=MAX_INPUT_CHARACTERS):
    """Return the actual serialized request plus its auditable projection plan."""
    original = serialize_payload(payload)
    base = deepcopy(payload)
    removed = []
    for record, path in _records(base):
        if 'result' in record:
            before = record['result']
            record['result'] = deduplicate_result(before)
            if record['result'] != before:
                removed.append(path + '/result/content')
    text = serialize_payload(base)
    report = {'original_characters': len(original), 'deduplicated_characters': len(text),
              'max_input_characters': max_characters, 'duplicate_content_removed': removed, 'omissions': []}
    if len(text) > max_characters:
        text = serialize_payload(base, compact=True)
    if len(text) > max_characters:
        # Goals take priority; original constraints and unresolved questions are
        # never clipped. Prefer specific words over generic instruction verbs.
        query = str(payload['current_subtask']) + '\n' + str(payload['current_task'])
        terms = sorted(set(re.findall(r'[\w.-]{4,}', query.lower())), key=lambda term: (-len(term), term))[:32]
        for limit in (8000, 4000, 2000, 1000, 500, 250):
            projected, omissions = deepcopy(base), []
            for record, path in _records(projected):
                if 'arguments' in record:
                    record['arguments'] = _bounded(record['arguments'], path + '/arguments', limit, terms, omissions)
                result = record.get('result')
                # Keep complete explicit failures; an enormous indispensable
                # error can make guidance unavailable, never silently disappear.
                error = record.get('is_error') or isinstance(result, dict) and result.get('isError')
                if 'result' in record and not error:
                    record['result'] = _bounded(result, path + '/result', limit, terms, omissions)
            projected['evidence_projection'] = {
                'mode': 'bounded_excerpts',
                'warning': 'Some argument/result values are excerpts. Every call and result remains in order. '
                           'Do not infer missing items, complete counts, exact full contents or absence from excerpts. '
                           'Original lengths describe historical values only. Inspect live values before acting.'}
            text = serialize_payload(projected, compact=True)
            report.update(omissions=omissions, leaf_character_limit=limit)
            if len(text) <= max_characters:
                break
    report.update(input_characters=len(text), fits=len(text) <= max_characters,
                  mode='bounded_excerpts' if report['omissions'] else 'lossless')
    return text, report
