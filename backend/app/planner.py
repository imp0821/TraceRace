"""The student generates the workflow; no task-to-template routing."""

import json
import re

from pydantic import ValidationError

from app.schemas import WorkflowPlan


class PlanValidationError(ValueError):
    """The student returned a plan that must not be executed as-is."""


class PlanRequirementError(PlanValidationError):
    """A well-formed plan contradicts a task requirement."""


def _plan_object(pairs: list[tuple]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise PlanValidationError(f"Duplicate JSON key: {key!r}")
        result[key] = value
    return result


def planning_messages(prompt: str, files: list[str]) -> list[dict]:
    return [
        {"role": "system", "content": (
            "Plan the user's task as sequential subtasks. Return exactly one JSON object: "
            '{"subtasks":[{"id":"S1","title":"...","instruction":"...","dependsOn":[]}]}. '
            "Stop after the object's closing brace; do not append extra brackets or commentary. "
            "Use consecutive IDs S1, S2, ...; each later step depends only on the previous step. "
            "Honor an explicit requested count or breakdown; otherwise choose the number of steps needed. "
            "A simple task may have one step. Do not add unnecessary stages. "
            "Put the full requirement in instruction. "
            "Preserve exact text, numbers, filenames and output format in each instruction. "
            "Text-only outputs require no tools. Requested numbers are literal values, not indexes into workspace files. "
            "The file inventory is optional context. Do not add unrelated file inspection.\n"
            "Filesystem tool reference:\n"
            "- write_file(path, content): creates a FILE if absent, or writes new content into an existing file. "
            "An empty string as content creates an empty file.\n"
            "- create_directory(path): creates a FOLDER.\n"
            "- move_file(source, destination): renames an existing file or folder, preserving its contents.\n"
            "- read_text_file(path): reads a file's contents; read_multiple_files(paths) reads several files.\n"
            "- list_directory(path), get_file_info(path), list_allowed_directories(): inspect only when needed.\n"
            "Instructions are plain text, not nested JSON. Examples:\n"
            '- "create an empty report.txt" -> "Use write_file with path report.txt and empty content."\n'
            '- "output blue" -> "Reply with exactly blue in chat, without tools."\n'
            '- "output 7" -> "Reply with exactly 7 in chat, without tools."\n'
            "For file operations use paths relative to this task's workspace. "
            "Name the tool and arguments in each file-operation instruction. "
            "Preserve original input files unless the user requests changes. Only plan, do not execute.\n\n"
            f"Optional workspace file inventory (relevant only if the task needs files):\n{json.dumps(files)}"
        )},
        {"role": "user", "content": prompt},
    ]


def parse_plan(response: dict, *, sequential_environment: bool = False) -> WorkflowPlan:
    choice = response["choices"][0]
    if choice.get("finish_reason") != "stop":
        raise PlanValidationError(f"The planning response is incomplete (finish_reason={choice.get('finish_reason')}).")
    content = choice["message"].get("content") or ""
    if not isinstance(content, str):
        raise PlanValidationError("The plan must be returned as JSON text.")
    content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip())
    # Decode one complete JSON value without touching text inside strings. Only
    # redundant closing brackets or a single stray quote after it may be ignored;
    # never guess missing content or silently choose between multiple plans.
    try:
        data, end = json.JSONDecoder(object_pairs_hook=_plan_object).raw_decode(content)
    except json.JSONDecodeError as error:
        raise PlanValidationError(f"Invalid plan JSON at line {error.lineno}, column {error.colno}: {error.msg}.") from error
    suffix = content[end:]
    if suffix.strip() != '"' and not re.fullmatch(r"[\s}\]]*", suffix):
        raise PlanValidationError("Unexpected content after the JSON plan; return exactly one complete plan.")
    # The demo scheduler is sequential. Omitted dependency metadata can be
    # inferred from order without inventing any model-generated task content.
    if isinstance(data, dict) and isinstance(data.get("subtasks"), list):
        preceding = set()
        for index, step in enumerate(data["subtasks"]):
            if isinstance(step, dict):
                previous = [] if index == 0 else [f"S{index}"]
                refs = step.setdefault("dependsOn", previous)
                if sequential_environment and isinstance(refs, str):
                    refs = [refs]
                if isinstance(refs, list) and refs and all(isinstance(r, str) and r in preceding for r in refs):
                    # Waiting on the preceding step also satisfies all earlier dependencies.
                    if len(set(refs)) == len(refs):
                        step["dependsOn"] = previous
            preceding.add(f"S{index + 1}")
    try:
        return WorkflowPlan.model_validate(data)
    except ValidationError as error:
        issues = "; ".join(
            f"{'.'.join(map(str, issue['loc'])) or 'plan'}: {issue['msg']}"
            for issue in error.errors(include_input=False)[:3]
        )
        raise PlanValidationError(f"Invalid subtask plan: {issues}") from error


def repair_planning_messages(messages: list[dict], response: dict, error: PlanValidationError) -> list[dict]:
    content = response["choices"][0]["message"].get("content") or ""
    if isinstance(error, PlanRequirementError):
        return [
            *messages,
            {"role": "assistant", "content": content},
            {"role": "user", "content": f"Revise the workflow to satisfy this requirement: {error} "
                                        "Return the complete corrected plan as one JSON object."},
        ]
    return [
        *messages,
        {"role": "assistant", "content": content if isinstance(content, str) else json.dumps(content)},
        {"role": "user", "content": (
            "Your previous plan could not be read. Correct it and return the full plan as exactly one JSON object.\n"
            f"Validation error: {error}\n"
            "Keep the original task, intended subtask content and count; honor the user's requested breakdown. "
            "Fix only JSON syntax, field types, consecutive IDs (S1, S2, ...) and sequential dependencies. "
            "Write only id, title and instruction for each subtask. The scheduler links consecutive steps. "
            "Keep titles under 100 characters. Preserve exact filenames, values and output requirements. "
            "Do not execute tools, add work, or omit unfinished parts of a truncated plan. "
            "Return no explanation or Markdown fences. Stop immediately after the final closing brace."
        )},
    ]


def environment_planning_messages(prompt: str, context: dict, tool_catalog: str) -> list[dict]:
    return [
        {"role": "system", "content": (
            "Plan the user's task in the provided environment as sequential subtasks. Return exactly one JSON object: "
            '{"subtasks":[{"id":"S1","title":"...","instruction":"..."}]}. '
            "Stop after the object's closing brace; do not append extra brackets or commentary. "
            "Use only id, title and instruction. The scheduler links consecutive IDs S1, S2, ... in order. "
            "Honor an explicitly requested count or breakdown; otherwise choose as many steps as needed. "
            "Put the full requirement in instruction. "
            "Do not add unnecessary inspection, login or file operations. Preserve exact requested values and output format. "
            "Use the tools and environment that are actually available. Plan unknown IDs, table schemas and page elements "
            "to be discovered during execution, not invented. A later step may reuse earlier results. "
            "The environment is already initialized. Do not plan provisioning, downloading fixtures or installing tools. "
            "Instructions are plain text, not nested JSON. Only plan, do not execute.\n\n"
            f"Prepared environment:\n{json.dumps(context)}\n\nAvailable tools:\n{tool_catalog}"
        )},
        {"role": "user", "content": prompt},
    ]
