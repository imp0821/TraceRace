"""Declarative, read-only subtask result checks produced by the workflow planner."""

from hashlib import sha256
import json
from pathlib import PurePosixPath
import re
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, TypeAdapter, model_validator


class CheckModel(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True, strict=True, allow_inf_nan=False)


def field_path(value):
    if value == '$':
        return ''
    if value and (not re.fullmatch(r'[\w-]+(?:\.[\w-]+){0,7}', value) or len(value) > 160):
        raise ValueError('Use a dotted field path or the empty string for the root')
    if re.search('password|access_token|refresh_token|credential|secret|authorization|api_key', value, re.I):
        raise ValueError('A credential is not a result field')
    return value


def file_name(value):
    if (not value.strip() or len(value) > 512 or '\x00' in value or '\\' in value or
            '..' in PurePosixPath(value).parts or value.endswith('/') or PurePosixPath(value).name in {'', '~'}):
        raise ValueError('Use a concrete task file path')
    return value


def mentioned(path, text):
    return bool(re.search(r'(?<![\w./~-])' + re.escape(path) + r'(?![\w/-]|\.\w)', text))


FieldPath = Annotated[str, AfterValidator(field_path)]
NonemptyPath = Annotated[FieldPath, Field(min_length=1)]
FileName = Annotated[str, AfterValidator(file_name)]
Scalar = Annotated[str, Field(max_length=256)] | bool | int | float


class Predicate(CheckModel):
    field: NonemptyPath
    op: Literal['eq', 'ne', 'lt', 'le', 'gt', 'ge']
    value: Scalar

    @model_validator(mode='after')
    def ordered_value(self):
        if self.op in {'lt', 'le', 'gt', 'ge'} and type(self.value) not in (int, float):
            raise ValueError('Order comparisons require a JSON number')
        return self


class Cursor(CheckModel):
    argument: NonemptyPath = Field(pattern=r'^[\w-]+$')
    next: NonemptyPath


class RecordSource(CheckModel):
    tool: str = Field(pattern=r'^[\w.-]{1,128}$')
    format: Literal['json', 'csv'] = 'json'
    rows: FieldPath = ''
    args: dict[NonemptyPath, Scalar] = Field(default_factory=dict, max_length=8)
    file: FileName | None = None
    cursor: Cursor | None = None

    @model_validator(mode='after')
    def source_kind(self):
        if self.file and self.cursor or self.cursor and self.cursor.argument in self.args:
            raise ValueError('A file and a cursor describe different source boundaries')
        if self.format == 'csv' and self.rows:
            raise ValueError('CSV rows start at the root')
        return self


class Delivery(CheckModel):
    kind: Literal['answer', 'file', 'submission']
    file: FileName | None = None
    format: Literal['json', 'csv', 'lines'] = 'json'
    rows: FieldPath = ''
    field: FieldPath = ''
    columns: list[NonemptyPath] | None = Field(default=None, min_length=1, max_length=32)

    @model_validator(mode='after')
    def output_kind(self):
        if (self.kind == 'file') != bool(self.file):
            raise ValueError('Only a file delivery has a file path')
        if self.format != 'json' and self.rows or self.format == 'lines' and self.field:
            raise ValueError('Only JSON has a nested row path; lines contain scalar values')
        if self.format == 'csv' and not self.field:
            raise ValueError('Name the delivery column for a CSV file')
        if self.columns and (self.format != 'csv' or self.field not in self.columns or
                             len(set(self.columns)) != len(self.columns)):
            raise ValueError('CSV columns must be unique and include the result column')
        return self


class RecordCheck(CheckModel):
    kind: Literal['records']
    sources: list[RecordSource] = Field(min_length=1, max_length=6)
    key: FieldPath
    where: list[Predicate] = Field(default_factory=list, max_length=8)
    operation: Literal['collect', 'count', 'sum'] = 'collect'
    value: FieldPath = ''
    delivery: Delivery

    @model_validator(mode='before')
    @classmethod
    def csv_projection(cls, spec):
        if not isinstance(spec, dict):
            return spec
        dest = spec.get('delivery')
        if not isinstance(dest, dict) or dest.get('format') != 'csv' or dest.get('field', '') != '':
            return spec
        columns = dest.get('columns')
        if isinstance(columns, list) and len(columns) == 1:
            field = columns[0]
        elif columns is None and spec.get('operation', 'collect') == 'collect':
            field = spec.get('key')
        else:
            return spec
        if isinstance(field, str) and field and '.' not in field:
            return {**spec, 'delivery': {**dest, 'field': field}}
        return spec

    @model_validator(mode='after')
    def distinct_sources(self):
        if (self.operation == 'sum') != bool(self.value):
            raise ValueError('Only sum requires a numeric value field')
        if len({digest(source_signature(s)) for s in self.sources}) != len(self.sources):
            raise ValueError('Repeated record source')
        return self


class Unobservable(CheckModel):
    kind: Literal['unobservable'] = 'unobservable'
    reason: str = Field(min_length=1, max_length=400)


class NativeCheck(CheckModel):
    """An existing checkpoint check advertised by the current environment."""
    kind: Literal['native']
    adapter: Literal['gmail_thread_ids', 'postgres.inspect_columns', 'filesystem.write_file']


ResultCheck = Annotated[RecordCheck | NativeCheck | Unobservable, Field(discriminator='kind')]
CHECK = TypeAdapter(ResultCheck)


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def source_signature(source):
    value = source.model_dump()
    if source.file:
        if source.tool in {'read_file', 'read_text_file'}:
            value['tool'] = 'read_text_file'
        value['args'] = {k: v for k, v in source.args.items() if not (k in {'path', 'file_path'} and v == source.file)}
    return value


def check_scope(service, check):
    value = check.model_dump()
    if isinstance(check, RecordCheck):
        value['delivery'].pop('file')  # Renaming a delivery preserves the criterion; its input selectors still matter.
        if check.delivery.format == 'csv':
            value['delivery']['columns'] = check.delivery.columns or [check.delivery.field]
        value['sources'] = sorted((source_signature(s) for s in check.sources), key=digest)
        value['where'].sort(key=digest)
    return f'{service}/check/{digest(value)}'


def source_role(source, page=''):
    return 'planned:' + digest(source_signature(source))[:24] + (':' + page if page else '')
