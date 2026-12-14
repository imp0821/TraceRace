"""AppWorld adapter: parallel precise guidance, Kev and native replay."""

import asyncio
from copy import deepcopy
from hashlib import sha256
import json
import os
from pathlib import Path
from types import SimpleNamespace

from app.services.tool_catalog import DISCOVER, DISCOVERY_SCHEMA
from app.speculative import ExecutionError, ExecutionFailure, capture_execution_failure, execute_and_distill
from app.trace_distillation import evidence_steps
from app.trace_guidance import TraceGuidance, save
from app.benchmarks import spotify_scenario
from app.verified_steps import VerifiedSteps, VerificationBlocked
from app.storage import RunStore
from app.trace_utility import TraceUtilityFeedback, feedback_event


def excluded_tasks(task_id):
    if task_id == spotify_scenario.TASK_ID:
        return [task_id, f"appworld/{spotify_scenario.BASE_TASK}"]
    return [task_id]


def excerpt(value, key=''):
    if any(part in key.lower() for part in ('password', 'access_token', 'refresh_token', 'secret')):
        return '<historical credential omitted>'
    if isinstance(value, dict):
        return {k: excerpt(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [excerpt(v) for v in value[:3]] + ([{'omittedItems': len(value) - 3}] if len(value) > 3 else [])
    if isinstance(value, str) and len(value) > 400:
        return value[:400] + ' [excerpt truncated]'
    return value


def clip_trace(evidence, max_chars=6000):
    """Keep whole ordered call/result pairs; drop repeated conversation/schema dumps."""
    pairs = []
    for step in evidence_steps(evidence):
        calls = {e['tool_call_id']: e for e in step['events'] if e['event'] == 'tool_call'}
        for result in step['events']:
            if result['event'] != 'tool_result':
                continue
            call = calls[result['tool_call_id']]
            if call['tool_name'] == DISCOVER:
                continue
            result_excerpt = ('<obtain credentials from the current world>'
                if call['tool_name'].endswith(('__login', '__show_account_passwords'))
                else excerpt(result['result']))
            pair = {'stepId': step['step_id'], 'tool': call['tool_name'],
                    'arguments': excerpt(call['arguments']), 'result': result_excerpt}
            if len(json.dumps(pairs + [pair], ensure_ascii=False)) > max_chars:
                return pairs
            pairs.append(pair)
    return pairs


def compact_observations(messages):
    """Keep API results as JSON in the verifier evidence, without re-escaping the transport envelope."""
    discovery_ids = {c['id'] for m in messages for c in m.get('tool_calls', [])
                     if c['function']['name'] == DISCOVER}
    output = []
    for message in messages:
        if message.get('tool_call_id') in discovery_ids:
            output.append({**message, 'content': 'Tool schemas loaded; see the corresponding discovery call.'})
            continue
        if message.get('role') == 'tool' and isinstance(message.get('content'), str):
            try:
                value = json.loads(message['content'])
            except ValueError:
                value = None
            if isinstance(value, dict) and set(value) == {'isError', 'result'} and isinstance(value['isError'], bool):
                message = {**message, 'content': value}
        output.append(message)
    return output


class NativeSteps(VerifiedSteps):
    def __init__(self, settings, run, world, catalog, verifier, directory, record):
        super().__init__(settings, run, SimpleNamespace(service='appworld'), None, verifier, directory, record)
        self.world, self.catalog = world, catalog
        self.scenario_supervisor = None

    async def capture(self, checkpoint_id, state, previous=None, *, candidate=False):
        await asyncio.to_thread(self.world.save_state, checkpoint_id)
        native = Path(self.world.output_checkpoints_directory) / checkpoint_id
        hashes = {p.name: sha256(p.read_bytes()).hexdigest() for p in sorted(native.iterdir()) if p.is_file()}
        changes = []
        for path in sorted(native.glob('*.jsonl')):
            old = (Path(previous['nativeDirectory']) / path.name).read_text().splitlines() if previous else []
            new = path.read_text().splitlines()
            if new[:len(old)] != old:
                raise ValueError('Native checkpoint change log is not an extension of the committed state')
            if len(new) > len(old):
                changes.append({'app': path.stem, 'statements': [json.loads(line) for line in new[len(old):]]})
        manifest = {'id': checkpoint_id, 'kind': 'appworld-native', 'resumable': False,
                    'nativeDirectory': str(native), 'hashes': hashes,
                    'databaseHashes': {k: v for k, v in hashes.items() if k.endswith('.jsonl')},
                    'changes': changes, 'state': state}
        target = self.directory / 'snapshots' / checkpoint_id
        target.mkdir(parents=True)
        save(target / 'manifest.json', manifest)
        return manifest

    async def rollback(self, checkpoint, step, attempt, reason):
        detail = {'subtaskId': step.id, 'checkpointId': checkpoint['id'], 'attemptNumber': attempt, 'reason': reason}
        self.record('ROLLBACK_STARTED', detail)
        try:
            # AppWorld.load_state clears only the environment-process cache,
            # leaving remote API DBs cached; it also tears down the clock freezer.
            # This MCP runner has no Python notebook state. Restore the native
            # DB snapshot through the official remote DB APIs, after eviction.
            from appworld.apps.lib.apis.local_remote import clear_remote_dbs_cache, set_remote_dbs
            await asyncio.to_thread(clear_remote_dbs_cache, self.world.remote_apis_url, self.world.task_id)
            await asyncio.to_thread(set_remote_dbs, self.world.remote_apis_url,
                to_db_home_path=self.world.output_db_home_path_in_memory,
                from_db_home_path=checkpoint['nativeDirectory'])
            restored_id = f'restored-{step.id}-a{attempt}'
            restored = await self.capture(restored_id, checkpoint['state'])
            if restored['databaseHashes'] != checkpoint['databaseHashes']:
                raise ValueError('Restored AppWorld databases differ from the committed checkpoint')
            self.catalog.active = list(checkpoint['state']['activeTools'])
        except Exception as error:
            self.record('ROLLBACK_FAILED', {**detail, 'errorType': type(error).__name__})
            raise VerificationBlocked('checkpoint_restore_failed', subtaskId=step.id) from error
        self.record('ROLLBACK_COMPLETED', {**detail, 'nativeStateHashesMatch': True,
            'databaseFilesChecked': len(restored['databaseHashes']),
            'modelHashCounters': 'monotonic optimization counters retained; database records restored'})

    def evidence(self, run_prompt, step, before_messages, messages, candidate, previous):
        value = super().evidence(run_prompt, step, before_messages, messages, candidate, previous)
        prior = compact_observations(before_messages[2:])
        omitted = 0
        while prior and len(json.dumps(prior, ensure_ascii=False)) > 6000:
            prior.pop(0)
            omitted += 1
        value.update(priorCommittedObservations=prior, omittedEarlierMessages=omitted,
                     observations=compact_observations(messages[len(before_messages):]),
                     databaseChanges=candidate['changes'],
                     databaseEvidenceRule='databaseChanges are native AppWorld SQL changes captured from real databases '
                         'since the committed checkpoint, not model claims. No official answers or test outcomes are included.')
        if self.scenario_supervisor and step.id in {"S2", "S3", "S4"}:
            data = Path(os.environ["APPWORLD_ROOT"]) / "data"
            grade = spotify_scenario.evaluate(data, data / "tasks" / spotify_scenario.BASE_TASK / "dbs",
                                              Path(candidate["nativeDirectory"]), self.scenario_supervisor)
            indices = {"S2": (0, 1), "S3": (2,), "S4": (3,)}[step.id]
            value["scenarioReadbacks"] = [grade["checks"][index] for index in indices]
            if step.id == "S2":
                value["playlistReadback"] = grade["playlistReadback"]
        return value


class AppWorldReplay:
    def __init__(self, settings, task_id, run_id, prompt, world, verifier, directory, record, attempt_context, *, verification=True):
        self.settings, self.task_id, self.directory = settings, task_id, directory
        self.run = SimpleNamespace(id=run_id, prompt=prompt, skill=None)
        self.world, self.verifier, self.record = world, verifier, record
        self.attempt_context = attempt_context
        self.verification = verification
        self.previous = None
        store = RunStore(settings.database_path)
        store.initialize()
        self.utility = TraceUtilityFeedback(store, run_id)
        def record_with_utility(kind, payload):
            bound = {**attempt_context, **payload}
            record(kind, bound)
            for feedback in self.utility.observe(kind, bound):
                event, detail = feedback_event(feedback)
                record(event, {**attempt_context, **detail})
        self.record = record_with_utility
        self.guidance = TraceGuidance(settings, store)

    async def prepare(self, plan, catalog, messages, *, context=None, delivery_mode=None):
        self.plan, self.catalog = plan, catalog
        self.environment_context = deepcopy(context or {})
        self.delivery_mode = delivery_mode
        if self.verification:
            self.steps = NativeSteps(self.settings, self.run, self.world, catalog, self.verifier, self.directory, self.record)
            if self.task_id == spotify_scenario.TASK_ID:
                self.steps.scenario_supervisor = self.environment_context["supervisor"]
            self.steps.trace_feedback = self.utility
            self.steps.supervisor_email = (self.environment_context.get('supervisor') or {}).get('email')
            self.previous = await self.steps.capture('initial', self.continuation(messages, 0))

    def continuation(self, messages, completed):
        return {'messages': deepcopy(messages), 'activeTools': list(self.catalog.active), 'completedCount': completed}

    async def execute(self, step, index, messages, execute_student):
        active_before = list(self.catalog.active)
        async def attempt(current, number, prepared):
            path = self.directory / 'guidance' / step.id
            if number > 1:
                path = path / f'attempt-{number}'
            path.mkdir(parents=True, exist_ok=True)
            instruction = f'Execute {step.id}: {step.title}\n{step.instruction}'
            frozen = deepcopy(messages) + [{'role': 'user', 'content': instruction}]
            async def student(experience=''):
                flags = {'bootstrapExperienceApplied': False,
                         'contextualExperienceApplied': bool(experience),
                         'experienceSha256': sha256(experience.encode()).hexdigest()}
                self.record('SUBTASK_EXECUTION_STARTED', flags)
                messages.append({'role': 'user', 'content': instruction + ('\n\n' + experience if experience else '')})
                save(path / 'student-input.json', {'messages': deepcopy(messages), **flags})
                try:
                    result = await capture_execution_failure(execute_student)
                    self.record('SUBTASK_EXECUTION_INTERRUPTED' if isinstance(result, ExecutionFailure)
                                else 'SUBTASK_EXECUTION_COMPLETED',
                                {'outcome': 'failed' if isinstance(result, ExecutionFailure) else 'succeeded'})
                    return result
                finally:
                    messages[len(frozen) - 1]['content'] = instruction
            if number == 1:
                # Retrieval checks the full catalog, regardless of lazy loading.
                tools = self.catalog.tools if self.task_id == spotify_scenario.TASK_ID else [DISCOVERY_SCHEMA, *self.catalog.schemas.values()]
                return await execute_and_distill(student,
                    lambda: self.guidance.prepare(task_id=self.task_id, step=step, messages=frozen,
                        tools=tools, service='appworld', directory=path, record=self.record,
                        exclude_task_ids=excluded_tasks(self.task_id),
                        environment_context=self.environment_context, delivery_mode=self.delivery_mode))
            binding = {'sourceAttemptId': f'{self.run.id}/{step.id}/a1', 'sourceAttemptNumber': 1,
                       'experienceSha256': sha256(prepared.encode()).hexdigest()}
            save(path / 'binding.json', binding)
            self.record('TRACE_GUIDANCE_REUSED', {**binding, 'experienceAvailable': bool(prepared)})
            self.catalog.active = list(active_before)
            return await student(prepared), prepared
        try:
            if self.verification:
                message, self.previous = await self.steps.execute(step, index + 1, messages,
                    lambda completed: self.continuation(messages, completed), self.previous, attempt, self.attempt_context)
            else:
                self.attempt_context.update(subtaskId=step.id, attemptId=f'{self.run.id}/{step.id}/a1', attemptNumber=1)
                baseline_size = len(messages)
                message, _ = await attempt(None, 1, None)
                if isinstance(message, ExecutionFailure):
                    raise ExecutionError(message.reason)
                await self.utility.capture(step, self.attempt_context['attemptId'], 'appworld', messages[:baseline_size],
                                           messages[baseline_size:], None, None, accepted=True)
            return message
        finally:
            self.attempt_context.clear()
