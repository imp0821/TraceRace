"""Interpret the planner's record check over captured calls, readbacks and deliveries."""

from collections import defaultdict
import csv
from decimal import Decimal, InvalidOperation
from io import StringIO
import json
from pathlib import PurePosixPath

from app.result_check_schema import digest, mentioned, source_role
from app.trace_context import argument_keys, observations, unpack


UNKNOWN = object()
ABSENT = object()


def at(value, path):
    for part in path.split('.') if path else ():
        if not isinstance(value, dict) or part not in value:
            return UNKNOWN
        value = value[part]
    return value


def decoded_table(value, fmt, path):
    if isinstance(value, str):
        if fmt == 'csv':
            try:
                table = csv.DictReader(StringIO(value, newline=''), strict=True)
                names = table.fieldnames
                if not names or len(set(names)) != len(names) or any(not n for n in names):
                    return UNKNOWN
                rows = list(table)
                return rows if all(None not in row and None not in row.values() for row in rows) else UNKNOWN
            except csv.Error:
                return UNKNOWN
        if fmt == 'lines':
            return value.splitlines()
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            return UNKNOWN
    elif fmt != 'json':
        return UNKNOWN
    return at(value, path) if value is not None and value is not ABSENT else UNKNOWN


def file_text(raw):
    # Once we reach file text, its JSON property names belong to the document, not the MCP envelope.
    for _ in range(8):
        if isinstance(raw, list) and len(raw) == 1 and isinstance(raw[0], dict) and raw[0].get('type') == 'text':
            return raw[0].get('text')
        if not isinstance(raw, dict):
            return raw
        if raw.get('isError') or raw.get('is_error'):
            return UNKNOWN
        key = next((k for k in ('structuredContent', 'result', 'response', 'content') if k in raw), None)
        if key is None:
            return raw
        raw = raw[key]
    return UNKNOWN


def source_value(source, raw):
    return file_text(raw) if source.file else unpack(raw)


def batch_files(args, raw):
    """The filesystem MCP returns one labelled text section per path in argument order."""
    paths = args.get('paths') if isinstance(args, dict) else None
    text = file_text(raw)
    if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths) or not isinstance(text, str):
        return []
    sections = text.split('\n---\n')
    if len(sections) != len(paths) or len(set(paths)) != len(paths):
        return []
    files = []
    for path, section in zip(paths, sections, strict=True):
        label = path + ':\n'
        if section.startswith(label) and section.endswith('\n'):
            files.append((path, section[len(label):-1]))
        elif not section.startswith(path + ': Error - '):
            return []
    return files


def number(value):
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return None
    try:
        n = Decimal(str(value))
        return n if n.is_finite() else None
    except InvalidOperation:
        return None


def predicate(actual, rule):
    if actual is UNKNOWN or actual is None or isinstance(actual, (list, dict)):
        return None
    expected = rule.value
    if type(expected) in {int, float}:
        actual, expected = number(actual), number(expected)
        if actual is None:
            return None
    elif isinstance(expected, bool) and isinstance(actual, str) and actual.casefold() in {'true','false'}:
        actual = actual.casefold() == 'true'
    elif type(actual) != type(expected):
        return None
    if rule.op == 'eq':
        return actual == expected
    if rule.op == 'ne':
        return actual != expected
    return {'lt': actual < expected, 'le': actual <= expected, 'gt': actual > expected, 'ge': actual >= expected}[rule.op]


def identity(raw):
    return str(raw) if type(raw) in (str, int) and 0 < len(str(raw)) <= 256 else None


def facts(check, source, document):
    rows = decoded_table(document, source.format, source.rows)
    if not isinstance(rows, list):
        return None
    result = {}
    for row in rows:
        key = identity(at(row, check.key))
        tests = [predicate(at(row, r.field), r) for r in check.where]
        if key is None or (False not in tests and None in tests):
            return None
        wanted = all(tests)
        val = number(at(row, check.value)) if wanted and check.operation == 'sum' else None
        if check.operation == 'sum' and wanted and val is None:
            return None
        entry = (wanted, val)
        if key in result and result[key] != entry:
            return None
        result[key] = entry
    return result


