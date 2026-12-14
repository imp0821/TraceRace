"""Read an AppWorld subtask's declared output from its immutable native checkpoints."""

from contextlib import closing, contextmanager
import json
from pathlib import Path
import sqlite3


@contextmanager
def native_db(checkpoint, app):
    from appworld.apps.lib.models.db import apply_db_changes, get_db_home_path

    base = Path(get_db_home_path(storage_type='disk', type='base')) / (app + '.db')
    changes = Path(checkpoint['nativeDirectory']) / (app + '.jsonl')
    if not changes.is_file():
        raise FileNotFoundError(app)
    with closing(sqlite3.connect(':memory:')) as copy:
        with closing(sqlite3.connect(base.resolve().as_uri() + '?mode=ro', uri=True)) as original:
            original.backup(copy)
        apply_db_changes(copy, str(changes))
        copy.execute('PRAGMA query_only=ON')
        yield copy


def native_file(db, email, path):
    owner = db.execute('SELECT id,first_name FROM users WHERE email=?', (email,)).fetchone()
    if not owner:
        return None
    path = '/home/' + owner[1].lower() + '/' + path[2:] if path.startswith('~/') else '/' + path.lstrip('/')
    return db.execute('SELECT content FROM files WHERE user_id=? AND path=?', (owner[0], path)).fetchone() or ()


def submitted_answer(previous, candidate, email):
    if not any(c.get('app') == 'supervisor' for c in candidate.get('changes', [])):
        return None
    with native_db(previous, 'supervisor') as db:
        active = db.execute('SELECT t.id FROM tasks t JOIN supervisors s ON t.supervisor_id=s.id '
                            'WHERE t.status IS NULL AND s.email=?', (email,)).fetchall()
    if len(active) == 1:
        with native_db(candidate, 'supervisor') as db:
            submitted = db.execute("SELECT answer FROM tasks WHERE id=? AND status='success'", active[0]).fetchone()
        if submitted:
            value = json.loads(submitted[0])
            return value if isinstance(value, str) else json.dumps(value)
    return None


def thread_readback(previous, candidate, target, email):
    # The requested mailbox is fixed at the *start* of the subtask. Moving threads during
    # an attempt must not redefine its target. File contents come from the candidate state.
    with native_db(previous, 'gmail') as db:
        owner = db.execute('SELECT id FROM users WHERE email=?', (email,)).fetchone()
        if not owner:
            return None
        conditions = []
        if 'inbox' in target['folders']:
            conditions.append('(incoming=1 AND archived=0 AND spam=0 AND snoozed_until IS NULL)')
        if 'archive' in target['folders']:
            conditions.append('archived=1')
        expected = {str(row[0]) for row in db.execute('SELECT id FROM user_email_threads WHERE user_id=? AND ('
                                                       + ' OR '.join(conditions) + ')', owner)}
    result = {'expected': expected}
    if path := target.get('output_file'):
        if not candidate:
            return result
        with native_db(candidate, 'file_system') as db:
            file = native_file(db, email, path)
            if file is not None:
                result['file'] = file[0] if file else '[]'
    elif candidate:
        answer = submitted_answer(previous, candidate, email)
        if answer is not None:
            result['submitted'] = answer
    return result
