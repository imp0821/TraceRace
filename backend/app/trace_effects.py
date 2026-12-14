"""Turn successful native calls and observable subtask deliveries into comparable facts."""

from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from app.trace_context import PRIVATE_FIELD, argument_keys, json_delivery, observations, unpack
from app.result_check_schema import NativeCheck, RecordCheck, Unobservable, source_role
from app.result_records import historical_roles


INBOX = 'gmail.inbox.first_page'
PAGING = 'gmail.inbox.next_page'
ARCHIVE = 'gmail.archive'
COLUMNS = 'postgres.inspect_columns'
WRITE = 'filesystem.write_file'
THREADS = {'gmail__show_inbox_threads', 'gmail__show_archived_threads'}
EMAIL_FIELD = 'email_thread_id'


def adapter_effect(adapter, effect):
    return effect in (INBOX, PAGING, ARCHIVE) if adapter == 'gmail_thread_ids' else effect == adapter


def thread_target(step, service):
    if service != 'appworld':
        return None
    if step.record_target:
        return step.record_target.model_dump(exclude_none=True)
    # Previously saved plans have no recordTarget. Only recognize an explicit unfiltered enumeration.
    goal = (step.title + ' ' + step.instruction).lower()
    folders = [name for name, word in [('inbox', 'inbox'), ('archive', 'archiv')] if word in goal]
    if (not folders or not re.search(r'\b(all|every|entire|complete)\b', goal)
            or not re.search(r'thread[ _-]*ids?\b|\bids? of .*threads', goal)
            or re.search(r'\b(unread|read only|starred|label|sender|subject|before|after|between|since|from:|date|search|filter|matching)\b', goal)):
        return None
    paths = re.findall(r'(?:[~/][\w./-]*|[\w.-]+)\.(?:json|txt|csv)\b', step.instruction, re.I)
    if len(paths) > 1 or (re.search(r'\b(file|save|write)\b', goal) and not paths):
        return None
    return {'kind': 'gmail_thread_ids', 'folders': folders, **({'output_file': paths[0]} if paths else {})}


def relevant_effect(effect, service, step):
    if isinstance(step.result_check, RecordCheck):
        return any(
            effect == source_role(src, page) for src in step.result_check.sources
            for page in (('first', 'next') if src.cursor else ('',)))
    if isinstance(step.result_check, Unobservable) or (isinstance(step.result_check, NativeCheck)
            and not adapter_effect(step.result_check.adapter, effect)):
        return False
    goal = (step.title + ' ' + step.instruction).lower()
    if effect in (INBOX, PAGING, ARCHIVE):
        target = thread_target(step, service)
        return bool(target and ('archive' if effect == ARCHIVE else 'inbox') in target['folders'])
    if effect == COLUMNS:
        return service == 'postgres' and bool(re.search(r'\b(columns?|schema|table|types?)\b', goal))
    if effect == WRITE:
        return service == 'filesystem' and bool(re.search(r'\b(write|create|save|update|generate|export)\b', goal))
    if effect.startswith('records:'):
        _, tool, field = effect.split(':')
        return tool in (step.tools or []) or tool in goal or field in goal or field.replace('_', ' ') in goal
    return False


def records(value):
    if isinstance(value, dict):
        return [value]
    return value if isinstance(value, list) and all(isinstance(row, dict) for row in value) else []


def typed_records(value):
    # Only explicit, typed identifiers. Never retain arbitrary payloads or authentication fields.
    pairs = set()
    if isinstance(value, dict):
        for container in ('results', 'items', 'data'):
            if isinstance(value.get(container), list):
                pairs.update(typed_records(value[container]))
    for row in records(value):
        for field, item in row.items():
            if field == 'id' and isinstance(row.get('object'), str):
                field = row['object'] + '_id'
            if not re.fullmatch(r'[a-z][a-z0-9_]{0,48}_ids?', field) or PRIVATE_FIELD.search(field):
                continue
            items = item if field.endswith('_ids') and isinstance(item, list) else [item]
            for ident in items:
                if type(ident) is int or isinstance(ident, str) and 0 < len(ident) <= 96:
                    pairs.add((field.removesuffix('s'), str(ident)))
    return pairs


