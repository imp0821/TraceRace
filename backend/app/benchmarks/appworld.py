"""Isolated AppWorld bridge. The API process never imports AppWorld."""

import asyncio
import json
import os
from pathlib import Path
import re
import signal
from time import perf_counter

from app.benchmarks.appworld_config import DEFAULT_HOME, PREPARE, read_config, worker_environment, write_json
from app.benchmarks import spotify_scenario
from app.schemas import WorkflowPlan

ENVIRONMENT_ID = "appworld/environment"
WORKER = DEFAULT_HOME / "worker.py"


def owns(task_id):
    return task_id.startswith("appworld/")


def validate_run(settings, run):
    if run.task_id != ENVIRONMENT_ID:
        config = config_for_run(settings, run)
        if run.task_id == spotify_scenario.TASK_ID:
            if run.prompt.strip() != spotify_scenario.PROMPT:
                raise ValueError("Use the Spotify demo instruction when selecting this scenario")
        elif not run.config.execution_only:
            original = Path(config["source_root"]) / "data/tasks" / config["base_task_id"]
            if run.prompt.strip() != json.loads((original / "specs.json").read_text())["instruction"].strip():
                raise ValueError("Official AppWorld evaluation requires the original task instruction. Use appworld/environment for a custom task.")
            if not (original / "ground_truth").is_dir():
                raise FileNotFoundError("AppWorld official evaluation data is missing")
    if run.attachments:
        raise ValueError("AppWorld does not support chat file attachments")
    if run.resume_from:
        raise ValueError("AppWorld snapshot continuation is not available")


def matching_tasks(settings, text):
    if text == spotify_scenario.PROMPT:
        return [{"id": spotify_scenario.TASK_ID, "label": spotify_scenario.EXAMPLE["title"]}]
    try:
        config = read_config(settings.appworld_home)
    except (FileNotFoundError, ValueError):
        return []
    matches = []
    for spec in sorted((Path(config["source_root"]) / "data/tasks").glob("*/specs.json")):
        if not re.fullmatch(r"[A-Za-z0-9_-]+", spec.parent.name):
            continue
        try:
            instruction = json.loads(spec.read_text())["instruction"]
        except (OSError, ValueError, KeyError):
            continue
        if isinstance(instruction, str) and instruction.strip() == text:
            matches.append({"id": "appworld/" + spec.parent.name, "label": "App task " + spec.parent.name})
    return matches


def list_tasks(settings, split=None):
    """Read only public instructions and readiness; never expose ground truth."""
    if split is not None and split not in {"train", "dev", "test_normal", "test_challenge"}:
        raise ValueError("Unknown AppWorld split")
    status = environment_status(settings)
    if not status["environmentReady"]:
        return []
    source = Path(read_config(settings.appworld_home)["source_root"]) / "data"
    tasks = []
    for dataset in ("train", "dev", "test_normal", "test_challenge"):
        if split is not None and dataset != split:
            continue
        path = source / "datasets" / (dataset + ".txt")
        if not path.is_file():
            continue
        for task_id in path.read_text().split():
            if not re.fullmatch(r"[A-Za-z0-9_-]+", task_id):
                continue
            original = source / "tasks" / task_id
            if not (original / "specs.json").is_file():
                continue
            specs = json.loads((original / "specs.json").read_text())
            missing = [name for name in ("dbs", "ground_truth") if not (original / name).is_dir()]
            tasks.append({"id": "appworld/" + task_id, "label": task_id, "split": dataset,
                          "description": specs["instruction"], "environmentReady": not missing,
                          "missing": missing})
    return tasks


def replay_settings(settings):
    """Send only replay dependencies over stdin, never credentials in artifacts/env."""
    names = {"database_path", "trace_database_path", "trace_vector_cache_dir", "trace_retrieval_top_k",
             "trace_min_similarity"}
    names.update(name for name in type(settings).model_fields
                 if name.startswith(("distiller_", "trace_embedding_", "kev_")))
    values = settings.model_dump(mode="json", include=names)
    for name in ("distiller_api_key", "trace_embedding_api_key", "kev_api_key"):
        values[name] = getattr(settings, name).get_secret_value()
    return values


def config_for_run(settings, run):
    config = read_config(settings.appworld_home)
    if run.task_id != ENVIRONMENT_ID:
        demo = run.task_id == spotify_scenario.TASK_ID
        task_id = spotify_scenario.BASE_TASK if demo else run.task_id.removeprefix("appworld/")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", task_id) or task_id == "environment":
            raise ValueError("Invalid AppWorld task ID")
        directory = Path(config["source_root"]) / "data/tasks" / task_id
        if not (directory / "specs.json").is_file() or not (directory / "dbs").is_dir():
            raise FileNotFoundError("AppWorld task data is not prepared: " + task_id)
        config = {**config, "base_task_id": task_id}
        if demo:
            config.update(spotify_demo=True, apps=["supervisor", "phone", "spotify", "simple_note"])
    return config


def environment_status(settings):
    missing, config = [], None
    try:
        config = read_config(settings.appworld_home)
        source = Path(config["source_root"])
        for path in (source / "src/appworld/environment.py", source / "src/appworld/apps/supervisor/apis.py",
                     source / "data/tasks" / config["base_task_id"] / "specs.json"):
            if not path.is_file():
                missing.append(f"AppWorld source or prepared data missing: {path}")
    except (FileNotFoundError, ValueError) as error:
        missing.append(str(error))
    if not (settings.appworld_home / ".venv/bin/python").is_file():
        missing.append(f"Dedicated AppWorld Python environment is missing. Run {PREPARE}.")
    return {"benchmark": "appworld", "service": "appworld", "environmentId": ENVIRONMENT_ID,
            "environmentReady": not missing, "missing": missing, "evaluation": "official-task-only",
            "traceGuidance": True, "kevCheckpointReplay": True,
            "apps": config["apps"] if config else [], "baseTaskId": config["base_task_id"] if config else None}


