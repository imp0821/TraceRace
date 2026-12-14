"""Commit only after Kev ACCEPT; replay execution failures and rejections with the same lesson."""

import asyncio
from copy import deepcopy
import json

from app.checkpoints import public_snapshot
from app.schemas import VerificationResult
from app.skill_execution import skill_message
from app.services.verifier import VerifierError
from app.speculative import ExecutionFailure
from app.tasks.catalog import ENVIRONMENT_ID, get_task
from app.tasks.mcpmark import TASK_ID
from app.trace_guidance import save


class VerificationBlocked(RuntimeError):
    def __init__(self, reason, **detail):
        self.result = {"reason": reason, **detail}
        super().__init__(reason)


def verification_preflight(settings, run):
    if not run.config.kev_verification:
        return
    if not run.config.trace_guidance and not run.skill:
        raise ValueError("Kev replay requires traceGuidance=true to prepare experience alongside the initial execution.")
    if run.task_id.startswith("appworld/"):
        return  # AppWorld uses NativeSteps and its isolated worker.
    if not run.task_id.startswith("mcpmark/"):
        raise ValueError("Kev checkpoint replay currently supports MCPMark filesystem and PostgreSQL tasks, and Notion reversible writes.")
    service = "filesystem" if run.task_id in {ENVIRONMENT_ID, TASK_ID} else get_task(settings, run.task_id).service
    if service not in {"filesystem", "postgres", "notion"}:
        raise ValueError("This environment does not support Kev checkpoint rollback; use filesystem, PostgreSQL or Notion.")


