"""Resolve user-selected sources from a completed run, never arbitrary trace IDs."""

import json
from collections import defaultdict

from app.trace_retrieval import connect, read_evidence


class SkillError(ValueError):
    pass


# Model inputs repeat the entire conversation and may contain unselected historical
# guidance. Keep actual outputs/actions and verification/repair events instead.
EXECUTION_EVENTS = {
    'MODEL_RESPONDED', 'MODEL_RETURNED', 'TOOL_CALLED', 'TOOL_RETURNED',
    'SUBTASK_STARTED', 'SUBTASK_EXECUTION_STARTED', 'SUBTASK_EXECUTION_COMPLETED',
    'SUBTASK_COMPLETED', 'SUBTASK_COMMITTED', 'VERIFICATION_COMPLETED', 'SNAPSHOT_RESTORED',
    'CHECKPOINT_RESTORED', 'REPLAY_STARTED', 'ROLLBACK_COMPLETED',
}


def run_events(store, run_id):
    events, after = [], 0
    while True:
        page = store.events(run_id, after, 1000)
        events.extend(page)
        if len(page) < 1000:
            return events
        after = page[-1].sequence


def step_id(event):
    return event.payload.get('subtaskId') or event.payload.get('stepId')


def execution_event(event):
    payload = event.payload
    if event.type in {'MODEL_RESPONDED', 'MODEL_RETURNED'}:
        choices = payload.get('response', {}).get('choices', [])
        payload = {k: v for k, v in payload.items() if k != 'response'}
        payload['messages'] = [{k: v for k, v in choice.get('message', {}).items()
                                if k in {'content', 'tool_calls'}} for choice in choices]
    return {'id': f'event-{event.sequence}', 'type': event.type, 'payload': payload}


class SkillSources:
    def __init__(self, settings, store):
        self.settings, self.store = settings, store

    def catalog(self, run):
        if run.status != 'completed':
            raise SkillError('Finish the run before distilling a skill.')
        events = [e for e in run_events(self.store, run.id) if e.type in EXECUTION_EVENTS]
        groups = defaultdict(list)
        for event in events:
            groups[step_id(event) or 'run'].append(event)
        plans = {step.id: step for step in run.plan}
        sources = []
        for sid, rows in groups.items():
            # Planning responses alone are not an execution trace.
            if not any(e.type in {'TOOL_CALLED', 'TOOL_RETURNED', 'SUBTASK_COMPLETED'}
                       or (e.type in {'MODEL_RESPONDED', 'MODEL_RETURNED'} and e.payload.get('phase') != 'planning')
                       for e in rows):
                continue
            plan = plans.get(sid)
            sources.append({'id': f'run:{sid}', 'origin': 'run', 'traceId': str(run.id),
                            'title': f'{sid}: {plan.title}' if plan else 'Run trajectory',
                            'description': plan.instruction if plan else run.prompt,
                            'subtaskIds': [sid] if plan else [], 'eventCount': len(rows),
                            'usedForGuidance': False, 'taskVerified': None})

        # The candidate pool is saved separately from the final selected fragments.
        historical = {}
        for step in run.plan:
            directory = self.settings.runs_path / str(run.id) / 'guidance' / step.id
            for filename in ('candidates.json', 'retrieval.json'):
                path = directory / filename
                if not path.is_file():
                    continue
                data = json.loads(path.read_text())
                chosen = {c['trace_id'] for c in data.get('selected', [])} if filename == 'retrieval.json' else set()
                for card in [*data.get('candidates', []), *data.get('selected', [])]:
                    trace_id = card['trace_id']
                    item = historical.setdefault(trace_id, {
                        'id': f'trace:{trace_id}', 'origin': 'retrieved', 'traceId': trace_id,
                        'title': card['task_id'], 'description': card.get('title', ''),
                        'subtaskIds': [], 'fragmentIds': [], 'usedForGuidance': False,
                        'taskVerified': card.get('task_verified'),
                    })
                    if step.id not in item['subtaskIds']:
                        item['subtaskIds'].append(step.id)
                    if card['fragment_id'] not in item['fragmentIds']:
                        item['fragmentIds'].append(card['fragment_id'])
                    item['usedForGuidance'] |= trace_id in chosen
        return [*sources, *historical.values()]

    def materialize(self, run, source):
        if source['origin'] == 'run':
            sid = source['id'].removeprefix('run:')
            recorded = run_events(self.store, run.id)
            events = [execution_event(e) for e in recorded
                      if e.type in EXECUTION_EVENTS and (step_id(e) or 'run') == sid]
            context = {'task': run.prompt, 'runStatus': run.status,
                       'completionMeaning': 'Execution finished; this alone does not establish correctness.',
                       'userMessages': [e.payload['content'] for e in recorded
                                        if e.type == 'USER_MESSAGE' and isinstance(e.payload.get('content'), str)],
                       'subtasks': [s.model_dump(mode='json', by_alias=True) for s in run.plan if s.id == sid]}
        else:
            database = self.settings.trace_database_path
            if not database or not database.is_file():
                raise SkillError('The historical trace database is unavailable. Select run traces or restore the database.')
            with connect(database) as db:
                cards = [json.loads(row['card']) for row in db.execute(
                    "SELECT card FROM fragments WHERE json_extract(card, '$.trace_id') = ?", (source['traceId'],))]
            if not cards:
                raise SkillError('A selected historical trace is no longer available in the trace database.')
            # Read every indexed step of the selected trace, including fragments
            # outside the retrieved top-k. Do not inject a different trace.
            native = read_evidence(database, cards, include_dependencies=True, max_bytes=8 * 1024 * 1024, timeout=60)
            events = []
            for context_row in native['contexts']:
                root = next(o['id'] for o in context_row['objects'] if o['id'][0] == 1)
                for obj in context_row['objects']:
                    if obj['id'][0] != 2:
                        continue
                    row = obj['attributes']
                    kind = row.get('event')
                    if kind not in {'model_response', 'tool_call', 'tool_result'}:
                        continue
                    if kind == 'model_response':
                        message = row['response']['choices'][0]['message']
                        payload = {k: v for k, v in message.items() if k in {'content', 'tool_calls'}}
                    else:
                        payload = {k: row[k] for k in ('tool_call_id', 'tool_name', 'arguments', 'result') if k in row}
                    events.append({'id': f'step-{root[2]}/op-{obj["id"][2]}-{obj["id"][3]}',
                                   'type': kind, 'payload': payload})
            context = {'taskId': cards[0]['task_id'], 'taskVerified': all(c['task_verified'] for c in cards),
                       'subtasks': [{k: c.get(k) for k in ('title', 'instruction', 'success_criteria',
                                    'subtask_verified_independently')} for c in cards]}
        if not events:
            raise SkillError('A selected trace has no execution evidence.')
        return {'source': source, 'context': context, 'events': events}

    def selection(self, run, source_ids):
        sources = {s['id']: s for s in self.catalog(run)}
        if not source_ids or len(set(source_ids)) != len(source_ids):
            raise SkillError('Select at least one trace, without duplicates.')
        if any(source_id not in sources for source_id in source_ids):
            raise SkillError('A selected trace does not belong to this run or its retrieved candidates.')
        return [sources[source_id] for source_id in source_ids]