def preflight(settings, run):
    validate_run(settings, run)
    status = environment_status(settings)
    if status["missing"]:
        raise FileNotFoundError("; ".join(status["missing"]))


def descendants(pid):
    """Track children that AppWorld may put in their own process groups."""
    found = {}
    def visit(current):
        try:
            for value in Path(f"/proc/{current}/task/{current}/children").read_text().split():
                child = int(value)
                found[child] = Path(f"/proc/{child}/stat").read_text().rsplit(")", 1)[1].split()[19]
                visit(child)
        except (FileNotFoundError, ProcessLookupError):
            pass
    visit(pid)
    return found


async def stop_worker(process, known_children=None):
    children = {**(known_children or {}), **descendants(process.pid)}
    if process.returncode is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(process.wait(), 15)
        except TimeoutError:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()
    for pid, started in reversed(list(children.items())):
        try:
            if Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19] == started:
                os.kill(pid, signal.SIGKILL)
        except (FileNotFoundError, ProcessLookupError):
            pass


async def execute(settings, store, run):
    config = config_for_run(settings, run)
    directory = artifact_root(settings, run.id)
    directory.mkdir(parents=True, exist_ok=False, mode=0o700)
    started, process, result = perf_counter(), None, None
    children = {}
    def record(name, payload):
        event = (store.save_plan(run.id, WorkflowPlan.model_validate(payload)) if name == "WORKFLOW_READY"
                 else store.record(run.id, name, payload))
        with (directory / "trace.jsonl").open("a") as file:
            file.write(event.model_dump_json(by_alias=True) + "\n")
    request = {"run_id": str(run.id), "prompt": run.prompt, "config": config,
               "task_id": run.task_id,
               "official_task": run.task_id not in (ENVIRONMENT_ID, spotify_scenario.TASK_ID) and not run.config.execution_only,
               "trace_guidance": run.config.trace_guidance, "kev_verification": run.config.kev_verification,
               "max_agent_turns": settings.max_agent_turns, "max_tool_calls": settings.max_tool_calls,
               "agent": settings.student_connection(run.config.student_model)}
    if run.config.trace_guidance:
        request["replay_settings"] = replay_settings(settings)
    record("ENVIRONMENT_PREPARING", {"benchmark": "appworld", "taskId": run.task_id})
    try:
        with (directory / "worker.log").open("x") as log:
            async with asyncio.timeout(config["run_timeout_seconds"]):
                process = await asyncio.create_subprocess_exec(
                    str(settings.appworld_home / ".venv/bin/python"), "-I", "-B", str(WORKER),
                    cwd=directory, env=worker_environment(config, directory / "runtime"),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log,
                    start_new_session=True, limit=4 * 1024 * 1024,
                )
                record("WORKER_STARTED", {"benchmark": "appworld", "pid": process.pid})
                process.stdin.write(json.dumps(request).encode())
                await process.stdin.drain()
                process.stdin.close()
                async for line in process.stdout:
                    # Keep identities while the worker is alive so detached
                    # services can also be stopped after an unexpected exit.
                    children.update(descendants(process.pid))
                    message = json.loads(line)
                    if message["kind"] == "event":
                        record(message["type"], message["payload"])
                    elif message["kind"] == "result":
                        result = message["result"]
                    else:
                        raise ValueError("Invalid AppWorld worker protocol")
                code = await process.wait()
                if result is None or (code and result.get("status") == "completed"):
                    result = {"status": "blocked", "reason": "worker_exited", "exitCode": code}
    except TimeoutError:
        result = {"status": "failed", "reason": "run_timeout"}
    except asyncio.CancelledError:
        result = {"status": "blocked", "reason": "process_interrupted"}
        raise
    except Exception as error:
        result = {"status": "blocked", "reason": "worker_unavailable", "errorType": type(error).__name__}
    finally:
        if process is not None:
            await stop_worker(process, children)
        if result is not None:
            mode = "scenario" if config.get("spotify_demo") else "official" if request["official_task"] else "environment"
            result.update(benchmark="appworld", mode=mode, taskId=run.task_id,
                          traceGuidance=run.config.trace_guidance, kevVerification=run.config.kev_verification,
                          elapsedSeconds=round(perf_counter() - started, 3))
            result["artifacts"] = ["result.json"] + sorted(str(p.relative_to(directory)) for p in directory.rglob("*")
                if p.is_file() and "runtime" not in p.relative_to(directory).parts and p.name != "result.json")
            write_json(directory / "result.json", result)
    return result


def artifact_root(settings, run_id):
    return (settings.appworld_home / "runs" / str(run_id)).resolve()


def snapshot_manifest(settings, run, subtask_id):
    from app.checkpoints import public_snapshot
    if subtask_id not in {step.id for step in run.plan}:
        raise FileNotFoundError("AppWorld checkpoint not found")
    path = artifact_root(settings, run.id) / "snapshots" / subtask_id / "manifest.json"
    if not path.is_file():
        raise FileNotFoundError("AppWorld checkpoint not found")
    return public_snapshot(json.loads(path.read_text()))


def interrupted_result(settings, run_id):
    try:
        return json.loads((artifact_root(settings, run_id) / "result.json").read_text())
    except (OSError, ValueError):
        return {"benchmark": "appworld", "reason": "process_interrupted"}
