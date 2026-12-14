"""Normalize optional XML tool messages without executing them."""

import json
import re
from uuid import uuid4


def parameter_value(text, schema):
    # Remove only the protocol's surrounding line breaks, not argument whitespace.
    text = re.sub(r'^\r?\n', '', text)
    text = re.sub(r'\r?\n$', '', text)
    types = schema.get('type', [])
    types = [types] if isinstance(types, str) else list(types)
    types += [item.get('type') for item in schema.get('anyOf', [])]
    if 'null' in types and text.strip() == 'null':
        return None
    if 'string' in types or not types:
        return text
    if 'boolean' in types and text.strip().lower() in {'true', 'false'}:
        return text.strip().lower() == 'true'
    return json.loads(text)


def normalize_message(message, tools):
    """Preserve native calls; parse complete XML calls against visible schemas."""
    if message.get('tool_calls'):
        return message
    content = message.get('content') or ''
    if '<tool_call' not in content:
        return message
    schemas = {tool['function']['name']: tool['function'].get('parameters') or {} for tool in tools or []}
    blocks = list(re.finditer(r'<tool_call>\s*(.*?)\s*</tool_call>', content, re.S))
    remainder = re.sub(r'<tool_call>\s*.*?\s*</tool_call>', '', content, flags=re.S)
    if not blocks or '<tool_call' in remainder or '</tool_call>' in remainder:
        raise ValueError('Incomplete teacher tool call')
    calls = []
    for block in blocks:
        match = re.fullmatch(r'<function=([\w.-]+)>\s*(.*?)\s*</function>', block[1], re.S)
        if not match:
            raise ValueError('Malformed teacher tool call')
        name, body = match.groups()
        parameters = list(re.finditer(r'<parameter=([\w.-]+)>(.*?)</parameter>', body, re.S))
        if re.sub(r'<parameter=[\w.-]+>.*?</parameter>', '', body, flags=re.S).strip():
            raise ValueError('Malformed teacher tool arguments')
        arguments = {}
        for parameter in parameters:
            key, text = parameter.groups()
            if key in arguments:
                raise ValueError('Duplicate teacher tool argument')
            # Calls to unloaded/unknown names still need an ordinary tool error
            # from the dispatcher so the model can discover the correct schema.
            # The dispatcher checks permission before using these arguments.
            arguments[key] = parameter_value(text, schemas.get(name, {}).get('properties', {}).get(key, {}))
        calls.append({'id': 'call_' + uuid4().hex, 'type': 'function',
                      'function': {'name': name, 'arguments': json.dumps(arguments, ensure_ascii=False)}})
    return {'role': 'assistant', 'content': remainder.strip() or None, 'tool_calls': calls}
