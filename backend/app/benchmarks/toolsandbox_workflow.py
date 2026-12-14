"""Student-planned stages around the native ToolSandbox agent conversation.

Scheduler instructions and completion acknowledgements stay outside the native
conversation. Only real agent replies and native tool calls reach the simulator.
"""

import json

from app.benchmarks.toolsandbox_config import write_json
from app.planner import PlanValidationError, environment_planning_messages, parse_plan, repair_planning_messages
from app.schemas import WorkflowPlan

COMPLETE = "tracerace_complete_subtask"
LIMIT_REASONS = {
    "repeated_tool_error": "the same tool call failed three times",
    "subtask_turn_limit": "the subtask model-turn limit was reached",
    "message_limit": "the conversation message limit was reached",
    "tool_call_budget_exhausted": "the environment tool-call limit was reached",
    "user_simulator_stalled": "the user simulator repeated the same exchange three times without a change in environment state",
}
COMPLETE_TOOL = {
    "type": "function", "function": {
        "name": COMPLETE,
        "description": "Finish the CURRENT subtask after its requested work succeeded. This only advances the workflow; it does not perform any environment action. Call alone, with a concise factual result for the next step.",
        "parameters": {"type": "object", "properties": {
            "summary": {"type": "string", "description": "Actual result, including identifiers or values needed by later steps."},
        }, "required": ["summary"], "additionalProperties": False},
    },
}


class WorkflowError(RuntimeError):
    pass


