"""Settle online evidence at the subtask boundary, after checking which lesson the student received."""

import asyncio
from hashlib import sha256
import sqlite3

from app.trace_coverage import compare_attempts
from app.trace_effects import WRITE, delivered_answer, measure, thread_target
from app.trace_readback import thread_readback
from app.result_check_io import documents
from app.result_check_schema import RecordCheck, Unobservable
from app.result_records import ABSENT, measure_check


def feedback_event(feedback):
    if feedback.get('evidenceKind') == 'subtask-coverage':
        return 'TRACE_UTILITY_EVALUATED', {'subtaskId': feedback['subtaskId'], 'evaluation': feedback}
    return 'UTILITY_FEEDBACK_RECORDED', {'feedback': feedback}


def comparable_checks(first, current, planned_digest):
    if not first.get('check') or first.get('checkDigest') != current['checkDigest'] or current['checkDigest'] != planned_digest:
        return False
    for result in (first['check'], current['check']):
        if result['deliveryStatus'] == 'unreadable' or result['conflictingObservations']:
            return False
    check = current['check']
    return check['operation'] == 'collect' or check['sourceComplete']


class TraceUtilityFeedback:
    def __init__(self, store, run_id):
        self.store, self.run_id = store, run_id
        self.lessons, self.reused, self.applied = {}, {}, {}
        self.scopes, self.bindings, self.measurements = {}, {}, {}
        self.unavailable, self.carried, self.settled = set(), {}, set()
        self.unassisted = set()
        self.checks = {}

    def needs_failed_checkpoint(self, step, service):
        source = f'{self.run_id}/{step.id}/a1'
        if source not in self.scopes:
            return False
        if isinstance(step.result_check, RecordCheck):
            return step.result_check.delivery.kind in {'file', 'submission'}
        if isinstance(step.result_check, Unobservable):
            return False
        target = thread_target(step, service)
        return bool(target and target.get('output_file') or
                    any(r['effect'] == WRITE for r in self.bindings.get(source, [])))

    async def capture(self, step, attempt, service, before, messages, previous, candidate, email=None, *,
                      accepted=False, execution_failed=False, snapshots=None):
        source = f'{self.run_id}/{step.id}/a1'
        if source not in self.scopes:
            return
        if isinstance(step.result_check, Unobservable):
            return
        if isinstance(step.result_check, RecordCheck):
            answer = ABSENT if execution_failed else delivered_answer(messages)
            inputs, output = await asyncio.to_thread(documents, step.result_check, previous, candidate,
                                                    snapshots, email, answer)
            checkpoint = previous or {}
            result = await asyncio.to_thread(measure_check, step.result_check, before, messages, inputs, output,
                                             root=checkpoint.get('workspace'))
            self.measurements[attempt] = {**result, 'checkpoint': checkpoint.get('id'), 'file': None,
                                          'missingThreadIds': None}
            return
        target = thread_target(step, service)
        if attempt == source and accepted and not (self.carried and target and target.get('output_file')):
            return
        mailbox = None
        if target and email and previous.get('nativeDirectory'):
            try:
                mailbox = await asyncio.to_thread(thread_readback, previous, candidate, target, email)
            except (OSError, sqlite3.Error, ValueError, ImportError):
                pass  # Unsupported/incomplete native readback is explicit in the receipt.
        result = measure(step, service, before, messages, candidate, mailbox, execution_failed=execution_failed)
        result['checkpoint'] = previous['id']
        result['file'] = target.get('output_file') if target else None
        if execution_failed and self.needs_failed_checkpoint(step, service) and candidate is None:
            self.unavailable.add(attempt)
        self.measurements[attempt] = result

    def settle(self, kind, payload, source):
        service, scope = self.scopes[source]
        step = payload['subtaskId']
        attempt = payload.get('attemptId') or source
        first, current = self.measurements.get(source), self.measurements.get(attempt)
        committed = kind in {'SUBTASK_COMMITTED', 'SUBTASK_COMPLETED'}
        applied = self.applied.get(attempt)
        result = {'members': [], 'relations': [], 'witnesses': [], 'status': 'not_used'}
        if attempt != source and attempt not in self.unassisted:
            if not applied or applied[0] != source:
                result['status'] = 'unconfirmed_injection'
            elif (not first or not current or first['checkpoint'] != current['checkpoint'] or
                  source in self.unavailable or attempt in self.unavailable or not self.bindings.get(source)):
                result['status'] = 'insufficient_evidence'
            elif 'check' in current and not comparable_checks(first, current, self.checks.get(step)):
                result['status'] = 'insufficient_evidence'
            else:
                result = compare_attempts(first, current, self.bindings.get(source, []), committed)
                if scope.startswith('gmail_thread_ids:') and (
                    first['missingThreadIds'] is None or current['missingThreadIds'] is None
                ):
                    # An unavailable mailbox or unreadable delivery cannot support new relationships.
                    result = dict(result, status='insufficient_evidence', members=[], relations=[],
                                  witnesses=[dict(r, status='unverified_delivery') for r in result['witnesses']])
        confirmed = []
        if committed and current and current['file'] and current['missingThreadIds'] is not None:
            valid = set(current['threadIds']) - set(current['unexpectedThreadIds'])
            confirmed = [{'subtaskId': prior, 'threadIds': sorted(ids & valid)} for prior, ids in self.carried.items()
                         if prior != step and ids & valid]
        receipt = {**result, 'evidenceKind': 'subtask-coverage', 'service': service, 'scope': scope,
                   'runId': str(self.run_id), 'subtaskId': step, 'sourceAttemptId': source,
                   'attemptId': attempt, 'outcome': 'completed' if committed else 'exhausted',
                   'experienceSha256': applied[1] if applied else None, 'confirmedDeliveries': confirmed}
        if step in self.checks:
            receipt['checkDigest'] = self.checks[step]
        if current and 'check' in current:
            receipt['resultCheck'] = current['check']
            if applied and first and 'check' in first:
                receipt['baselineCheck'] = first['check']
        if current and current['threadIds'] is not None:
            receipt['delivery'] = {k: current[k] for k in ('threadIds', 'unexpectedThreadIds', 'missingThreadIds',
                                                            'duplicateThreadCount', 'file')}
        if current and first:
            receipt['checkpointId'] = current['checkpoint']
            if applied:
                receipt['baseline'] = {'deliveredUnits': sorted({row['unit'] for row in first['evidence']}),
                                       'threadIds': first['threadIds']}
        stored = self.store.settle_coverage(receipt)
        self.settled.add(step)
        if stored and committed and current and not current['file']:
            ids = {r['unit'].removeprefix('thread:') for r in result['witnesses']
                   if r['status'] == 'delivered' and r['unit'].startswith('thread:')}
            if ids:
                self.carried[step] = ids
        prefix = f'{self.run_id}/{step}/'
        for cache in (self.measurements, self.bindings, self.lessons, self.applied, self.reused, self.scopes):
            for key in [key for key in cache if key.startswith(prefix)]:
                del cache[key]
        return stored

    def observe(self, kind, payload):
        attempt = payload.get('attemptId')
        if kind == 'SUBTASK_RESULT_CHECK_PLANNED':
            self.checks[payload['subtaskId']] = payload['checkDigest']
            return []
        if kind in {'SUBTASK_COMMITTED', 'REPLAY_EXHAUSTED', 'SUBTASK_COMPLETED'}:
            if payload['subtaskId'] in self.settled:
                return []
            source = f"{self.run_id}/{payload['subtaskId']}/a1"
            if source in self.scopes:
                if kind == 'REPLAY_EXHAUSTED' and (payload.get('infrastructureError') or
                        payload.get('reason') in {'execution_unavailable', 'verification_evidence_too_large'}):
                    self.unavailable.add(attempt)
                return self.settle(kind, payload, source)
        if not attempt:
            return []
        if kind == 'TRACE_RETRIEVAL_STARTED' and 'coverageScope' in payload:
            self.scopes[attempt] = (payload['service'], payload['coverageScope'])
        elif kind == 'TRACE_DISTILLATION_COMPLETED':
            text = payload.get('renderedExperience', '')
            sources = {ref['trace_id'] for ref in payload['experience'].get('evidence', [])}
            if text and sources:
                self.lessons[attempt] = (sha256(text.encode()).hexdigest(), sources)
                if 'actionBindings' in payload:
                    self.bindings[attempt] = payload['actionBindings']
                elif payload.get('subtaskId') not in self.checks:
                    self.scopes.pop(attempt, None)  # Old runs only recorded whole-lesson citations.
        elif kind in {'SUBTASK_EXECUTION_FAILED', 'VERIFICATION_COMPLETED'} and payload.get('reason') in {
            'execution_unavailable', 'verification_evidence_too_large'
        }:
            self.unavailable.add(attempt)
        elif kind == 'TRACE_GUIDANCE_REUSED':
            self.reused[attempt] = (payload['sourceAttemptId'], payload['experienceSha256'])
        elif kind == 'SUBTASK_EXECUTION_STARTED' and payload.get('attemptNumber', 1) > 1:
            binding = self.reused.get(attempt)
            if not payload.get('contextualExperienceApplied', payload.get('experienceApplied', False)):
                self.unassisted.add(attempt)
            elif binding:
                source, digest = binding
                lesson = self.lessons.get(source)
                if lesson and lesson[0] == digest and payload.get('experienceSha256', digest) == digest:
                    self.applied[attempt] = (source, digest, lesson[1])
        elif kind in {'SUBTASK_COMMITTED', 'REPLAY_EXHAUSTED'} and attempt in self.applied:
            # These outcomes describe unavailable infrastructure/evidence, not lesson quality.
            if kind == 'REPLAY_EXHAUSTED' and (
                payload.get('infrastructureError') or
                payload.get('reason') in {'execution_unavailable', 'verification_evidence_too_large'}
            ):
                return []
            source, digest, sources = self.applied[attempt]
            return self.store.settle_trace_utility(
                run_id=self.run_id, subtask_id=payload['subtaskId'], source_attempt_id=source,
                attempt_id=attempt, experience_sha256=digest, trace_ids=sources,
                outcome='success' if kind == 'SUBTASK_COMMITTED' else 'failure',
                failure_kind=payload.get('failureKind'), reason=payload.get('reason'))
        return []
