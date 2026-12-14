"""Persist generated skills and idempotent distillation jobs in the run database."""

import json
from datetime import datetime, timezone
from uuid import UUID, uuid4

from app.skill_history import save_version, step_ids
from app.storage import RequestConflict


def now():
    return datetime.now(timezone.utc).isoformat()


class SkillStore:
    def __init__(self, runs, artifacts=None):
        self.runs = runs
        self.artifacts = artifacts

    def initialize(self):
        with self.runs.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS skills (
                    id TEXT PRIMARY KEY, skill_json TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS skill_distillations (
                    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
                    request_json TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
                    status TEXT NOT NULL, job_json TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS skill_versions (
                    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
                    version INTEGER NOT NULL, snapshot TEXT NOT NULL, metadata TEXT NOT NULL,
                    PRIMARY KEY (skill_id, version)
                );
                CREATE TABLE IF NOT EXISTS skill_reviews (
                    run_id TEXT PRIMARY KEY REFERENCES runs(id),
                    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
                    version INTEGER NOT NULL, binding TEXT NOT NULL, report TEXT
                );
                CREATE INDEX IF NOT EXISTS skill_reviews_by_skill ON skill_reviews(skill_id, version);
            """)
            for row in db.execute('SELECT skill_json FROM skills s WHERE NOT EXISTS '
                                  '(SELECT 1 FROM skill_versions v WHERE v.skill_id=s.id)'):
                saved = json.loads(row[0])
                original = self._original_generation(saved) if saved['version'] > 1 else None
                if original:
                    save_version(db, original, 'distilled')
                    saved['stepIds'] = step_ids(saved, original)
                parent = 1 if original and saved['version'] == 2 else None
                save_version(db, saved, 'distilled' if saved['version'] == 1 else 'legacy', parent)
                db.execute('UPDATE skills SET skill_json=? WHERE id=?', (json.dumps(saved), saved['id']))

    def _original_generation(self, skill):
        if not self.artifacts:
            return None
        try:
            folder = self.artifacts / str(UUID(skill['runId'])) / 'skill-distillations' / str(UUID(skill['jobId']))
            original = json.loads((folder / 'skill.json').read_text())
            if (original.get('version') == 1 and original.get('markdown') and isinstance(original.get('content'), dict)
                    and all(original.get(key) == skill[key] for key in ('id', 'jobId', 'runId', 'evidenceSha256'))):
                return original
        except (KeyError, ValueError, OSError, TypeError, AttributeError):
            pass
        return None

    def recover_interrupted(self):
        with self.runs.connect() as db:
            rows = db.execute("SELECT job_json FROM skill_distillations WHERE status IN ('queued', 'running')").fetchall()
            for row in rows:
                job = json.loads(row['job_json'])
                job.update(status='failed', endedAt=now(), error='Distillation was interrupted. Submit the selection again to retry.')
                self._write_job(db, job)

    def create_job(self, run_id, request_id, source_ids, model):
        request = {'runId': str(run_id), 'sourceIds': sorted(source_ids)}
        with self.runs.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            existing = db.execute('SELECT request_json, job_json FROM skill_distillations WHERE request_id = ?',
                                  (str(request_id),)).fetchone()
            if existing:
                if json.loads(existing['request_json']) != request:
                    raise RequestConflict('requestId already used with a different trace selection')
                return json.loads(existing['job_json']), False
            job = dict(id=str(uuid4()), requestId=str(request_id), **request, model=model,
                       status='queued', createdAt=now(), skillId=None, error=None)
            db.execute('INSERT INTO skill_distillations VALUES (?, ?, ?, ?, ?, ?, ?)',
                       (job['id'], str(request_id), json.dumps(request), str(run_id), job['status'],
                        json.dumps(job), job['createdAt']))
            return job, True

    @staticmethod
    def _write_job(db, job):
        db.execute('UPDATE skill_distillations SET status = ?, job_json = ? WHERE id = ?',
                   (job['status'], json.dumps(job), job['id']))

    def update_job(self, job, **changes):
        updated = dict(job, **changes)
        with self.runs.connect() as db:
            self._write_job(db, updated)
        return updated

    def complete(self, job, skill):
        completed = dict(job, status='completed', skillId=skill['id'], endedAt=now(), error=None)
        with self.runs.connect() as db:
            skill['stepIds'] = step_ids(skill)
            for citation in skill.get('procedureEvidence', []):
                citation['stepId'] = skill['stepIds'][citation['step'] - 1]
            db.execute('INSERT INTO skills VALUES (?, ?, ?)',
                       (skill['id'], json.dumps(skill, ensure_ascii=False), skill['createdAt']))
            save_version(db, skill, 'distilled')
            self._write_job(db, completed)

    def job(self, job_id):
        with self.runs.connect() as db:
            row = db.execute('SELECT job_json FROM skill_distillations WHERE id = ?', (str(job_id),)).fetchone()
        return json.loads(row['job_json']) if row else None

    def jobs(self, run_id):
        with self.runs.connect() as db:
            rows = db.execute('SELECT job_json FROM skill_distillations WHERE run_id = ? ORDER BY created_at DESC',
                              (str(run_id),)).fetchall()
        return [json.loads(row['job_json']) for row in rows]

    def recent_jobs(self):
        with self.runs.connect() as db:
            rows = db.execute('SELECT job_json FROM skill_distillations ORDER BY created_at DESC LIMIT 100').fetchall()
        return [json.loads(row['job_json']) for row in rows]

    def get(self, skill_id):
        with self.runs.connect() as db:
            row = db.execute('SELECT skill_json FROM skills WHERE id = ?', (str(skill_id),)).fetchone()
        return json.loads(row['skill_json']) if row else None

    def edit(self, skill_id, expected_version, content, markdown):
        with self.runs.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT skill_json FROM skills WHERE id = ?', (str(skill_id),)).fetchone()
            if row is None:
                return None
            skill = json.loads(row['skill_json'])
            if skill['version'] != expected_version:
                raise RequestConflict('This skill was updated elsewhere. Load the latest version before saving again.')
            if all(skill['content'].get(key) == value for key, value in content.items()):
                return skill
            save_version(db, skill, 'legacy')
            # Keep the frozen generation evidence and provenance; only editable fields change.
            updated = dict(skill, name=content['name'], description=content['description'],
                           content={**skill['content'], **content}, markdown=markdown,
                           version=skill['version'] + 1, updatedAt=now(), manuallyEdited=True,
                           status='draft', validation='not_evaluated')
            updated.pop('stepIds', None)
            updated['stepIds'] = step_ids(updated, skill)
            updated['rules'] = [rule for rule in skill.get('rules', []) if rule['stepId'] in updated['stepIds']]
            save_version(db, updated, 'manual', skill['version'])
            db.execute('UPDATE skills SET skill_json = ? WHERE id = ?',
                       (json.dumps(updated, ensure_ascii=False), str(skill_id)))
        return updated

    def version(self, skill_id, version):
        with self.runs.connect() as db:
            row = db.execute('SELECT snapshot FROM skill_versions WHERE skill_id=? AND version=?',
                             (str(skill_id), version)).fetchone()
        return json.loads(row[0]) if row else None

    def history(self, skill_id):
        with self.runs.connect() as db:
            state = db.execute("SELECT json_extract(skill_json,'$.validation') FROM skills WHERE id=?", (str(skill_id),)).fetchone()
            versions = [json.loads(r[0]) for r in db.execute(
                'SELECT metadata FROM skill_versions WHERE skill_id=? ORDER BY version', (str(skill_id),))]
            reviews = []
            for r in db.execute('SELECT s.*,json_extract(r.run_json,\'$.status\') AS status FROM skill_reviews s '
                                'JOIN runs r ON r.id=s.run_id WHERE skill_id=? ORDER BY r.created_at DESC', (str(skill_id),)):
                reviews.append(dict(runId=r['run_id'], version=r['version'], status=r['status'],
                                    report=json.loads(r['report']) if r['report'] else None))
        return dict(versions=versions, reviews=reviews, validation=state[0] if state else None)

    def binding(self, run_id):
        with self.runs.connect() as db:
            row = db.execute('SELECT binding FROM skill_reviews WHERE run_id=? AND report IS NULL', (str(run_id),)).fetchone()
        return json.loads(row[0]) if row else None

    def unfinished_reviews(self, skill_id=None):
        query = """SELECT s.run_id FROM skill_reviews s JOIN runs r ON r.id=s.run_id
            WHERE s.report IS NULL AND json_extract(r.run_json,'$.status') IN ('completed','blocked','failed')"""
        with self.runs.connect() as db:
            rows = db.execute(query + ' AND s.skill_id=?', (str(skill_id),)) if skill_id else db.execute(query)
            return [r[0] for r in rows]

    def finish_review(self, run, report, apply_changes):
        with self.runs.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT k.skill_json FROM skills k JOIN skill_reviews r ON r.skill_id=k.id '
                             'WHERE r.run_id=? AND r.report IS NULL', (str(run.id),)).fetchone()
            if not row:
                return
            latest = json.loads(row[0])
            changes = report['changes']
            candidate = None
            if changes:
                manual_intervened = db.execute("""SELECT 1 FROM skill_versions WHERE skill_id=?
                    AND version>? AND json_extract(metadata, '$.origin') != 'automatic' LIMIT 1""",
                    (latest['id'], run.skill.version)).fetchone()
                if not manual_intervened:
                    candidate = apply_changes(latest, changes)
            if candidate:
                save_version(db, candidate, 'automatic', latest['version'], changes, str(run.id), run.skill.version)
                db.execute('UPDATE skills SET skill_json=? WHERE id=?', (json.dumps(candidate), latest['id']))
                report['candidateVersion'] = candidate['version']
            elif changes:
                report['note'] = 'The checked change no longer fits the current saved step. The suggestion remains attached to the version that produced it.'
            db.execute('UPDATE skill_reviews SET report=? WHERE run_id=?', (json.dumps(report), str(run.id)))
            if not candidate and latest['version'] == run.skill.version and latest.get('rules'):
                outcomes = db.execute("""SELECT json_extract(o.value,'$.kind') kind, json_extract(o.value,'$.outcome') outcome
                    FROM skill_reviews, json_each(report,'$.observations') o WHERE skill_id=? AND version=?
                    AND json_array_length(o.value,'$.testingSteps')>0""", (latest['id'], latest['version'])).fetchall()
                passed = {r['kind'] for r in outcomes if r['outcome'] == 'passed'}
                if any(r['outcome'] == 'failed' for r in outcomes):
                    latest.update(status='candidate', validation='contradicted')
                elif passed:
                    complete = all(r['kind'] in passed for r in latest['rules'])
                    latest.update(status='verified_in_scope' if complete else 'candidate',
                                  validation='checked_in_scope' if complete else 'partially_checked')
                db.execute('UPDATE skills SET skill_json=? WHERE id=?', (json.dumps(latest), latest['id']))

    def list(self):
        with self.runs.connect() as db:
            rows = db.execute('SELECT skill_json FROM skills ORDER BY created_at DESC, id DESC').fetchall()
        return [json.loads(row['skill_json']) for row in rows]

    def delete(self, skill_id, expected_version):
        with self.runs.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT skill_json FROM skills WHERE id = ?', (str(skill_id),)).fetchone()
            if row is None:
                return False
            skill = json.loads(row['skill_json'])
            if skill['version'] != expected_version:
                raise RequestConflict('This skill was updated elsewhere. Review the latest version before deleting.')
            db.execute('DELETE FROM skills WHERE id = ?', (str(skill_id),))
            # Keep generation history and request idempotency, but remove the library link.
            # Existing runs retain their frozen Skill snapshots and trace evidence.
            jobs = db.execute("SELECT job_json FROM skill_distillations "
                              "WHERE json_extract(job_json, '$.skillId') = ?", (str(skill_id),)).fetchall()
            for row in jobs:
                job = dict(json.loads(row['job_json']), skillId=None, skillDeletedAt=now())
                self._write_job(db, job)
        return True
