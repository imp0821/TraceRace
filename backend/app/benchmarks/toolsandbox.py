"""ToolSandbox backend bridge; no ToolSandbox imports or dependencies here."""

import asyncio
import json
import os
from pathlib import Path
import signal
from time import perf_counter

from app.benchmarks.toolsandbox_config import DEFAULT_HOME, PREPARE, read_config, source_digest, worker_environment, write_json
from app.schemas import WorkflowPlan

WORKER = DEFAULT_HOME / "worker.py"
ENVIRONMENT_ID = "toolsandbox/environment"


def owns(task_id: str) -> bool:
    return task_id.startswith("toolsandbox/")


def read_catalog(home: Path, config: dict | None = None) -> dict:
    config = config or read_config(home)
    try:
        catalog = json.loads((home / "data/catalog.json").read_text())
        if (catalog["schemaVersion"] != 1 or catalog["sourceRoot"] != config["source_root"]
                or catalog["sourceDigest"] != source_digest(Path(config["source_root"]))
                or catalog["seed"] != config["seed"]):
            raise ValueError()
        return catalog
    except (OSError, ValueError, KeyError, TypeError):
        raise FileNotFoundError(f"ToolSandbox catalog is missing or stale. Run {PREPARE}.") from None


def environment_status(settings) -> dict:
    missing = []
    config = None
    try:
        config = read_config(settings.toolsandbox_home)
        if not (Path(config["source_root"]) / "tool_sandbox/common/scenario.py").is_file():
            raise FileNotFoundError("ToolSandbox source_root does not contain the official package")
    except (FileNotFoundError, ValueError) as error:
        missing.append(str(error))
    if not (settings.toolsandbox_home / ".venv/bin/python").is_file():
        missing.append(f"Dedicated ToolSandbox Python environment is missing. Run {PREPARE}.")
    return {
        "benchmark": "toolsandbox", "service": "toolsandbox",
        "environmentReady": not missing, "missing": missing,
        "rapidApiConfigured": bool(config and config["rapid_api_key"]),
        "evaluation": "none", "environmentId": ENVIRONMENT_ID,
    }


def list_tasks(settings, category: str | None = None, base_only: bool = False) -> list[dict]:
    catalog = read_catalog(settings.toolsandbox_home)
    status = environment_status(settings)
    tasks = []
    for task in catalog["tasks"]:
        if category and category not in task["categories"]:
            continue
        if base_only and "NO_DISTRACTION_TOOLS" not in task["categories"]:
            continue
        missing = list(status["missing"])
        if task["externalTools"] and not status["rapidApiConfigured"]:
            missing.append("ToolSandbox rapid_api_key is required for exposed tools: " + ", ".join(task["externalTools"]))
        tasks.append({**task, "environmentReady": not missing, "missing": missing})
    return tasks


def get_task(settings, task_id: str) -> dict:
    for task in read_catalog(settings.toolsandbox_home)["tasks"]:
        if task["id"] == task_id:
            return task
    raise ValueError("Unknown ToolSandbox task ID; use /api/tasks?benchmark=toolsandbox")


def validate_run(settings, run):
    if run.attachments:
        raise ValueError("ToolSandbox tools do not support file attachments")
    if run.task_id == ENVIRONMENT_ID:
        return None
    task = get_task(settings, run.task_id)
    if run.prompt.strip() != task["description"].strip():
        raise ValueError("ToolSandbox requires the original catalog description as prompt for native evaluation")
    return task


def preflight(settings, run):
    task = validate_run(settings, run)
    status = environment_status(settings)
    if not status["environmentReady"]:
        raise FileNotFoundError("; ".join(status["missing"]))
    if task and task["externalTools"] and not status["rapidApiConfigured"]:
        raise FileNotFoundError("Configure ToolSandbox rapid_api_key for this scenario's exposed external tools")


async def stop_worker(process):
    if process.returncode is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        await asyncio.wait_for(process.wait(), timeout=5)
    except TimeoutError:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        await process.wait()


async def execute(settings, store, run) -> dict:
    home = settings.toolsandbox_home
    config = read_config(home)
    artifact_dir = home / "runs" / str(run.id)
    artifact_dir.mkdir(parents=True, exist_ok=False, mode=0o700)
    started = perf_counter()
    process = None
    result = None

    def record(name, payload):
        event = (store.save_plan(run.id, WorkflowPlan.model_validate(payload), extend=True)
                 if name == "WORKFLOW_READY" else store.record(run.id, name, payload))
        with (artifact_dir / "trace.jsonl").open("a") as handle:
            handle.write(event.model_dump_json(by_alias=True) + "\n")

    request = {
        "run_id": str(run.id), "task_id": run.task_id, "prompt": run.prompt, "config": config,
        "execution_only": run.config.execution_only,
        "max_agent_turns": settings.max_agent_turns, "max_tool_calls": settings.max_tool_calls,
        "agent": settings.student_connection(run.config.student_model, seed=config["seed"]),
    }
    if run.resume_from:
        from app.checkpoints import resume_checkpoint
        _, _, _, state = resume_checkpoint(settings, store, run.resume_from, task_id=run.task_id)
        request["resume_state"] = state
        request["resume_from"] = run.resume_from.model_dump(mode="json", by_alias=True)
    record("ENVIRONMENT_PREPARING", {"benchmark": "toolsandbox", "taskId": run.task_id})
    try:
        with (artifact_dir / "worker.log").open("x") as log:
            async with asyncio.timeout(config["run_timeout_seconds"]):
                process = await asyncio.create_subprocess_exec(
                    str(home / ".venv/bin/python"), "-I", "-B", str(WORKER), "run", "--home", str(home),
                    cwd=artifact_dir, env=worker_environment(config, artifact_dir / "runtime"),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log,
                    start_new_session=True, limit=4 * 1024 * 1024,
                )
                record("WORKER_STARTED", {"benchmark": "toolsandbox", "pid": process.pid})
                process.stdin.write(json.dumps(request).encode())
                await process.stdin.drain()
                process.stdin.close()
                async for line in process.stdout:
                    message = json.loads(line)
                    if message["kind"] == "event":
                        record(message["type"], message["payload"])
                    elif message["kind"] == "result":
                        result = message["result"]
                    elif message["kind"] == "error":
                        result = {"status": message["status"], "reason": message["reason"], "errorType": message["errorType"]}
                    else:
                        raise ValueError("Invalid ToolSandbox worker protocol")
                code = await process.wait()
                if result is None or (code != 0 and result.get("status") == "completed"):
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
            await stop_worker(process)
        if result is not None:
            result.update({"benchmark": "toolsandbox", "taskId": run.task_id,
                           "artifactDirectory": str(artifact_dir),
                           "elapsedSeconds": round(perf_counter() - started, 3)})
            result["artifacts"] = ["result.json"] + sorted(
                str(p.relative_to(artifact_dir)) for p in artifact_dir.rglob("*")
                if p.is_file() and "runtime" not in p.relative_to(artifact_dir).parts
                and p.name not in {"result.json", "checkpoint.tmp"}
            )
            write_json(artifact_dir / "result.json", result)
    return result


def artifact_root(settings, run_id) -> Path:
    return (settings.toolsandbox_home / "runs" / str(run_id)).resolve()


def interrupted_result(settings, run_id) -> dict:
    try:
        return json.loads((artifact_root(settings, run_id) / "result.json").read_text())
    except (OSError, ValueError):
        return {"reason": "process_interrupted", "benchmark": "toolsandbox"}