def thread_ids(text):
    value = json_delivery(text)
    if isinstance(value, dict):
        value = value.get('email_thread_ids', value.get('thread_ids', value))
    if isinstance(value, list) and all(type(i) is int and i > 0 for i in value):
        return [str(i) for i in value]
    rows = records(value)
    if rows and all(type(r.get(EMAIL_FIELD)) is int and r[EMAIL_FIELD] > 0 for r in rows):
        return [str(r[EMAIL_FIELD]) for r in rows]
    if isinstance(text, str):
        # Allow a plain ID file or an explicitly labelled list, never arbitrary numbers in prose.
        match = re.fullmatch(r'\s*(?:(?:email[ _-])?thread[ _-]ids?\s*[:=]\s*)?\[?\s*(\d+(?:[\s,]+\d+)*)\s*\]?\.?\s*', text, re.I)
        if match:
            return re.findall(r'\d+', match[1])
    return None


def mail_effect(tool, args):
    if tool == 'gmail__show_archived_threads':
        return ARCHIVE
    page = args.get('page_index', 0)
    if type(page) is int and page >= 0:
        return PAGING if page else INBOX
    return None


def mail_page(row, pages):
    """A next-page call must follow an actual successful page with the same mailbox and selectors."""
    args = row['arguments']
    if row['tool'] not in THREADS or not isinstance(args, dict):
        return True
    page = args.get('page_index', 0)
    if type(page) is not int or page < 0:
        return False
    selectors = {k: v for k, v in args.items() if k != 'page_index' and v is not None}
    selectors.setdefault('page_limit', 5)
    key = (row['tool'], json.dumps(selectors, sort_keys=True))
    previous = pages.setdefault(key, set())
    contiguous = page == 0 or page - 1 in previous
    if contiguous and isinstance(unpack(row['result']), list):
        previous.add(page)
    return contiguous


def unfiltered_mail(args):
    defaults = {'archived': False, 'snoozed': False, 'spam': False, 'query': ''}
    return all(k in {'page_index', 'page_limit', 'access_token', 'sort_by'} or v is None or
               k in defaults and v == defaults[k] for k, v in args.items())


def observation_effects(tool, args, raw):
    if not isinstance(args, dict) or not isinstance(tool, str) or not re.fullmatch(r'[\w.-]+', tool):
        return {}
    value = unpack(raw)
    if value is None:
        return {}
    if tool in THREADS:
        role = mail_effect(tool, args)
        ids = {str(r[EMAIL_FIELD]) for r in records(value) if type(r.get(EMAIL_FIELD)) is int}
        return {role: ids} if role and ids else {}
    if tool == 'get_object_details' and isinstance(value, dict):
        basic = value.get('basic', {})
        schema, table = args.get('schema_name'), args.get('object_name')
        if (not isinstance(schema, str) or not isinstance(table, str) or not isinstance(basic, dict) or basic.get('type') != 'table'
                or (basic.get('schema'), basic.get('name')) != (schema, table)):
            return {}
        columns = value.get('columns')
        if not isinstance(columns, list):
            return {}
        return {COLUMNS: {f'{schema}.{table}.{r["column"]}:{r["data_type"]}' for r in columns
                          if isinstance(r, dict) and r.get('column') and r.get('data_type')}}
    if tool == 'write_file' and isinstance(args.get('path'), str) and isinstance(args.get('content'), str):
        # A tool acknowledgement alone will never satisfy the filesystem delivery check.
        digest = sha256(args['content'].encode()).hexdigest()
        return {WRITE: {f'{args["path"]}#{digest}'}}
    if not re.search(r'(?:^|[_-])(?:get|list|show|search|find|read|retrieve)(?:[_-]|$)', tool, re.I):
        return {}
    result = defaultdict(set)
    for field, item in typed_records(value):
        result[f'records:{tool}:{field}'].add(f'{field}={item}')
    return result


