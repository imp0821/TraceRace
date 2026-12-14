from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StringConstraints, model_serializer, model_validator
from pydantic.alias_generators import to_camel
from app.result_check_schema import ResultCheck

StudentModel = Literal["qwen3-4b", "qwen3-8b"]
Decision = Literal["ACCEPT", "REJECT"]
RunStatus = Literal["created", "running", "completed", "failed", "blocked"]


def nonblank_prompt(text: str) -> str:
    if not text.strip():
        raise ValueError("Enter a task first")
    return text


TaskPrompt = Annotated[str, StringConstraints(strip_whitespace=False, min_length=1, max_length=32000), AfterValidator(nonblank_prompt)]


class Schema(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, extra="forbid",
        frozen=True, str_strip_whitespace=True,
    )


class RunConfig(Schema):
    student_model: StudentModel = "qwen3-4b"
    trace_guidance: bool = False
    kev_verification: bool = False
    # Opt in so existing API clients and official evaluation runs keep their behavior.
    execution_only: bool = False


class Attachment(Schema):
    model_config = ConfigDict(str_strip_whitespace=False)

    id: UUID
    name: str = Field(min_length=1, max_length=240)
    size: int = Field(ge=0, le=10 * 1024 * 1024)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class ThreadListTarget(Schema):
    """Optional observable result for a complete, unfiltered Gmail ID collection."""

    kind: Literal["gmail_thread_ids"]
    folders: list[Literal["inbox", "archive"]] = Field(min_length=1, max_length=2)
    output_file: str | None = Field(default=None, min_length=1, max_length=512)


class SubtaskPlan(Schema):
    id: str = Field(pattern=r"^S[1-9][0-9]*$")
    title: str = Field(min_length=1, max_length=100)
    instruction: str = Field(min_length=1, max_length=2000)
    depends_on: list[str] = Field(default_factory=list)
    # ToolSandbox's planner declares each stage's native tools. Other runners
    # retain their existing catalog behavior when this field is absent.
    tools: list[str] | None = None
    record_target: ThreadListTarget | None = None
    result_check: ResultCheck | None = None

    @model_serializer(mode="wrap")
    def serialize(self, handler):
        value = handler(self)
        if self.tools is None:
            value.pop("tools", None)
        if self.record_target is None:
            value.pop("recordTarget", None)
            value.pop("record_target", None)
        if self.result_check is None:
            value.pop("resultCheck", None)
            value.pop("result_check", None)
        return value


class WorkflowPlan(Schema):
    subtasks: list[SubtaskPlan] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_order(self):
        if [step.id for step in self.subtasks] != [f"S{index + 1}" for index in range(len(self.subtasks))]:
            raise ValueError("Subtask IDs must be numbered S1, S2, ... in execution order")
        for index, step in enumerate(self.subtasks):
            expected = [] if index == 0 else [self.subtasks[index - 1].id]
            if step.depends_on != expected:
                raise ValueError("Each subtask must depend only on the preceding subtask")
        return self


class ResumeFrom(Schema):
    run_id: UUID
    subtask_id: str = Field(pattern=r"^S[1-9][0-9]*$")


class ResumeRun(Schema):
    request_id: UUID = Field(default_factory=uuid4)
    subtask_id: str = Field(pattern=r"^S[1-9][0-9]*$")


class SkillReference(Schema):
    id: UUID
    version: int = Field(ge=1, strict=True)


class SkillSnapshot(SkillReference):
    model_config = ConfigDict(str_strip_whitespace=False)

    name: str = Field(min_length=1)
    markdown: str = Field(min_length=1)


class CreateRun(Schema):
    # Reuse this ID on a retried POST; different content with the same ID is rejected.
    request_id: UUID = Field(default_factory=uuid4)
    task_id: str = Field(default="mcpmark/environment", min_length=1, max_length=200)
    prompt: TaskPrompt
    config: RunConfig = Field(default_factory=RunConfig)
    attachments: list[Attachment] = Field(default_factory=list, max_length=20)
    resume_from: ResumeFrom | None = None
    skill: SkillReference | None = None
    follow_skill_updates: bool = False


class ResolveTask(Schema):
    prompt: TaskPrompt
    config: RunConfig = Field(default_factory=RunConfig)
    attachments: list[Attachment] = Field(default_factory=list, max_length=20)
    candidate_id: str | None = Field(default=None, max_length=200)


class Run(Schema):
    # Results include literal model/tool text; do not trim JSON string values.
    model_config = ConfigDict(str_strip_whitespace=False)

    id: UUID
    request_id: UUID
    task_id: str
    prompt: TaskPrompt
    config: RunConfig
    attachments: list[Attachment] = Field(default_factory=list)
    resume_from: ResumeFrom | None = None
    skill: SkillSnapshot | None = None
    status: RunStatus = "created"
    created_at: datetime
    started_at: datetime | None = None
    ended_at: datetime | None = None
    result: dict[str, JsonValue] | None = None
    plan: list[SubtaskPlan] = Field(default_factory=list)


class Event(Schema):
    # Preserve task text and model/tool output all the way to trace and UI.
    model_config = ConfigDict(str_strip_whitespace=False)

    schema_version: Literal[1] = 1
    run_id: UUID
    sequence: int
    type: str
    occurred_at: datetime
    payload: dict[str, JsonValue]


class EventPage(Schema):
    events: list[Event]
    next_after: int


class VerificationResult(Schema):
    decision: Decision
    reason: str
    model: str | None = None
    probabilities: dict[str, dict[str, float]] = Field(default_factory=dict)
    latency_ms: float = 0
