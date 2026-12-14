"""Resolve pasted tasks to existing execution adapters, without scoring them."""

import asyncio
import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict

from app.benchmarks import appworld, toolsandbox
from app.environments import environment_status, preflight
from app.schemas import CreateRun
from app.tasks.catalog import ENVIRONMENT_ID, discover_tasks
from app.tasks.home_examples import home_example
from app.tasks.mcpmark import MCPMarkTask, TASK_ID


class EnvironmentChoice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    environment: Literal["filesystem", "toolsandbox", "appworld", "unavailable"]


def matching_tasks(settings, prompt):
    text = prompt.strip()
    if example := home_example(text):
        return [dict(id=ENVIRONMENT_ID, label=example.title)]
    tasks = [t for t in discover_tasks(settings.mcpmark_root) if t.description.strip() == text]
    # Supabase and InsForge mirror PostgreSQL tasks. A different service is
    # not a different task: use PostgreSQL for matching copies of the same task.
    postgres_tasks = {(t.suite, t.category, t.slug) for t in tasks if t.service == "postgres"}
    matches = [dict(id=t.id, label=t.label) for t in tasks
               if not (t.service in {"supabase", "insforge"}
                       and (t.suite, t.category, t.slug) in postgres_tasks)]
    # The legacy fixture is an alias of a catalog task; never introduce a duplicate.
    legacy = MCPMarkTask(settings)
    if not matches and (legacy.source / "description.md").is_file() and legacy.description.strip() == text:
        matches.append(dict(id=TASK_ID, label="File splitting"))
    try:
        catalog = toolsandbox.read_catalog(settings.toolsandbox_home)
    except (FileNotFoundError, ValueError):
        catalog = {"tasks": []}
    matches.extend(dict(id=t["id"], label=t["label"].replace("_", " ")) for t in catalog["tasks"]
                   if "NO_DISTRACTION_TOOLS" in t["categories"] and t["description"].strip() == text)
    matches.extend(appworld.matching_tasks(settings, text))
    return matches


def check_environment(settings, body, task_id):
    request = CreateRun(task_id=task_id, prompt=body.prompt, attachments=body.attachments,
                        config=body.config.model_copy(update={"execution_only": True}))
    if toolsandbox.owns(task_id):
        toolsandbox.preflight(settings, request)
    elif appworld.owns(task_id):
        appworld.preflight(settings, request)
    else:
        preflight(settings, task_id, has_attachments=bool(body.attachments))


async def resolve_task(settings, models, body):
    matches = await asyncio.to_thread(matching_tasks, settings, body.prompt)
    if body.candidate_id:
        match = next((t for t in matches if t["id"] == body.candidate_id), None)
        if match is None:
            raise ValueError("The selected task no longer matches this text. Paste the task again.")
    elif len(matches) > 1:
        return {"taskId": None, "candidates": matches, "executionOnly": True,
                "message": "This text matches different initial states. Choose the task to run."}
    else:
        match = matches[0] if matches else None
    if match:
        await asyncio.to_thread(check_environment, settings, body, match["id"])
        return {"taskId": match["id"], "label": match["label"], "source": "task-match",
                "executionOnly": True, "candidates": []}

    # No benchmark name or guessed task ID is required from the user. Classification
    # selects only these fixed adapters; it cannot invent a fixture or tool connection.
    filesystem, sandbox, world = await asyncio.gather(
        asyncio.to_thread(environment_status, settings, "filesystem"),
        asyncio.to_thread(toolsandbox.environment_status, settings),
        asyncio.to_thread(appworld.environment_status, settings),
    )
    environments = {
        "filesystem": {"ready": filesystem["environmentReady"],
                       "capabilities": "Read/write files in a fresh isolated workspace, uploaded files, or answer without external tools. No pre-existing files unless attached. No email, contacts, browser, database or web access."},
        "toolsandbox": {"ready": sandbox["environmentReady"] and not body.attachments,
                        "capabilities": "Simulated phone settings, contacts, messages, reminders, time and math. Fixed demo data, not a real personal account."
                            + (" Weather, location, stocks and currency tools available." if sandbox["rapidApiConfigured"] else " No external weather, location, stocks or currency access.")},
        "appworld": {"ready": world["environmentReady"] and not body.attachments,
                     "capabilities": "Fixed simulated app data, not real personal accounts. Apps: " + ", ".join(world.get("apps", []))},
    }
    response = await models.student(body.config.student_model, [
        {"role": "system", "content": (
            "Choose an execution environment for the user's task. This is routing only: do not solve the task. "
            "Return exactly one JSON object with key environment and value filesystem, toolsandbox, appworld or unavailable. "
            "Choose by required tools, not by mentions in quoted text. Use filesystem for local file work or text-only answers. "
            "Use toolsandbox for phone/contact/message/reminder tasks, appworld for the listed apps. "
            "Only select a ready environment that can perform the requested operations. Choose unavailable when required tools "
            "are absent or the task needs multiple incompatible environments. Never invent missing files or account data. "
            "The next stage can inspect the selected environment and report missing data. Available environments: "
            + json.dumps(environments, ensure_ascii=False)
            + "\nUploaded filenames: " + json.dumps([a.name for a in body.attachments], ensure_ascii=False)
        )},
        {"role": "user", "content": body.prompt},
    ])
    try:
        choice = response["choices"][0]
        if choice.get("finish_reason") == "length":
            raise ValueError()
        content = choice["message"]["content"].strip()
        fenced = re.fullmatch(r"```(?:json)?\s*\n(.*?)\n```", content, flags=re.DOTALL)
        selected = EnvironmentChoice.model_validate_json(fenced.group(1) if fenced else content).environment
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        raise ValueError("Could not identify the required tools. Add task details or choose an environment in Advanced settings.") from None
    if selected == "unavailable" or not environments[selected]["ready"]:
        raise ValueError("The required tools are unavailable. Add the needed files or configure the environment in Advanced settings.")
    task_id = {"filesystem": ENVIRONMENT_ID, "toolsandbox": toolsandbox.ENVIRONMENT_ID,
               "appworld": appworld.ENVIRONMENT_ID}[selected]
    await asyncio.to_thread(check_environment, settings, body, task_id)
    return {"taskId": task_id, "label": selected, "source": "tool-routing", "executionOnly": True, "candidates": []}