class VerifiedSteps:
    def __init__(self, settings, run, environment, snapshots, verifier, directory, record):
        self.settings, self.run, self.environment = settings, run, environment
        self.snapshots, self.verifier, self.directory, self.record = snapshots, verifier, directory, record
        self.skill_observations = None
        self.trace_feedback = None
        self.supervisor_email = None

    async def capture(self, checkpoint_id, state, previous=None, *, candidate=False):
        if self.environment.service == "filesystem":
            return await asyncio.to_thread(self.snapshots.capture, self.environment.workspace,
                checkpoint_id, state, previous, resumable=False if candidate else checkpoint_id != "initial")
        if self.environment.service == "notion":
            return await self.environment.notion_snapshots.capture(checkpoint_id, state, previous)
        return await asyncio.to_thread(self.environment.database_snapshots.capture, checkpoint_id, state)

    async def rollback(self, checkpoint, step, attempt, reason):
        detail = {"subtaskId": step.id, "checkpointId": checkpoint["id"], "attemptNumber": attempt, "reason": reason}
        self.record("ROLLBACK_STARTED", detail)
        try:
            if self.environment.service == "filesystem":
                await asyncio.to_thread(self.snapshots.rollback, checkpoint["id"], self.environment.workspace)
            elif self.environment.service == "notion":
                await self.environment.notion_snapshots.rollback(checkpoint["id"])
            else:
                await self.environment.rollback_database(checkpoint["id"])
        except Exception as error:
            self.record("ROLLBACK_FAILED", {**detail, "errorType": type(error).__name__})
            raise VerificationBlocked("checkpoint_restore_failed", subtaskId=step.id,
                                      checkpointId=checkpoint["id"]) from error
        self.record("ROLLBACK_COMPLETED", detail)

    def evidence(self, run_prompt, step, before_messages, messages, candidate, previous):
        evidence = {
            "taskContext": run_prompt,
            "scope": "Judge only the current subtask, not work assigned to later subtasks. "
                     "Assistant completion claims are not proof of tool effects. Only observed tool results "
                     "and independent state readbacks establish external state. If a write result is ambiguous "
                     "and no readback proves the required effect, select REJECT. Earlier observations "
                     "from committed subtasks may be reused when the relevant state has not changed; "
                     "they are historical observations, not a guarantee of current state after new mutations.",
            "subtask": step.model_dump(mode="json", by_alias=True),
            "restoredCheckpoint": previous["id"],
            "priorCommittedObservations": [message for message in before_messages[2:]
                                           if not self.run.skill or message != skill_message(self.run.skill)],
            "observations": messages[len(before_messages):],
        }
        if self.environment.service == "filesystem":
            evidence["filesystemEvidenceRule"] = (
                "filesystemChanges contains independent filesystem readbacks captured after this attempt. "
                "Each text field is the exact complete UTF-8 file content, not a preview. A direct mismatch "
                "between the required and observed file contents is a violation, not missing evidence. "
                "These readbacks take precedence over assistant claims."
            )
            readbacks = []
            for change in candidate["changes"]:
                item = {"path": change["path"], "operation": change["operation"], "after": change["after"]}
                entry = change["after"]
                if entry and entry["type"] == "file":
                    if entry["bytes"] > self.settings.kev_max_evidence_chars:
                        raise VerificationBlocked("verification_evidence_too_large")
                    try:
                        item["text"] = self.snapshots.content(entry["sha256"]).read_bytes().decode("utf-8")
                    except UnicodeError:
                        item["contentUnavailable"] = "binary file; hash and size only"
                readbacks.append(item)
            evidence["filesystemChanges"] = readbacks
        if self.environment.service == "notion":
            evidence["notionEvidenceRule"] = (
                "notionChanges contains independent Notion API readbacks of the affected objects. "
                "Use the actual after values, including block contents, page properties and database schemas, "
                "to judge the subtask. A mismatch with the requirement is a violation. "
                "Readbacks cover this attempt's mutations, not the whole workspace."
            )
            evidence["notionChanges"] = self.environment.notion_snapshots.evidence(candidate["id"])
        return evidence

    async def execute(self, step, index, messages, continuation, previous, execute_attempt, attempt_context):
        baseline = deepcopy(messages)
        prepared_experience = None
        source_attempt_id = f"{self.run.id}/{step.id}/a1"
        failure_kind = failure_reason = None
        for number in range(1, self.settings.kev_max_replays + 2):
            attempt_id = f"{self.run.id}/{step.id}/a{number}"
            attempt_context.clear()
            attempt_context.update(subtaskId=step.id, attemptId=attempt_id, attemptNumber=number,
                                   checkpointId=previous["id"])
            folder = self.directory / "verification" / step.id / f"attempt-{number}"
            folder.mkdir(parents=True)
            dirty = True
            try:
                if number > 1:
                    self.record("REPLAY_STARTED", {"subtaskId": step.id, "previousAttemptId": f"{self.run.id}/{step.id}/a{number - 1}",
                        "guidanceSourceAttemptId": source_attempt_id, "reusePreparedGuidance": bool(prepared_experience),
                        "triggerFailureKind": failure_kind, "triggerReason": failure_reason})
                message, experience = await execute_attempt(step, number, prepared_experience)
                if number == 1:
                    prepared_experience = experience
                if isinstance(message, ExecutionFailure):
                    failure_kind, failure_reason = "execution", message.reason
                    result_data = {"failureKind": failure_kind, "reason": failure_reason,
                        "errorType": message.error_type, "outcome": "failed", "guidanceAvailable": bool(experience),
                        "maxReplays": self.settings.kev_max_replays}
                    save(folder / "execution-error.json", result_data)
                    if self.trace_feedback:
                        candidate = None
                        if (failure_reason != 'execution_unavailable' and
                                self.trace_feedback.needs_failed_checkpoint(step, self.environment.service)):
                            candidate = await self.capture(f"{step.id}-a{number}", continuation(index - 1),
                                                           previous, candidate=True)
                        await self.trace_feedback.capture(step, attempt_id, self.environment.service,
                            baseline, messages[len(baseline):], previous, candidate, self.supervisor_email,
                            execution_failed=True, snapshots=self.snapshots)
                    self.record("SUBTASK_EXECUTION_FAILED", {"subtaskId": step.id, **result_data})
                    if self.skill_observations:
                        await self.skill_observations.capture('SKILL_CHECK_REJECTED')
                else:
                    candidate = await self.capture(f"{step.id}-a{number}", continuation(index - 1), previous, candidate=True)
                    requirements = {"current_subtask": step.instruction}
                    self.record("VERIFICATION_STARTED", {"subtaskId": step.id, "provider": self.settings.verifier_provider, "model": self.settings.kev_model,
                        "guidanceAvailable": bool(experience),
                        "requirements": requirements, "acceptThreshold": self.settings.kev_accept_threshold,
                        "maxReplays": self.settings.kev_max_replays})
                    request = {"requirements": requirements, "evidence": {}, "guidance": [experience] if experience else []}
                    try:
                        evidence = self.evidence(self.run.prompt, step, baseline, messages, candidate, previous)
                        request = {"requirements": requirements, "evidence": evidence, "guidance": [experience] if experience else []}
                        save(folder / "request.json", request)
                        encoded = json.dumps(request, ensure_ascii=False, separators=(',', ':'))
                        if any(not check["passed"] for check in evidence.get("scenarioReadbacks", [])):
                            result = VerificationResult(decision="REJECT", reason="scenario_state_mismatch")
                        elif len(encoded) > self.settings.kev_max_evidence_chars or "[Tool output truncated;" in encoded:
                            result = VerificationResult(decision="REJECT", reason="verification_evidence_too_large")
                        else:
                            result = await self.verifier.verify(requirements, evidence, guidance=(experience,) if experience else ())
                    except VerificationBlocked as error:
                        result = VerificationResult(decision="REJECT", reason=error.result["reason"])
                    except VerifierError as error:
                        failure = {"reason": error.reason, "latencyMs": error.latency_ms,
                                   "model": self.settings.kev_model, "infrastructureError": True}
                        save(folder / "error.json", failure)
                        self.record("VERIFICATION_FAILED", {"subtaskId": step.id, **failure})
                        raise VerificationBlocked(error.reason, subtaskId=step.id,
                            infrastructureError=True, checkpointRestored=previous["id"]) from error
                    result_data = {**result.model_dump(mode="json", by_alias=True), "requirements": requirements,
                        "acceptThreshold": self.settings.kev_accept_threshold,
                        "maxReplays": self.settings.kev_max_replays, "candidateCheckpointId": candidate["id"]}
                    save(folder / "result.json", result_data)
                    if self.trace_feedback:
                        await self.trace_feedback.capture(step, attempt_id, self.environment.service,
                            baseline, messages[len(baseline):], previous, candidate, self.supervisor_email,
                            accepted=result.decision == 'ACCEPT', snapshots=self.snapshots)
                    self.record("VERIFICATION_COMPLETED", {"subtaskId": step.id, **result_data})
                    if result.decision == "ACCEPT":
                        committed = await self.capture(step.id, continuation(index), previous)
                        dirty = False
                        self.record("SUBTASK_COMMITTED", {"subtaskId": step.id, "snapshot": public_snapshot(committed)})
                        if number > 1 and self.skill_observations:
                            await self.skill_observations.capture('SKILL_CHECK_REPAIRED')
                        return message, committed
                    failure_kind, failure_reason = "verification", result.reason
                    if self.skill_observations:
                        await self.skill_observations.capture('SKILL_CHECK_REJECTED')
                dirty = False
                await self.rollback(previous, step, number, failure_reason)
                messages[:] = deepcopy(baseline)
                if number > self.settings.kev_max_replays:
                    self.record("REPLAY_EXHAUSTED", {"subtaskId": step.id, "attempts": number,
                        "failureKind": failure_kind, "reason": failure_reason})
                    raise VerificationBlocked(f"{failure_kind}_replay_exhausted", subtaskId=step.id,
                        failureKind=failure_kind, checkpointRestored=previous["id"], **{failure_kind: result_data})
            except BaseException:
                if dirty:
                    await self.rollback(previous, step, number, "attempt_interrupted")
                    messages[:] = deepcopy(baseline)
                raise
        raise AssertionError("Unreachable replay state")