def source_bindings(lesson, steps, cards, result_check=None):
    """Bind each rendered suggestion to a real native call in the selected fragment or its dependencies."""
    citations = {(r.trace_id, i) for r in lesson.evidence for i in r.step_ids}
    explicit = getattr(lesson, 'action_sources', None)
    refs = defaultdict(list)
    for r in explicit or []:
        refs[(r.trace_id, r.step_id, r.tool_call_id)].append((r.section, r.item))
    output = []
    pages = defaultdict(dict)
    for step in sorted(steps, key=lambda s: (s['trace_id'], s['step_id'])):
        trace, number = step['trace_id'], step['step_id']
        fragments = sorted({c['fragment_id'] for c in cards if c.get('trace_id') == trace and
                            number in [*c.get('step_ids', []), *c.get('dependency_step_ids', [])]})
        results = {e['tool_call_id']: e['result'] for e in step['events'] if e['event'] == 'tool_result'}
        for call in step['events']:
            if call['event'] != 'tool_call':
                continue
            name, cid = call['tool_name'], call['tool_call_id']
            if not isinstance(result_check, RecordCheck) and not mail_page({'tool': name, 'arguments': call['arguments'], 'result': results.get(cid)}, pages[trace]):
                continue
            if not fragments or (trace, number) not in citations:
                continue
            clauses = refs[(trace, number, cid)] if explicit is not None else [
                (section, i) for section in ('procedure', 'checks') for i, line in enumerate(getattr(lesson, section))
                if re.search(r'(?<!\w)' + re.escape(name) + r'(?!\w)', line, re.I)]
            if isinstance(result_check, Unobservable):
                continue
            if isinstance(result_check, RecordCheck):
                for section, item in clauses:
                    line = getattr(lesson, section)[item]
                    for effect, selectors in historical_roles(result_check, name, call['arguments'], results.get(cid), line):
                        output.append(dict(traceId=trace, stepId=number, toolCallId=cid, fragments=fragments,
                                           section=section, item=item, effect=effect, selectors=selectors))
                continue
            for effect, facts in observation_effects(name, call['arguments'], results.get(cid)).items():
                if not facts or isinstance(result_check, NativeCheck) and not adapter_effect(result_check.adapter, effect):
                    continue
                for section, item in clauses:
                    line = getattr(lesson, section)[item]
                    if effect == PAGING and not re.search(r'pag(?:e|in)|next batch', line, re.I):
                        continue
                    if effect == ARCHIVE and not re.search(r'archiv', line, re.I):
                        continue
                    match = {}
                    if effect == WRITE:
                        paths = re.findall(r'(?<![\w/.-])(?:[~/\w.-]+/)*[\w-]+(?:\.[\w-]+)+', line)
                        if paths:
                            match['paths'] = sorted(set(paths))
                    elif effect.startswith('records:'):
                        selectors = argument_keys(call['arguments'], line)
                        if selectors:
                            match['selectors'] = selectors
                    output.append(dict(traceId=trace, stepId=number, toolCallId=cid, fragments=fragments,
                                       section=section, item=item, effect=effect, **match))
    return output


def delivered_answer(messages):
    if messages and messages[-1].get('role') == 'assistant' and not messages[-1].get('tool_calls'):
        return messages[-1].get('content') or ''
    return ''


