"""Read-only, task-bound observations used by skill evolution."""

import csv
from collections import Counter
from io import StringIO
import hashlib
import json
from pathlib import PurePosixPath
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.checkpoints import safe_path


class Check(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    requirement: str = Field(min_length=1, max_length=4000)


class MergeRecords(Check):
    kind: Literal['merge_records']
    output: str
    manifest: str | None = None
    inputs: list[str] = Field(default_factory=list, max_length=100)
    key: str | None = None


class CopyFile(Check):
    kind: Literal['copy_file']
    source: str
    output: str


class ExactFile(Check):
    kind: Literal['exact_file']
    output: str
    value: str = Field(max_length=4000)


class UpdateRows(Check):
    kind: Literal['update_rows']
    table: str | None = None
    file: str | None = None
    key: str
    filter_column: str
    filter_value: str
    column: str
    value: str


TaskCheck = Annotated[MergeRecords | CopyFile | ExactFile | UpdateRows, Field(discriminator='kind')]


class Bindings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    checks: list[TaskCheck] = Field(max_length=6)


# Only these parameter-free, scoped instructions can enter a saved skill.
RULES = {
    'merge_records': ('When the task requires merging all listed inputs', 'read each listed input and include the requested records from every input in the output.'),
    'copy_file': ('When the task requires an exact file copy', 'read the requested source and preserve its contents in the destination.'),
    'exact_file': ('When the task specifies literal file contents', 'write the requested value exactly, preserving its whitespace and formatting.'),
    'update_rows': ('When the task requires updating a field for all matching rows', 'apply the change to every matching key and preserve the original value of that field outside the target set.'),
}


def grounded(check, prompt, service):
    """A binding can only name task parameters grounded in the original request."""
    quote = check.requirement
    start = prompt.find(quote)
    if start < 0 or service not in {'filesystem', 'postgres'}:
        return False
    left, right = prompt[:start].rstrip(' \t'), prompt[start + len(quote):].lstrip(' \t')
    stops = '.!?。！？\n'
    if left and left[-1] not in stops or right and quote[-1] not in stops and right[0] not in stops:
        return False  # A fragment can omit a negation or a trailing scope restriction.
    if isinstance(check, (MergeRecords, UpdateRows)) and not re.search(r'\b(all|each|every|entire)\b|所有|每[个条份行项]|全部', quote, re.I):
        return False
    if isinstance(check, UpdateRows):
        if bool(check.file) == bool(check.table) or bool(check.table) != (service == 'postgres'):
            return False
        if check.file and not named_path(check.file, quote):
            return False
        names = (check.key, check.column, check.filter_column)
        return (all(re.fullmatch(r'[a-zA-Z_][a-zA-Z_0-9]{0,62}', name) for name in (*names, check.table or 'file'))
                and len(set((check.key, check.column, check.filter_column))) == 3
                and all(v and v in quote for v in (check.table or check.file, check.column, check.filter_column, check.value, check.filter_value))
                and bool(re.search(r'unchanged|unmodified|preserv|untouched|不变|保持|保留', quote, re.I)))
    if service != 'filesystem':
        return False
    paths = [check.output]
    if isinstance(check, MergeRecords):
        if bool(check.manifest) == bool(check.inputs) or check.key and check.key not in quote:
            return False
        if re.search(r'\b(except|excluding|exclude|skip|deduplicate|distinct|unique|etc)\b|不包含|排除|跳过|去重|除外|\*', quote, re.I):
            return False
        paths += [check.manifest] if check.manifest else check.inputs
        remaining = quote
        for path in sorted(paths, key=len, reverse=True):
            remaining = remaining.replace(path, ' ')
        if re.search(r'\.(csv|json|tsv|xlsx|jsonl|txt)\b', remaining, re.I):
            return False  # An enumerated input cannot silently disappear from the binding.
    elif isinstance(check, CopyFile):
        paths.append(check.source)
    else:
        if check.value:
            if not re.search(r'(?<![A-Za-z0-9_])' + re.escape(check.value) + r'(?![A-Za-z0-9_])', quote):
                return False
        elif not re.search(r'\bempty\b|空', quote, re.I):
            return False
    return len(paths) == len(set(paths)) and all(named_path(path, quote) for path in paths)


def named_path(path, quote):
    return bool(path and path != '.' and not PurePosixPath(path).is_absolute() and '..' not in PurePosixPath(path).parts
                and re.search(r'(?<![A-Za-z0-9_./-])' + re.escape(path) + r'(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])', quote))


def read_bytes(root, path, budget):
    target = safe_path(root, path)
    if target.is_symlink() or not target.is_file():
        raise ValueError('The required regular file is unavailable.')
    with target.open('rb') as data:
        value = data.read(budget[0] + 1)
    budget[0] -= len(value)
    if budget[0] < 0:
        raise ValueError('The file evidence exceeds the observation budget.')
    return value


def records(path, raw):
    text = raw.decode('utf-8-sig')
    if path.lower().endswith('.csv'):
        reader = csv.DictReader(StringIO(text, newline=''), strict=True)
        if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
            raise ValueError('Expected a CSV header with unique field names.')
        rows = list(reader)
        if any(None in row or None in row.values() for row in rows):
            raise ValueError('The CSV rows do not match the header.')
    else:
        rows = json.loads(text)
    if not isinstance(rows, list):
        raise ValueError('Expected a complete JSON array or CSV table.')
    return rows


def record_keys(path, raw, key):
    return Counter(json.dumps(row[key] if key else row, sort_keys=True, ensure_ascii=False) for row in records(path, raw))


def manifest_paths(raw):
    text = raw.decode('utf-8-sig').strip()
    if text.startswith(('[', '{')):
        values = json.loads(text)
        if isinstance(values, dict):
            values = values['files']
    else:
        values = text.splitlines()
    if not isinstance(values, list) or not 1 <= len(values) <= 100 or not all(isinstance(v, str) and v for v in values):
        raise ValueError('Expected a bounded list of input paths.')
    if len(set(values)) != len(values):
        raise ValueError('The manifest contains duplicate paths.')
    return values


def database_rows(check, environment):
    # Only read bounded projections of ordinary tables in the disposable database.
    # Identifiers have already passed grounded(); no model-supplied SQL is executed.
    adapter = environment.database_snapshots
    columns = ', '.join(f'"{name}"::text' for name in (check.key, check.filter_column, check.column))
    def query(sql):
        return adapter.command('psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c',
                               'BEGIN READ ONLY; SET LOCAL statement_timeout=3000; ' + sql + '; COMMIT').decode()
    table = f'public."{check.table}"'
    if query(f"SELECT relkind FROM pg_class WHERE oid=to_regclass('{table}')").strip() != 'r':
        raise ValueError('An ordinary public table is required for row comparison.')
    data = query(f'SELECT CASE WHEN octet_length(cells) <= 8192 THEN cells END FROM '
                 f'(SELECT json_build_array({columns})::text AS cells FROM {table} LIMIT 1001) r').splitlines()
    if len(data) > 1000 or sum(map(len, data)) > 200000:
        raise ValueError('The row set exceeds the observation budget.')
    return [json.loads(line) for line in data]


def keyed_rows(check, environment, limit):
    if check.table:
        data = database_rows(check, environment)
    else:
        raw = read_bytes(environment.workspace, check.file, [limit])
        data = [(row[check.key], row[check.filter_column], row[check.column]) for row in records(check.file, raw)]
    rows = {}
    for key, selector, value in data:
        if key is None or key in rows:
            raise ValueError('The row keys are incomplete or non-unique.')
        if any(v is not None and not isinstance(v, str) for v in (selector, value)):
            raise ValueError('The filter and updated fields must have directly comparable text values.')
        rows[key] = [selector, value]
    return rows


def baseline(check, environment, limit):
    if isinstance(check, UpdateRows):
        rows = keyed_rows(check, environment, limit)
        targets = [k for k, (selector, _) in rows.items() if selector == check.filter_value]
        return dict(rows=rows, targets=targets, triggered=len(targets) > 1 and any(rows[k][1] != check.value for k in targets))
    root, budget = environment.workspace, [limit]
    if isinstance(check, MergeRecords):
        paths = check.inputs or manifest_paths(read_bytes(root, check.manifest, budget))
        if check.output in paths:
            raise ValueError('The output overlaps an input.')
        groups = [record_keys(path, read_bytes(root, path, budget), check.key) for path in paths]
        expected = sum(groups, Counter())
        existing = safe_path(root, check.output)
        already_equal = False
        if existing.is_file():
            raw = read_bytes(root, check.output, budget)
            try:
                already_equal = record_keys(check.output, raw, check.key) == expected
            except (ValueError, KeyError, TypeError):
                pass
        return dict(paths=paths, expected=expected, triggered=sum(bool(g) for g in groups) > 1 and not already_equal)
    expected = read_bytes(root, check.source, budget) if isinstance(check, CopyFile) else check.value.encode()
    output = safe_path(root, check.output)
    existed = output.exists()
    already_equal = existed and read_bytes(root, check.output, budget) == expected
    return dict(expected=hashlib.sha256(expected).hexdigest(), triggered=not already_equal)


def observe(check, before, environment, limit):
    if isinstance(check, UpdateRows):
        after = keyed_rows(check, environment, limit)
        targets = set(before['targets'])
        expected = {k: [selector, check.value if k in targets else value] for k, (selector, value) in before['rows'].items()}
        wrong = sorted((k for k in expected.keys() | after.keys() if expected.get(k) != after.get(k)), key=str)
        return not wrong, dict(targetCount=len(targets), rowCount=len(after), mismatchedKeys=wrong[:20])
    if not safe_path(environment.workspace, check.output).exists():
        return False, dict(output=check.output, missing=True)
    raw = read_bytes(environment.workspace, check.output, [limit])
    if isinstance(check, MergeRecords):
        try:
            actual = record_keys(check.output, raw, check.key)
        except (ValueError, KeyError, TypeError):
            return False, dict(output=check.output, reason='The output does not contain records in the requested format.')
        expected = before['expected']
        return actual == expected, dict(output=check.output, inputs=before['paths'], expectedRecords=expected.total(),
            actualRecords=actual.total(), missing=list((expected - actual).elements())[:20], extra=list((actual - expected).elements())[:20])
    checksum = hashlib.sha256(raw).hexdigest()
    details = dict(output=check.output, expectedSha256=before['expected'], actualSha256=checksum)
    if isinstance(check, CopyFile):
        if not safe_path(environment.workspace, check.source).is_file():
            return False, {**details, 'sourceMissing': True}
        source_digest = hashlib.sha256(read_bytes(environment.workspace, check.source, [limit])).hexdigest()
        details['sourceSha256'] = source_digest
        if source_digest != before['expected']:
            return False, details
    return checksum == before['expected'], details