class SubtaskWorkflow:
    def __init__(self, infer, emit, artifact_dir, checkpoint, max_turns=20, save_resume=None):
        self.infer, self.emit = infer, emit
        self.artifact_dir, self.checkpoint = artifact_dir, checkpoint
        self.max_turns = max_turns
        self.save_resume = save_resume
        self.steps = []
        self.completed = []
        self.results = []
        self.terminal_reason = None
        self.active = None
        self.turns = 0
        self.last_user_count = 0
        self.pending_error = False
        self.failed_calls = {}

    @property
    def current_id(self):
        return self.active.id if self.active else None

    @property
    def finished(self):
        return bool(self.steps) and len(self.completed) == len(self.steps)

    def _finish(self, summary, *, source, outcome, reason):
        path = f"subtasks/{self.active.id}.after.json"
        self.checkpoint(path)
        item = {"subtaskId": self.active.id, "summary": summary, "checkpoint": path,
                "source": source, "outcome": outcome, "forced": source == "system", "reason": reason}
        self.results.append(item)
        if outcome == "succeeded":
            self.completed.append(item)
            if self.save_resume:
                item["snapshot"] = self.save_resume(self.active.id, {
                    "plan": WorkflowPlan(subtasks=self.steps).model_dump(mode="json", by_alias=True),
                    "completed": self.completed, "results": self.results,
                })
        write_json(self.artifact_dir / "subtasks.json", self.results)
        self.emit("SUBTASK_COMPLETED", item)
        self.active = None
        return item

    def restore(self, state):
        self.steps = WorkflowPlan.model_validate(state["plan"]).subtasks
        self.completed = state["completed"]
        self.results = state["results"]
        self.last_user_count = state["userCount"]
        self.emit("WORKFLOW_READY", state["plan"])
        write_json(self.artifact_dir / "plan.json", state["plan"])
        write_json(self.artifact_dir / "subtasks.json", self.results)

    def finish_exhausted(self, reason):
        """Close an active segment at a limit without claiming its goal succeeded.

        This is a scheduler event, never a fabricated model tool call. Repeated
        cleanup is safe; unsuccessful results cannot unlock dependent stages.
        """
        if reason not in LIMIT_REASONS or self.active is None:
            return None
        self.terminal_reason = reason
        return self._finish(
            f"System ended this subtask because {LIMIT_REASONS[reason]}. Completion was not confirmed.",
            source="system", outcome="failed", reason=reason,
        )

    def plan(self, messages, tools):
        # These messages have already passed the official agent-visibility filter.
        user_messages = [m for m in messages if m["role"] == "user"]
        prompt = user_messages[-1]["content"]
        context = {"benchmark": "ToolSandbox", "completedSubtasks": self.completed}
        planning = environment_planning_messages(prompt, context, json.dumps(tools))
        planning[0]["content"] += (
            "\nTraceRace workflow planner: split meaningful dependent goals into separate steps, "
            "such as discovering an identifier and then acting on it, or satisfying a device prerequisite "
            "and then changing its setting. A simple operation needs only one step. "
            "Do not add a separate final-report step. Clarify missing information during execution. "
            "Each subtask MUST also contain a tools array of exact available native tool names needed ONLY "
            "for that stage, for example {\"id\":\"S1\",\"title\":\"Find contact\",\"instruction\":\"Search for the specified contact\","
            "\"dependsOn\":[],\"tools\":[\"search_contacts\"]}. Use [] for a text-only stage. "
            "A discovery stage must only select discovery tools; mutation tools belong in the later action stage. "
            "Include prerequisite/recovery tools when they are needed to accomplish that stage. "
            "The agent-visible conversation below supplies prior results and user corrections. "
            "Do not repeat completed work.\nAgent-visible conversation:\n" + json.dumps(messages)
        )
        if self.steps:
            planning[0]["content"] += (
                "\nThis is a follow-up after a completed workflow. Plan ONLY new work explicitly requested "
                "in the latest user message. If the user is acknowledging completion or saying goodbye, "
                'return exactly {"subtasks":[]} with no confirmation or finalization stages.'
            )
        self.emit("PLANNING_STARTED", {"benchmark": "toolsandbox", "extension": bool(self.steps)})
        for attempt in (1, 2):
            self.emit("PLANNER_INPUT", {"messages": planning, "attempt": attempt})
            response = self.infer(planning, None, phase="planning")
            try:
                if self.steps and response.choices[0].finish_reason == "stop":
                    try:
                        empty = json.loads(response.choices[0].message.content or "") == {"subtasks": []}
                    except ValueError:
                        empty = False
                    if empty:
                        self.last_user_count = len(user_messages)
                        return
                plan = parse_plan(response.model_dump(mode="json"))
                available = {tool["function"]["name"] for tool in tools}
                for step in plan.subtasks:
                    if step.tools is None or len(step.tools) != len(set(step.tools)) or set(step.tools) - available:
                        raise PlanValidationError("Each subtask needs a tools array with unique, exact names from the available native tools (or [] for text only).")
                break
            except PlanValidationError as error:
                if attempt == 2:
                    raise WorkflowError("invalid_plan") from error
                self.emit("PLANNING_RETRY", {"attempt": 2, "reason": str(error)})
                planning = repair_planning_messages(planning, response.model_dump(mode="json"), error)
        offset = len(self.steps)
        for index, step in enumerate(plan.subtasks, offset + 1):
            self.steps.append(step.model_copy(update={
                "id": f"S{index}", "depends_on": [] if index == 1 else [f"S{index - 1}"],
            }))
        saved = WorkflowPlan(subtasks=self.steps).model_dump(mode="json", by_alias=True)
        write_json(self.artifact_dir / "plan.json", saved)
        self.emit("WORKFLOW_READY", saved)
        self.last_user_count = len(user_messages)

    def returned(self, results):
        if not self.active:
            return
        errors = [call_id for call_id, is_error in results if is_error]
        if errors:
            self.pending_error = True
        for call_id in errors:
            key = self.calls.get(call_id, call_id)
            self.failed_calls[key] = self.failed_calls.get(key, 0) + 1
            if self.failed_calls[key] >= 3:
                raise WorkflowError("repeated_tool_error")
        if results and not errors:
            self.pending_error = False
            self.failed_calls.clear()

    def respond(self, messages, tools):
        if self.terminal_reason:
            raise WorkflowError(self.terminal_reason)
        user_count = sum(m["role"] == "user" for m in messages)
        if not self.steps or (self.finished and user_count > self.last_user_count):
            self.plan(messages, tools)
        while not self.finished:
            if self.active is None:
                self.active = self.steps[len(self.completed)]
                self.turns = 0
                self.message_start = len(messages)
                self.calls = {}
                self.pending_error = False
                self.failed_calls.clear()
                path = f"subtasks/{self.active.id}.before.json"
                self.checkpoint(path)
                self.emit("SUBTASK_STARTED", {"subtaskId": self.active.id, "title": self.active.title, "checkpoint": path})
            if self.turns >= self.max_turns:
                raise WorkflowError("subtask_turn_limit")
            self.turns += 1
            instruction = (
                "Execute ONLY the current subtask using the native tools and actual earlier results. "
                "All steps share the same environment. Never invent identifiers or repeat completed actions. "
                "After this step succeeds, call tracerace_complete_subtask alone to advance. "
                "It is a workflow control, not an environment action. Do not execute later steps yet. "
                "If information is missing, ask the user a question in ordinary text and wait. "
                "A tool error means the action failed: correct it before completing; do not claim success.\n"
                "Resolve prerequisites revealed by tool errors using the available tools within this step. "
                "If user clarification is required, ask it without marking the step complete.\n"
                f"Completed results: {json.dumps(self.completed)}\n"
                f"CURRENT SUBTASK: {self.active.id}: {self.active.title}\n{self.active.instruction}"
            )
            # Insert the stage request ONCE before its tool history. Reissuing
            # "perform this action" after every tool result can repeat mutations.
            # This request is inference-only and never reaches the simulator.
            context = [*messages[:self.message_start],
                       {"role": "user", "content": "Internal workflow instruction:\n" + instruction},
                       *messages[self.message_start:]]
            selected = [tool for tool in tools if tool["function"]["name"] in self.active.tools]
            response = self.infer(context, [*selected, COMPLETE_TOOL], subtask_id=self.active.id)
            calls = response.choices[0].message.tool_calls or []
            completed = [call for call in calls if call.function.name == COMPLETE]
            if not completed:
                self.calls.update({call.id: (call.function.name, json.dumps(json.loads(call.function.arguments), sort_keys=True)) for call in calls})
                return response
            if len(calls) != 1:
                raise WorkflowError("mixed_subtask_completion")
            if self.pending_error:
                raise WorkflowError("unresolved_tool_error")
            args = json.loads(completed[0].function.arguments)
            if set(args) != {"summary"} or not isinstance(args["summary"], str) or not args["summary"].strip():
                raise WorkflowError("invalid_subtask_completion")
            self._finish(args["summary"], source="model", outcome="succeeded", reason="model_reported_complete")
        # A final answer is a native agent message, so the official simulator and
        # answer milestones see it normally. Internal step reports are not.
        return self.infer([*messages, {"role": "user", "content": (
            "Internal workflow instruction:\n"
            "All planned subtasks are complete. Reply to the user with the actual result, "
            "following their requested output format. Be concise; do not offer additional help. "
            "Do not repeat actions or call tools.\n"
            f"Completed results: {json.dumps(self.completed)}"
        )}], None, phase="final")