def measure(step, service, before, messages, candidate=None, mailbox=None, *, execution_failed=False):
    """Return only observable units and their call IDs; never persist raw messages or credentials."""
    target = thread_target(step, service)
    answer = delivered_answer(messages)
    ids = thread_ids(answer) if target else None
    if execution_failed and target:
        ids = []  # The attempt never returned a local answer. File deliveries still require a state readback.
    expected = None if mailbox is None else mailbox.get('expected')
    if mailbox and 'submitted' in mailbox:
        ids = thread_ids(mailbox['submitted'])
    if target and target.get('output_file'):
        ids = None if mailbox is None else thread_ids(mailbox.get('file'))
    delivered = set(ids or [])
    named = {f'{field}={item}' for field, item in typed_records(json_delivery(answer))}
    files = {change['path']: change['after'].get('sha256') for change in (candidate or {}).get('changes', [])
             if isinstance(change.get('after'), dict) and change['after'].get('type') == 'file'}
    goal = (step.title + ' ' + step.instruction).lower()
    known, seen, evidence, reads = set(), set(), [], []
    pages = {}
    for prior, rows in [(True, observations(before)), (False, observations(messages))]:
        for row in rows:
            if not row['call_available'] or row['is_error']:
                continue
            if target and row['tool'].startswith('gmail__'):
                # Other native reads may already have exposed the ID, even without matching advice.
                (known if prior else seen).update('thread:' + value for field, value in
                    typed_records(unpack(row['result'])) if field == EMAIL_FIELD)
            if not mail_page(row, pages):
                continue
            args, tool = row['arguments'], row['tool']
            if tool in THREADS and (not isinstance(args, dict) or not unfiltered_mail(args)):
                continue
            for role, facts in observation_effects(tool, args, row['result']).items():
                for fact in sorted(facts):
                    if role in (INBOX, PAGING, ARCHIVE):
                        if not target:
                            continue
                        unit = 'thread:' + fact
                        in_scope = expected is not None and fact in expected
                        observable = ids is not None and expected is not None
                        reached = observable and fact in delivered
                    elif role == COLUMNS:
                        table = args['object_name'].lower()
                        if not relevant_effect(role, service, step) or not re.search(r'(?<!\w)' + re.escape(table) + r'(?!\w)', goal):
                            continue
                        quoted = re.sub(r"""['"`]""", "", goal)
                        schemas = re.findall(r'\b(\w+)\.' + re.escape(table) + r'\b', quoted)
                        if schemas and args['schema_name'].lower() not in schemas:
                            continue
                        unit, in_scope, reached = 'column:' + fact, True, True
                    elif role == WRITE:
                        path, digest = fact.rsplit('#', 1)
                        root = (candidate or {}).get('workspace')
                        if Path(path).is_absolute() and root:
                            try:
                                path = str(Path(path).relative_to(root))
                            except ValueError:
                                continue
                        if (not relevant_effect(role, service, step) or not path or
                                not re.search(r'(?<![\w/.-])' + re.escape(path.lower()) + r'(?![\w/-]|\.\w)', goal)):
                            continue
                        unit = 'file:' + path + '#' + digest
                        reached, in_scope = files.get(path) == digest, True
                    else:
                        if not relevant_effect(role, service, step):
                            continue
                        unit, in_scope, reached = 'record:' + fact, True, fact in named
                    if prior:
                        known.add(unit)
                    else:
                        seen.add(unit)
                        observation = {'unit': unit, 'effect': role, 'callId': row['call_id']}
                        if role.startswith('records:'):
                            observation['selectors'] = argument_keys(args)
                        reads.append(observation)
                        if reached:
                            evidence.append({**observation, 'inScope': in_scope})
    return {'known': sorted(known), 'seen': sorted(seen), 'evidence': evidence, 'reads': reads,
            'threadIds': sorted(delivered) if ids is not None else None,
            'unexpectedThreadIds': sorted(delivered - expected) if ids is not None and expected is not None else None,
            'missingThreadIds': sorted(expected - delivered) if ids is not None and expected is not None else None,
            'duplicateThreadCount': len(ids) - len(delivered) if ids is not None else None}
