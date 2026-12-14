"""Read materialized data through the existing checkpoint adapters."""

from pathlib import PurePosixPath
import sqlite3

from app.result_records import ABSENT, UNKNOWN
from app.trace_readback import native_db, native_file, submitted_answer


MAX_DOCUMENT_BYTES = 2 * 1024 * 1024


def checkpoint_file(checkpoint, name, snapshots, email=None):
    if not checkpoint:
        return UNKNOWN
    if checkpoint.get('kind') == 'filesystem' and snapshots:
        path = PurePosixPath(name)
        if path.is_absolute():
            root = checkpoint.get('workspace')
            if not root or not path.is_relative_to(root):
                return UNKNOWN
            path = path.relative_to(root)
        entries = checkpoint.get('entries')
        if entries is None:
            return UNKNOWN
        entry = entries.get(str(path))
        if entry is None:
            return ABSENT
        if entry.get('type') != 'file' or entry['bytes'] > MAX_DOCUMENT_BYTES:
            return UNKNOWN
        return snapshots.content(entry['sha256']).read_text(encoding='utf-8')
    if checkpoint.get('nativeDirectory') and email:
        with native_db(checkpoint, 'file_system') as db:
            file = native_file(db, email, name)
            if file is None:
                return UNKNOWN
            if not file:
                return ABSENT
            return file[0] if isinstance(file[0], str) and len(file[0].encode()) <= MAX_DOCUMENT_BYTES else UNKNOWN
    return UNKNOWN


def safe_file(checkpoint, name, snapshots, email=None):
    try:
        return checkpoint_file(checkpoint, name, snapshots, email)
    except (ValueError, OSError, sqlite3.Error, ImportError):
        return UNKNOWN


def documents(check, previous, candidate, snapshots, email, answer):
    inputs = {s.file: safe_file(previous, s.file, snapshots, email) for s in check.sources if s.file}
    delivery = check.delivery
    if delivery.kind == 'file':
        answer = safe_file(candidate, delivery.file, snapshots, email)
    elif delivery.kind == 'submission':
        try:
            answer = submitted_answer(previous, candidate, email) if email and candidate else UNKNOWN
            if answer is None:
                answer = ABSENT
        except (ValueError, TypeError, OSError, sqlite3.Error, ImportError):
            answer = UNKNOWN
    return inputs, answer
