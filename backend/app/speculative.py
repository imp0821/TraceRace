"""Join execution and contextual distillation; drain both before rollback."""

import asyncio
from dataclasses import dataclass


class ExecutionError(RuntimeError):
    """Student execution failure with a safe, application-defined reason."""


@dataclass(frozen=True)
class ExecutionFailure:
    reason: str
    error_type: str


async def capture_execution_failure(execute):
    """Return failed execution as an attempt outcome so its lesson can finish.

    Cancellation still propagates through the join and drains both branches.
    Provider exception messages may contain credentials, so only application
    reasons are exposed to the retry coordinator.
    """
    try:
        return await execute()
    except Exception as error:
        return ExecutionFailure(str(error) if isinstance(error, ExecutionError) else 'execution_unavailable',
                                type(error).__name__)


async def execute_and_distill(execute, distill):
    execution = asyncio.create_task(execute(), name="subtask-execution")
    guidance = asyncio.create_task(distill(), name="subtask-distillation")
    tasks = (execution, guidance)
    try:
        # FIRST_COMPLETED also handles a branch cancelling itself: FIRST_EXCEPTION
        # alone does not wake for a cancelled task while its sibling is running.
        pending = set(tasks)
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()  # Propagate failure immediately, then drain the sibling.
        return execution.result(), guidance.result()
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def finish_tool_call(session, name, arguments):
    """A cancelled student must not leave a tool writing after checkpoint restore.

Let an already dispatched tool call settle within the MCP session's existing
timeout, then propagate cancellation. The coordinator waits for this cleanup.
"""
    call = asyncio.create_task(session.call_tool(name, arguments))
    try:
        return await asyncio.shield(call)
    except asyncio.CancelledError:
        await asyncio.gather(call, return_exceptions=True)
        raise
