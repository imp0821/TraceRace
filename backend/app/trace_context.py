"""Build frozen, attributable context without another model call.

Full call/result pairs go to distillation. Retrieval uses bounded excerpts of
those pairs, with explicit omissions, rather than a slice through serialized
chat history. No observations from the in-flight attempt belong here.
"""

import ast
from copy import deepcopy
from hashlib import sha256
import json
import re


PRIVATE_FIELD = re.compile(r'password|token|secret|session|credential|authorization|api_key', re.I)


def argument_keys(args, line=None):
    """Comparable selectors, without persisting argument values. History can only constrain advice with literals it names."""
    keys = {}
    for name, value in args.items():
        if (PRIVATE_FIELD.search(name) or name in {'content', 'text', 'body'} or
                type(value) not in {str, int, bool} or len(str(value)) > 160):
            continue
        literal = str(value)
        if line is None or re.search(r'(?<!\w)' + re.escape(literal) + r'(?!\w)', line, re.I):
            keys[name] = sha256(json.dumps(value).encode()).hexdigest()
    return keys


def unpack(raw):
    """Accept the native MCP and student message envelopes. Malformed and truncated values stay unknown."""
    for _ in range(8):
        if isinstance(raw, dict):
            if raw.get('isError') or raw.get('is_error'):
                return None
            for key in ('structuredContent', 'result', 'response', 'content'):
                if key in raw and (key == 'structuredContent' or set(raw) <= {key, 'isError', 'is_error', '_meta', 'content'}):
                    raw = raw[key]
                    break
            else:
                return raw
        elif isinstance(raw, list) and len(raw) == 1 and isinstance(raw[0], dict) and raw[0].get('type') == 'text':
            raw = raw[0].get('text')
        elif isinstance(raw, str):
            if len(raw) > 240000 or not raw.lstrip().startswith(('[', '{')):
                return raw
            try:
                raw = json.loads(raw)
            except ValueError:
                try:
                    raw = ast.literal_eval(raw)  # PostgreSQL MCP emits Python-literal dictionaries.
                except (ValueError, SyntaxError, RecursionError):
                    return None
        else:
            return raw
    return None


def json_delivery(text):
    if not isinstance(text, str):
        return None
    try:
        return json.loads(text)
    except ValueError:
        blocks = re.findall(r'```(?:json)?\s*([\[{].*?[}\]])\s*```', text, re.S | re.I)
        if len(blocks) == 1:
            try:
                return json.loads(blocks[0])
            except ValueError:
                pass
    return None


def compact_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def decoded(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            pass
    return value


def failed(value):
    if not isinstance(value, dict):
        return False
    return value.get('isError') is True or failed(value.get('result'))


def discovery_result(value):
    """Omit successful schema dumps, retaining loaded names and all errors."""
    if failed(value):
        return value
    if isinstance(value, list):
        return [discovery_result(item) for item in value]
    if isinstance(value, dict):
        return {key: ('<schemas omitted>' if key == 'schemas' else discovery_result(item))
                for key, item in value.items()}
    parsed = decoded(value)
    return discovery_result(parsed) if parsed != value else value


def excerpt(value, limit):
    text = value if isinstance(value, str) else compact_json(value)
    return text if len(text) <= limit else text[:limit] + ' [excerpt; full value in frozen observations]'


def observations(messages):
    calls, rows = {}, []
    for index, message in enumerate(messages):
        for call in message.get('tool_calls') or []:
            calls[call['id']] = call['function']
        if message['role'] != 'tool':
            continue
        call = calls.get(message.get('tool_call_id'))
        result = decoded(message.get('content', ''))
        tool = call['name'] if call else message.get('name', 'unknown')
        rows.append({'id': f'observation-{index}', 'tool': tool,
                     'call_id': message.get('tool_call_id'), 'call_available': call is not None,
                     'arguments': decoded(call['arguments']) if call else None,
                     'result': discovery_result(result) if tool == 'discover_environment_tools' else result,
                     'is_error': failed(result)})
    return rows


def retrieval_observations(rows, goal, max_chars=4200):
    """Prefer relevant/recent observations and keep error/follow-up windows.

    Selection is only a retrieval projection. The distiller still receives every
    observation in order, including failed calls and subsequent corrections.
    """
    words = set(re.findall(r'[\w]+', goal.lower())) - {'the', 'to', 'a', 'and', 'of', 'in', 'use'}
    windows = []
    for i, row in enumerate(rows):
        block = rows[i:i + 3] if row['is_error'] else [row]
        overlap = len(words & set(re.findall(r'[\w]+', compact_json(row).lower())))
        score = overlap + 2 * (i + 1) / max(len(rows), 1) + (2 if row['is_error'] else 0)
        if row['tool'] == 'discover_environment_tools' and not row['is_error']:
            score -= 5
        windows.append((score, i, block))
    chosen, used = {}, 0
    for _, _, block in sorted(windows, key=lambda item: (-item[0], -item[1])):
        additions = {row['id']: f"{row['id']} {row['tool']} "
                     f"arguments={excerpt(row['arguments'], 180)} "
                     f"{'ERROR' if row['is_error'] else 'observed result'}={excerpt(row['result'], 460)}"
                     for row in block if row['id'] not in chosen}
        size = sum(len(text) + 1 for text in additions.values())
        if used + size <= max_chars:
            chosen.update(additions)
            used += size
    text = '\n'.join(chosen[row['id']] for row in rows if row['id'] in chosen)
    return text, len(rows) - len(chosen)


def frozen_context(step, messages, environment=None):
    rows = observations(deepcopy(messages[2:-1]))
    goal = step.title + '\n' + step.instruction
    text, omitted = retrieval_observations(rows, goal)
    questions = [{'id': 'current-goal', 'question': 'Establish the current goal from live evidence: ' + step.instruction}]
    questions.extend({'id': row['id'], 'question': f"Check whether the earlier error from {row['tool']} "
                      'affects this goal and whether subsequent calls actually resolved it.'}
                     for row in rows if row['is_error'])
    return {'version': f'{step.id}-before-execution', 'subtask_goal': goal,
            # Preserve the complete user request, not guessed/extracted constraints.
            'task_constraints': messages[1]['content'], 'environment': deepcopy(environment or {}),
            'observations': rows, 'unresolved_questions': questions,
            'text': text or '[]', 'retrieval_omitted_observations': omitted,
            'source_ids': ['current-task', 'current-goal', 'environment', *[r['id'] for r in rows]],
            'boundary': 'Only committed observations before this attempt. Assistant claims are not facts. '
                        'Errors and later successes are separate observations; do not assume a repair without evidence.'}
