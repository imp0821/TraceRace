import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from uuid import UUID, uuid4

from app.schemas import CreateRun, Event, Run, RunStatus, SkillReference, SkillSnapshot, WorkflowPlan
from app.skill_execution import execution_summary, skill_preflight
from app.skill_history import save_version, select_version
from app.trace_coverage import trace_deltas


class RequestConflict(Exception):
    pass


class RunStore:
    """Short transactions and per-call connections, safe for API worker threads."""

    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    request_id TEXT NOT NULL UNIQUE,
                    request_json TEXT NOT NULL,
                    run_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS events (
                    run_id TEXT NOT NULL REFERENCES runs(id),
                    sequence INTEGER NOT NULL,
                    event_json TEXT NOT NULL,
                    PRIMARY KEY (run_id, sequence)
                );
                CREATE TABLE IF NOT EXISTS trace_utility (
                    trace_id TEXT PRIMARY KEY,
                    value REAL NOT NULL CHECK (value >= 0 AND value <= 1)
                );
                CREATE TABLE IF NOT EXISTS trace_utility_feedback (
                    id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL,
                    subtask_id TEXT NOT NULL,
                    source_attempt_id TEXT NOT NULL,
                    trace_id TEXT NOT NULL,
                    feedback_json TEXT NOT NULL,
                    UNIQUE (run_id, subtask_id, source_attempt_id, trace_id)
                );
                CREATE TABLE IF NOT EXISTS trace_coverage_receipts (
                    run_id TEXT NOT NULL, subtask_id TEXT NOT NULL, receipt_json TEXT NOT NULL,
                    PRIMARY KEY (run_id, subtask_id)
                );
                CREATE TABLE IF NOT EXISTS trace_effect_members (
                    service TEXT NOT NULL, scope TEXT NOT NULL, fragment_id TEXT NOT NULL, trace_id TEXT NOT NULL,
                    step_id INTEGER NOT NULL, effect TEXT NOT NULL, status TEXT NOT NULL, observations INTEGER NOT NULL,
                    PRIMARY KEY (service, scope, fragment_id, trace_id, step_id, effect, status)
                );
                CREATE TABLE IF NOT EXISTS trace_fragment_relations (
                    service TEXT NOT NULL, scope TEXT NOT NULL, left TEXT NOT NULL, right TEXT NOT NULL,
                    kind TEXT NOT NULL, observations INTEGER NOT NULL,
                    PRIMARY KEY (service, scope, left, right, kind)
                );
                CREATE TABLE IF NOT EXISTS trace_effect_scores (
                    service TEXT NOT NULL, scope TEXT NOT NULL, trace_id TEXT NOT NULL,
                    value REAL NOT NULL CHECK (value BETWEEN 0 AND 1), PRIMARY KEY (service, scope, trace_id)
                );
            """)

    def trace_utilities(self, service=None, scope=None) -> dict[str, float]:
        with self.connect() as connection:
            return self._trace_utilities(connection, service, scope)

    @staticmethod
    def _trace_utilities(connection, service, scope):
        scores = dict(connection.execute('SELECT trace_id,value FROM trace_utility'))
        if scope is not None:
            scores.update(connection.execute('SELECT trace_id,value FROM trace_effect_scores '
                                             'WHERE service=? AND scope=?', (service, scope)))
        return scores

    def coverage_profile(self, service, scope=None):
        with self.connect() as db:
            db.execute('BEGIN')
            return {'utility': self._trace_utilities(db, service, scope),
                    'members': [dict(r) for r in db.execute(
                        'SELECT * FROM trace_effect_members WHERE service=?', (service,))],
                    'relations': [dict(r) for r in db.execute(
                        'SELECT * FROM trace_fragment_relations WHERE service=?', (service,))]}

    def settle_coverage(self, receipt):
        """Publish a subtask receipt and its retrieval projection together, once across workers."""
        service, scope = receipt['service'], receipt['scope']
        deltas = trace_deltas(receipt['witnesses'])
        feedback = []
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            inserted = db.execute('INSERT INTO trace_coverage_receipts VALUES (?, ?, ?) '
                                  'ON CONFLICT DO NOTHING', (receipt['runId'], receipt['subtaskId'],
                                                             json.dumps(receipt, ensure_ascii=False)))
            if not inserted.rowcount:
                return []
            # Archived runs can already have whole-lesson scalar feedback. New
            # provenance may add relationships without settling that lesson twice.
            if db.execute('SELECT 1 FROM trace_utility_feedback WHERE run_id=? AND subtask_id=? '
                          'AND source_attempt_id=? LIMIT 1', (receipt['runId'], receipt['subtaskId'],
                                                            receipt['sourceAttemptId'])).fetchone():
                deltas = {}
            db.executemany('INSERT INTO trace_effect_members VALUES (?, ?, ?, ?, ?, ?, ?, 1) '
                           'ON CONFLICT DO UPDATE SET observations=observations+1', [
                (service, scope, r['fragmentId'], r['traceId'], r['stepId'], r['effect'], r['status'])
                for r in receipt['members']])
            db.executemany('INSERT INTO trace_fragment_relations VALUES (?, ?, ?, ?, ?, 1) '
                           'ON CONFLICT DO UPDATE SET observations=observations+1', [
                (service, scope, r['left'], r['right'], r['kind']) for r in receipt['relations']])
            for trace, change in deltas.items():
                key = (service, scope, trace)
                row = db.execute('SELECT value FROM trace_effect_scores WHERE service=? AND scope=? AND trace_id=?',
                                 key).fetchone() or db.execute('SELECT value FROM trace_utility WHERE trace_id=?',
                                                               (trace,)).fetchone()
                old = row[0] if row else 0.5
                new = round(max(0.0, min(1.0, old + change)), 12)
                db.execute('INSERT INTO trace_effect_scores VALUES (?, ?, ?, ?) '
                           'ON CONFLICT DO UPDATE SET value=excluded.value', (*key, new))
                source, attempt = receipt['sourceAttemptId'], receipt['attemptId']
                record_key = (receipt['runId'], receipt['subtaskId'], source, trace)
                ident = sha256(json.dumps(record_key).encode()).hexdigest()
                item = {'id': ident, 'runId': receipt['runId'], 'subtaskId': receipt['subtaskId'], 'traceId': trace,
                        'sourceAttemptId': source, 'attemptId': attempt, 'experienceSha256': receipt['experienceSha256'],
                        'traceCount': len(deltas), 'scope': scope, 'ruleVersion': 'observed-coverage-v1',
                        'evidenceKind': 'repair-success' if change > 0 else 'constraint-violation',
                        'outcome': 'success' if receipt['outcome'] == 'completed' else 'failure',
                        'evidenceIds': [source, attempt], 'oldValue': old, 'delta': round(new - old, 12),
                        'newValue': new, 'recordedAt': datetime.now(timezone.utc).isoformat()}
                db.execute('INSERT INTO trace_utility_feedback VALUES (?, ?, ?, ?, ?, ?)',
                           (ident, *record_key, json.dumps(item)))
                feedback.append(item)
        return [receipt, *feedback]

    def settle_trace_utility(self, *, run_id, subtask_id, source_attempt_id, attempt_id,
                             experience_sha256, trace_ids, outcome, failure_kind=None, reason=None) -> list[dict]:
        """Split one replay outcome across cited traces; persist scores and receipts atomically."""
        if outcome not in {'success', 'failure'}:
            raise ValueError('Utility requires a terminal replay outcome')
        trace_ids = sorted(set(trace_ids))
        if not trace_ids:
            return []
        run_id = str(run_id)
        change = (0.1 if outcome == 'success' else -0.1) / len(trace_ids)
        feedback = []
        with self.connect() as connection:
            connection.execute('BEGIN IMMEDIATE')
            # A prepared lesson is settled once, even if a terminal event is delivered again.
            if (connection.execute('SELECT 1 FROM trace_coverage_receipts WHERE run_id=? AND subtask_id=?',
                                   (run_id, subtask_id)).fetchone() or
                    connection.execute('SELECT 1 FROM trace_utility_feedback WHERE run_id=? AND subtask_id=? '
                                       'AND source_attempt_id=? LIMIT 1',
                                       (run_id, subtask_id, source_attempt_id)).fetchone()):
                return []
            for trace_id in trace_ids:
                row = connection.execute('SELECT value FROM trace_utility WHERE trace_id=?', (trace_id,)).fetchone()
                old = row['value'] if row else 0.5
                new = round(max(0.0, min(1.0, old + change)), 12)
                key = sha256(json.dumps([run_id, subtask_id, source_attempt_id, trace_id]).encode()).hexdigest()
                item = {'id': key, 'runId': run_id, 'subtaskId': subtask_id, 'traceId': trace_id,
                        'sourceAttemptId': source_attempt_id, 'attemptId': attempt_id,
                        'experienceSha256': experience_sha256, 'traceCount': len(trace_ids),
                        'evidenceKind': 'repair-success' if outcome == 'success' else 'replay-failure',
                        'evidenceIds': [source_attempt_id, attempt_id], 'outcome': outcome,
                        'oldValue': old, 'delta': round(new - old, 12), 'newValue': new,
                        'failureKind': failure_kind, 'reason': reason,
                        'recordedAt': datetime.now(timezone.utc).isoformat()}
                connection.execute('INSERT INTO trace_utility VALUES (?, ?) '
                                   'ON CONFLICT(trace_id) DO UPDATE SET value=excluded.value', (trace_id, new))
                connection.execute('INSERT INTO trace_utility_feedback VALUES (?, ?, ?, ?, ?, ?)',
                                   (key, run_id, subtask_id, source_attempt_id, trace_id, json.dumps(item)))
                feedback.append(item)
        return feedback

    def existing_request(self, request: CreateRun):
        with self.connect() as connection:
            row = connection.execute('SELECT request_json, run_json FROM runs WHERE request_id=?',
                                     (str(request.request_id),)).fetchone()
        if not row:
            return None
        if CreateRun.model_validate_json(row['request_json']) != request:
            raise RequestConflict('requestId already used with different content')
        return Run.model_validate_json(row['run_json'])

    def create(self, request: CreateRun, *, skill_binding=None) -> Run:
        request_json = request.model_dump_json()
        with self.connect() as connection:
            # Serialize the idempotency check and insert across worker processes.
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT request_json, run_json FROM runs WHERE request_id = ?",
                (str(request.request_id),),
            ).fetchone()
            if existing:
                if CreateRun.model_validate_json(existing["request_json"]).model_dump() != request.model_dump():
                    raise RequestConflict("requestId already used with different content")
                return Run.model_validate_json(existing["run_json"])

            snapshot = None
            if request.resume_from:
                parent_row = connection.execute('SELECT run_json FROM runs WHERE id = ?',
                                                (str(request.resume_from.run_id),)).fetchone()
                if parent_row is None:
                    raise ValueError('Resume source run not found')
                snapshot = Run.model_validate_json(parent_row['run_json']).skill
                reference = SkillReference(id=snapshot.id, version=snapshot.version) if snapshot else None
                if request.skill is not None and request.skill != reference:
                    raise ValueError('A resumed run must retain its original Skill')
            elif request.skill:
                row = connection.execute('SELECT skill_json FROM skills WHERE id = ?',
                                         (str(request.skill.id),)).fetchone()
                if row is None:
                    raise ValueError('Selected Skill not found')
                saved = json.loads(row['skill_json'])
                save_version(connection, saved, 'legacy')
                if request.follow_skill_updates:
                    saved = select_version(connection, saved, (skill_binding or {}).get('checks', []))
                elif saved['version'] != request.skill.version:
                    raise RequestConflict('This Skill has changed. Select its latest version before starting.')
                snapshot = SkillSnapshot(id=saved['id'], version=saved['version'],
                                         name=saved['name'], markdown=saved['markdown'])
            run = Run(
                id=uuid4(), created_at=datetime.now(timezone.utc),
                **{**request.model_dump(exclude={'follow_skill_updates'}), 'skill': snapshot,
                   'config': request.config.model_copy(update={'trace_guidance': False}) if snapshot else request.config},
            )
            skill_preflight(run)
            event = Event(
                run_id=run.id, sequence=1, type="RUN_CREATED",
                occurred_at=run.created_at,
                payload={"run": run.model_dump(mode="json", by_alias=True)},
            )
            connection.execute(
                "INSERT INTO runs VALUES (?, ?, ?, ?, ?)",
                (str(run.id), str(run.request_id), request_json,
                 run.model_dump_json(), run.created_at.isoformat()),
            )
            connection.execute(
                "INSERT INTO events VALUES (?, ?, ?)",
                (str(run.id), event.sequence, event.model_dump_json()),
            )
            if snapshot and skill_binding is not None and not request.resume_from:
                connection.execute('INSERT INTO skill_reviews VALUES (?,?,?,?,NULL)',
                    (str(run.id), str(snapshot.id), snapshot.version, json.dumps(skill_binding)))
                self._append(connection, run.id, 'SKILL_CHECK_BOUND', skill_binding)
        return run

    def get(self, run_id: UUID) -> Run | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT run_json FROM runs WHERE id = ?", (str(run_id),)
            ).fetchone()
        return Run.model_validate_json(row["run_json"]) if row else None

    def list_runs(self, limit: int) -> list[Run]:
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT run_json FROM runs ORDER BY created_at DESC, id DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [Run.model_validate_json(row["run_json"]) for row in rows]

    def skill_executions(self, skill_id: UUID, limit: int) -> list[dict]:
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT run_json FROM runs WHERE json_extract(run_json, '$.skill.id') = ? "
                "ORDER BY created_at DESC, id DESC LIMIT ?", (str(skill_id), limit),
            ).fetchall()
            runs = [Run.model_validate_json(row['run_json']) for row in rows]
            if not runs:
                return []
            events = {str(run.id): [] for run in runs}
            for row in connection.execute(
                f"SELECT event_json FROM events WHERE run_id IN ({','.join('?' for _ in runs)}) "
                "AND json_extract(event_json, '$.type') IN "
                "('MODEL_REQUESTED', 'SUBTASK_EXECUTION_STARTED', 'SUBTASK_COMMITTED', 'VERIFICATION_COMPLETED') "
                "ORDER BY run_id, sequence", list(events),
            ):
                event = Event.model_validate_json(row['event_json'])
                events[str(event.run_id)].append(event)
        return [execution_summary(run, events[str(run.id)]) for run in runs]

    def events(self, run_id: UUID, after: int, limit: int) -> list[Event]:
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT event_json FROM events WHERE run_id = ? AND sequence > ? "
                "ORDER BY sequence LIMIT ?", (str(run_id), after, limit),
            ).fetchall()
        return [Event.model_validate_json(row["event_json"]) for row in rows]

    def _append(self, connection, run_id: UUID, event_type: str, payload: dict) -> Event:
        sequence = connection.execute(
            "SELECT COALESCE(MAX(sequence), 0) + 1 FROM events WHERE run_id = ?", (str(run_id),),
        ).fetchone()[0]
        event = Event(
            run_id=run_id, sequence=sequence, type=event_type,
            occurred_at=datetime.now(timezone.utc), payload=payload,
        )
        connection.execute("INSERT INTO events VALUES (?, ?, ?)", (str(run_id), sequence, event.model_dump_json()))
        return event

    def record(self, run_id: UUID, event_type: str, payload: dict) -> Event:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            return self._append(connection, run_id, event_type, payload)

    def transition(
        self, run_id: UUID, status: RunStatus, *, expected: RunStatus,
        result: dict | None = None,
    ) -> Run:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT run_json FROM runs WHERE id = ?", (str(run_id),)).fetchone()
            if row is None:
                raise KeyError(run_id)
            run = Run.model_validate_json(row["run_json"])
            if run.status != expected:
                raise RequestConflict(f"Run is {run.status}, expected {expected}; create a new run to retry")
            values = run.model_dump()
            values.update(status=status, result=result)
            values["started_at" if status == "running" else "ended_at"] = datetime.now(timezone.utc)
            updated = Run.model_validate(values)
            connection.execute("UPDATE runs SET run_json = ? WHERE id = ?", (updated.model_dump_json(), str(run_id)))
            self._append(connection, run_id, "RUN_STATUS_CHANGED", {
                "status": status, "result": result,
            })
            return updated

    def recover_interrupted(self) -> None:
        """Single API process only: a fresh process cannot resume an old agent loop."""
        with self.connect() as connection:
            rows = connection.execute("SELECT run_json FROM runs").fetchall()
        for row in rows:
            run = Run.model_validate_json(row["run_json"])
            if run.status == "running":
                self.transition(run.id, "blocked", expected="running", result={"reason": "process_interrupted"})

    def save_plan(self, run_id: UUID, plan: WorkflowPlan, *, extend: bool = False) -> Event:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT run_json FROM runs WHERE id = ?", (str(run_id),)).fetchone()
            if row is None:
                raise KeyError(run_id)
            run = Run.model_validate_json(row["run_json"])
            if run.status != "running" or (run.plan and not extend):
                raise RequestConflict("Only a running, unplanned run can receive a workflow")
            if run.plan and (len(plan.subtasks) <= len(run.plan) or plan.subtasks[:len(run.plan)] != run.plan):
                raise RequestConflict("A workflow extension must preserve all existing subtasks")
            updated = run.model_copy(update={"plan": plan.subtasks})
            connection.execute("UPDATE runs SET run_json = ? WHERE id = ?", (updated.model_dump_json(), str(run_id)))
            return self._append(connection, run_id, "WORKFLOW_READY", plan.model_dump(mode="json", by_alias=True))