def read_delivery(check, document):
    if document is ABSENT:
        return 'absent', [], None, 'missing_delivery'
    if document is UNKNOWN:
        return 'unreadable', [], None, 'delivery_unavailable'
    dest = check.delivery
    if dest.format == 'csv' and isinstance(document, str):
        try:
            columns = next(csv.reader(StringIO(document), strict=True), [])
        except csv.Error:
            return 'unreadable', [], None, 'invalid_csv'
        if columns != (dest.columns or [dest.field]):
            return 'unreadable', [], None, 'csv_header_mismatch'
    value = decoded_table(document, dest.format, dest.rows)
    if value is UNKNOWN:
        return 'unreadable', [], None, 'invalid_' + dest.format + '_or_container'
    if check.operation != 'collect':
        if dest.format != 'json' and isinstance(value, list) and len(value) == 1:
            value = value[0]
        scalar = at(value, dest.field)
        n = number(scalar) if dest.format != 'json' or type(scalar) in (int, float) else None
        return ('read', [], n, None) if n is not None else ('unreadable', [], None, 'expected_number')
    if not isinstance(value, list):
        return 'unreadable', [], None, 'expected_list'
    values = [identity(at(row, dest.field)) for row in value]
    return ('unreadable', [], None, 'missing_or_invalid_key') if None in values else ('read', values, None, None)


def same_path(value, wanted, root=None):
    if not isinstance(value, str):
        return False
    path = PurePosixPath(value)
    target = PurePosixPath(wanted)
    if root:
        path = path.relative_to(root) if path.is_relative_to(root) else path
        target = target.relative_to(root) if target.is_relative_to(root) else target
    return path == target


def matches(source, args, root=None):
    if not isinstance(args, dict):
        return False
    for k, wanted in source.args.items():
        actual = at(args, k)
        if source.file and wanted == source.file and same_path(actual, wanted, root):
            continue
        if type(actual) != type(wanted) or actual != wanted:
            return False
    return not source.file or any(same_path(v, source.file, root) for v in args.values())


def role(source, args):
    page = ('next' if args.get(source.cursor.argument) is not None else 'first') if source.cursor else ''
    return source_role(source, page)


def same_tool(source, name):
    return source.tool == name or (source.file and {source.tool, name} == {'read_file', 'read_text_file'})


def historical_roles(check, tool, args, value, clause):
    """A legacy call can illustrate a portable read. Multiple candidate sources need disambiguation."""
    if not isinstance(args, dict):
        return []
    if tool == 'read_multiple_files':
        # A multi-file historical call needs an unambiguous association between its own path and this source.
        bound = []
        for path, doc in batch_files(args, value):
            for src in check.sources:
                if src.file == path and same_tool(src, 'read_text_file') and facts(check, src, doc):
                    if len(check.sources) == 1 or mentioned(path, clause):
                        bound.append((role(src, {}), {}))
        return bound
    compatible = [s for s in check.sources if same_tool(s, tool) and facts(check, s, source_value(s, value))]
    exact = [s for s in compatible if matches(s, args)]
    candidates = exact or [s for s in compatible if s.file and mentioned(s.file, clause)]
    if not candidates and len(compatible) == 1 and not compatible[0].args:
        candidates = compatible
    if len(candidates) != 1:
        return []
    src = candidates[0]
    # The role already selects the actual target file. Historic absolute paths are not portable selectors.
    selectors = {k: v for k, v in args.items() if not (src.file and k in {'path', 'file_path'})}
    return [(role(src, args), argument_keys(selectors, clause))]


def source_observations(messages):
    for row in observations(messages):
        if row['is_error'] or not row['call_available']:
            continue
        yield row
        if row['tool'] == 'read_multiple_files':
            for path, doc in batch_files(row['arguments'], row['result']):
                yield {**row, 'tool': 'read_text_file', 'arguments': {'path':path}, 'result': doc}


def merge_facts(parts):
    merged = {}
    for part in parts:
        for k, v in part.items():
            if k in merged and merged[k] != v:
                return None
            merged[k] = v
    return merged


def declared_selectors(params, selectors, prefix=''):
    for name, value in params.items():
        if not prefix and name in {'access_token', 'api_key', 'authorization', 'password', 'refresh_token'}:
            continue
        path = prefix + name
        if isinstance(value, dict):
            if not declared_selectors(value, selectors, path + '.'):
                return False
        elif path not in selectors:
            return False
    return True


def cursor_universe(source, calls):
    if not source.cursor or not calls:
        return None
    cursor = source.cursor
    pages, query = {}, None
    for args, result, rows in calls:
        params = {k: v for k, v in args.items() if k != cursor.argument}
        # A closed cursor chain for an undeclared server-side filter proves only that narrower population.
        if not declared_selectors(params, source.args):
            return None
        token, nxt = args.get(cursor.argument), at(result, cursor.next)
        if (query is not None and params != query or nxt is UNKNOWN or
                any(t is not None and type(t) not in (str, int) for t in (token, nxt))):
            return None
        query = params
        if token in pages and pages[token] != (nxt, rows):
            return None
        pages[token] = (nxt, rows)
    visited, parts, token = set(), [], None
    while token in pages and token not in visited:
        visited.add(token)
        token, rows = pages[token]
        parts.append(rows)
        if token is None:
            return merge_facts(parts) if len(visited) == len(pages) else None
    return None


def measure_check(check, before, messages, inputs, document, *, root=None):
    status, keys, total, issue = read_delivery(check, document)
    delivered = set(keys)
    duplicates = len(keys) - len(delivered)
    calls = defaultdict(list)
    known, seen, reads, observed = set(), set(), [], []
    prior_facts = defaultdict(set)
    invalid = set()
    for prior, rows in ((True, source_observations(before)), (False, source_observations(messages))):
        for row in rows:
            args = row['arguments']
            for i, source in enumerate(check.sources):
                if not same_tool(source, row['tool']) or not matches(source, args, root):
                    continue
                value = source_value(source, row['result'])
                part = facts(check, source, value)
                if part is None:
                    if not prior:
                        invalid.add(i)
                    continue
                if not prior:
                    calls[i].append((args, value, part))
                    action = {'effect': role(source, args), 'callId': row['call_id'], 'selectors': argument_keys(args)}
                for key, datum in part.items():
                    unit = 'record:' + key
                    if prior:
                        known.add(unit)
                        prior_facts[key].add(datum)
                        continue
                    seen.add(unit)
                    reads.append({'unit': unit, **action})
                    observed.append((key, datum, i))
    # A file's complete, immutable start-state or an unbroken cursor chain can establish the full target.
    universes = []
    for i, source in enumerate(check.sources):
        full = facts(check, source, inputs.get(source.file, UNKNOWN)) if source.file else (
            cursor_universe(source, calls[i]) if i not in invalid else None)
        universes.append(full)
    all_sources_complete = all(u is not None for u in universes)
    explicit = merge_facts(universes) if all_sources_complete else None
    observed_rows = merge_facts({k: v} for k, v, _ in observed)
    contradiction = (observed_rows is None or (all_sources_complete and explicit is None) or
                     any(universes[i] is not None and universes[i].get(k) != v for k, v, i in observed))
    trusted = {} if contradiction else explicit if explicit is not None else observed_rows
    wanted = {k for k, v in trusted.items() if v[0]}
    exact = explicit is not None and not contradiction
    expected = None
    if exact and check.operation in ('count', 'sum'):
        expected = Decimal(len(wanted)) if check.operation == 'count' else sum((trusted[k][1] for k in wanted), Decimal(0))
    aggregate_ok = expected is not None and status == 'read' and total == expected
    covered_inputs = all(k in (observed_rows or {}) or prior_facts.get(k) == {trusted[k]} for k in wanted)
    evidence = []
    if not contradiction and status == 'read':
        for call, (key, datum, _) in zip(reads, observed, strict=True):
            if (check.operation == 'collect' and key in delivered or aggregate_ok and covered_inputs and datum[0]):
                evidence.append({**call, 'inScope': datum[0]})
    complete = False if issue and issue != 'delivery_unavailable' else None
    if exact and status == 'read':
        complete = wanted == delivered and duplicates == 0 if check.operation == 'collect' else aggregate_ok
    return {'known': sorted(known), 'seen': sorted(seen), 'reads': reads, 'evidence': evidence, 'threadIds': None,
            'checkDigest': digest(check.model_dump()), 'check': {
                'operation': check.operation, 'deliveryStatus': status, 'deliveryIssue': issue,
                'sourceComplete': exact, 'complete': complete,
                'conflictingObservations': contradiction, 'observedKeys': sorted(observed_rows or {}),
                'deliveredKeys': sorted(delivered), 'duplicateKeyCount': duplicates, 'missingKeys': sorted(wanted - delivered) if exact and
                    check.operation == 'collect' and status == 'read' else None,
                'unexpectedKeys': sorted(delivered - wanted) if exact and check.operation == 'collect' and status == 'read' else None,
                'unverifiedKeys': sorted(delivered - trusted.keys()) if not exact else [],
                'expectedValue': str(expected) if expected is not None else None,
                'deliveredValue': str(total) if total is not None else None}}
