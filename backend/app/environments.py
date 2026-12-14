"""Task-specific fixtures, MCP connections and isolated environment lifetimes."""

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path

import httpx
from dotenv import dotenv_values
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamablehttp_client

from app.config import BACKEND_DIR, Settings
from app.services.filesystem import filesystem_session
from app.tasks.catalog import ENVIRONMENT_ID, SERVICES, discover_tasks, get_task
from app.tasks.fixtures import copy_fixture
from app.schemas import Attachment
from app.uploads import copy_attachments
from app.tasks.mcpmark import MCPMarkTask, TASK_ID, file_hashes

NPM = BACKEND_DIR / "mcp/node_modules"
CONFIG_KEYS = {
    "GITHUB_TOKENS", "GITHUB_EVAL_ORG", "SOURCE_NOTION_API_KEY", "EVAL_NOTION_API_KEY",
    "EVAL_PARENT_PAGE_TITLE", "SOURCE_PARENT_PAGE_TITLE", "NOTION_STATE_PATH",
    "SUPABASE_API_URL", "SUPABASE_API_KEY", "SUPABASE_DB_HOST", "SUPABASE_DB_PORT",
    "SUPABASE_DB_USER", "SUPABASE_DB_PASSWORD", "SUPABASE_DB_NAME", "SUPABASE_EVAL_ONLY",
    "INSFORGE_API_KEY", "INSFORGE_BACKEND_URL", "INSFORGE_EVAL_ONLY",
}
REQUIRED_CONFIG = {
    "github": ("GITHUB_TOKENS", "GITHUB_EVAL_ORG"),
    "notion": ("SOURCE_NOTION_API_KEY", "EVAL_NOTION_API_KEY", "EVAL_PARENT_PAGE_TITLE", "NOTION_STATE_PATH"),
    "supabase": ("SUPABASE_API_URL", "SUPABASE_API_KEY", "SUPABASE_DB_HOST", "SUPABASE_DB_PASSWORD"),
    "insforge": ("INSFORGE_API_KEY", "INSFORGE_BACKEND_URL"),
}
WEBARENA_IMAGES = {
    "reddit": "postmill-populated-exposed-withimg", "shopping": "shopping_final_0712",
    "shopping_admin": "shopping_admin_final_0719",
}


class EnvironmentSetupError(RuntimeError):
    pass


def environment_config(settings: Settings) -> dict[str, str]:
    config = {}
    for path in (settings.mcpmark_root / ".mcp_env", settings.mcpmark_env_file):
        if path.is_file():
            config.update({k: v for k, v in dotenv_values(path).items() if k in CONFIG_KEYS and v})
    config.update({k: os.environ[k] for k in CONFIG_KEYS if os.environ.get(k)})
    if config.get("NOTION_STATE_PATH"):
        state = Path(config["NOTION_STATE_PATH"]).expanduser()
        if not state.is_absolute():
            state = settings.mcpmark_env_file.parent / state
        config["NOTION_STATE_PATH"] = str(state.resolve())
    return config


def browser_executable(settings: Settings) -> Path | None:
    return next(iter(sorted((settings.environment_path / "browsers").glob("chromium-*/chrome-linux64/chrome"))), None)


def environment_status(settings: Settings, service: str, *, category: str | None = None) -> dict:
    if service not in SERVICES:
        raise ValueError(f"Unknown environment: {service}")
    config = environment_config(settings)
    missing = [key for key in REQUIRED_CONFIG.get(service, ()) if not config.get(key)]
    if service != "filesystem" and service != "playwright" and not settings.mcpmark_python.is_file():
        missing.append("MCPMark worker dependencies (.mcpmark-venv)")
    if service == "filesystem" and not settings.filesystem_server.is_file():
        missing.append("filesystem MCP server")
    if service in {"filesystem", "playwright", "playwright_webarena", "notion", "insforge"} and not shutil.which("node"):
        missing.append("Node.js")
    if service == "insforge" and not shutil.which("npx"):
        missing.append("npx")
    if service in {"playwright", "playwright_webarena", "notion"}:
        if browser_executable(settings) is None:
            missing.append("Chromium (python -m app.tasks.prepare_managed --browser)")
        if service != "notion" and not (NPM / "@playwright/mcp/cli.js").is_file():
            missing.append("Playwright MCP server")
    if service in {"postgres", "supabase"} and not (settings.environment_path / "postgres/bin/pg_restore").is_file():
        missing.append("PostgreSQL (python -m app.tasks.prepare_managed --postgres)")
    if service == "postgres" and not (settings.mcpmark_python.parent / "postgres-mcp").is_file():
        missing.append("postgres-mcp worker dependency")
    if service == "notion":
        if config.get("NOTION_STATE_PATH") and not Path(config["NOTION_STATE_PATH"]).is_file():
            missing.append("Notion login state file")
        if not (NPM / "@notionhq/notion-mcp-server/bin/cli.mjs").is_file():
            missing.append("Notion MCP server")
    if service in {"supabase", "insforge"} and config.get(service.upper() + "_EVAL_ONLY", "").lower() != "true":
        missing.append(service.upper() + "_EVAL_ONLY=true (dedicated test instance; setup resets its data)")
    if service == "playwright_webarena":
        if not shutil.which("docker"):
            missing.append("Docker and WebArena images")
        else:
            for name, image in WEBARENA_IMAGES.items():
                if category and name != category:
                    continue
                try:
                    result = subprocess.run(["docker", "image", "inspect", image], capture_output=True, timeout=3)
                    if result.returncode:
                        missing.append(f"Docker image: {image} (or Docker daemon unavailable)")
                except (OSError, subprocess.TimeoutExpired):
                    missing.append("Accessible Docker daemon")
                    break
    return {"service": service, "taskCount": sum(t.service == service for t in discover_tasks(settings.mcpmark_root)),
            "environmentReady": not missing, "missing": missing,
            "detail": "Dependencies/configuration checked; connection and task data are prepared when a run starts."}


def preflight(settings: Settings, task_id: str, *, has_attachments: bool = False, restored_workspace: bool = False):
    if restored_workspace:
        if not settings.filesystem_server.is_file() or not shutil.which("node"):
            raise FileNotFoundError("The filesystem MCP server and Node.js are required to resume")
        return
    if task_id == TASK_ID and not has_attachments:
        MCPMarkTask(settings).preflight()
        return
    task = None if task_id in {TASK_ID, ENVIRONMENT_ID} else get_task(settings, task_id)
    service = task.service if task else "filesystem"
    status = environment_status(settings, service, category=task.category if task else None)
    if status["missing"]:
        raise FileNotFoundError(f"{service} environment is not ready. Missing: " + "; ".join(status["missing"]) +
                                ". Configure backend/mcpmark.env before starting this task.")


def browser_connection(settings: Settings, workspace: Path):
    return {"command": "node", "args": [str(NPM / "@playwright/mcp/cli.js"), "--headless", "--isolated",
            "--no-sandbox", "--executable-path", str(browser_executable(settings)), "--image-responses", "omit",
            "--output-dir", str(workspace)], "env": {"PLAYWRIGHT_BROWSERS_PATH": str(settings.environment_path / "browsers")}}


@asynccontextmanager
async def mcp_session(connection: dict, workspace: Path, log_path: Path):
    # Connection descriptors may contain credentials. They are never recorded in
    # events, prompts, public manifests, or exception messages.
    try:
        if "url" in connection:
            def client_factory(headers=None, timeout=None, auth=None):
                return httpx.AsyncClient(headers=headers, timeout=timeout, auth=auth, follow_redirects=True, trust_env=False)

            async with streamablehttp_client(connection["url"], headers=connection.get("headers"),
                                              httpx_client_factory=client_factory) as (read, write, _):
                async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=120)) as session:
                    await asyncio.wait_for(session.initialize(), 60)
                    yield session
        else:
            env = {**connection.get("env", {}), "NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1"}
            params = StdioServerParameters(command=connection["command"], args=connection.get("args", []),
                                           env=env, cwd=str(workspace))
            with log_path.open("a") as log:
                log_path.chmod(0o600)
                async with stdio_client(params, errlog=log) as (read, write):
                    async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=120)) as session:
                        startup_timeout = 120 if Path(params.command).name == "postgres-mcp" else 60
                        await asyncio.wait_for(session.initialize(), startup_timeout)
                        yield session
    except BaseExceptionGroup as error:
        original: BaseException = error
        while isinstance(original, BaseExceptionGroup) and len(original.exceptions) == 1:
            original = original.exceptions[0]
        if original is error:
            raise
        raise original from error


@dataclass
class PreparedEnvironment:
    service: str
    workspace: Path
    initial_hashes: dict
    provenance: dict
    context: dict
    session: ClientSession
    database_snapshots: object = field(default=None, repr=False)
    rollback_database: object = field(default=None, repr=False)
    notion_snapshots: object = field(default=None, repr=False)


@asynccontextmanager
async def worker_environment(settings: Settings, task_id: str, directory: Path):
    config = environment_config(settings)
    env = {**os.environ, **config, "PYTHONUNBUFFERED": "1",
           "TRACERACE_MCPMARK_ROOT": str(settings.mcpmark_root), "TRACERACE_ENVIRONMENT_PATH": str(settings.environment_path),
           "TRACERACE_MCPMARK_PYTHON": str(settings.mcpmark_python), "TRACERACE_MCPMARK_ENV_FILE": str(settings.mcpmark_env_file)}
    log_path = directory / "environment.log"
    with log_path.open("w") as log:
        log_path.chmod(0o600)
        process = await asyncio.create_subprocess_exec(
            str(settings.mcpmark_python), "-m", "app.environment_worker", "--task-id", task_id,
            "--run-directory", str(directory), cwd=BACKEND_DIR, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log,
        )
        completed = False
        try:
            line = await asyncio.wait_for(process.stdout.readline(), settings.environment_setup_timeout_seconds)
            try:
                descriptor = json.loads(line)
            except (ValueError, UnicodeError):
                raise EnvironmentSetupError("Environment initialization failed; inspect the run's environment.log.") from None
            if descriptor.get("error") or "connection" not in descriptor:
                raise EnvironmentSetupError("Environment initialization failed; inspect the run's environment.log.")
            yield descriptor
            completed = True
        finally:
            # Closing stdin ends only this run's worker. Its finally block exports
            # the database and stops the run's local services, also after errors.
            if process.stdin:
                process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), 100)
            except asyncio.TimeoutError:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 40)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.wait()
            if completed and process.returncode != 0:
                raise EnvironmentSetupError("Environment finalization failed; inspect the run's environment.log.")


@asynccontextmanager
async def prepare_environment(settings: Settings, task_id: str, directory: Path, attachments: list[Attachment] | None = None, *, restored_workspace=False, checkpoint_replay=False):
    attachments = attachments or []
    workspace = directory / "workspace"
    legacy = task_id == TASK_ID
    environment_only = task_id == ENVIRONMENT_ID
    task = None if legacy or environment_only else get_task(settings, task_id)
    service = task.service if task else "filesystem"
    if restored_workspace:
        provenance = {"taskId": task_id, "service": service, "source": "saved-checkpoint"}
    elif environment_only:
        provenance = {"taskId": task_id, "service": service, "mode": "environment"}
    elif legacy:
        provenance = ({"taskId": task_id, "source": "user-attachments"} if attachments
                      else MCPMarkTask(settings).provenance())
    else:
        provenance = {
            "taskId": task_id, "service": service, "sourceDirectory": str(task.path),
            "descriptionSha256": hashlib.sha256(task.description.encode()).hexdigest(),
        }
    context = {"service": service, "taskId": task_id, "workspace": str(workspace)}
    if attachments:
        context["uploadedFiles"] = [item.name for item in attachments]
    if service == "filesystem":
        if restored_workspace:
            if not workspace.is_dir():
                raise EnvironmentSetupError("Restored workspace is missing")
        elif environment_only or (legacy and attachments):
            workspace.mkdir()
        elif legacy:
            await asyncio.to_thread(MCPMarkTask(settings).prepare, workspace)
        else:
            await asyncio.to_thread(copy_fixture, settings, task, workspace)
        if not restored_workspace:
            await asyncio.to_thread(copy_attachments, settings, attachments, workspace)
        initial = await asyncio.to_thread(file_hashes, workspace)
        async with filesystem_session(settings.filesystem_server, workspace) as session:
            yield PreparedEnvironment(service, workspace, initial, provenance, context, session)
    else:
        if restored_workspace:
            raise EnvironmentSetupError("This environment does not support filesystem restore")
        workspace.mkdir()
        await asyncio.to_thread(copy_attachments, settings, attachments, workspace)
        if service == "playwright":
            async with mcp_session(browser_connection(settings, workspace), workspace, directory / "mcp.log") as session:
                yield PreparedEnvironment(service, workspace, file_hashes(workspace), provenance, context, session)
        else:
            async with worker_environment(settings, task_id, directory) as descriptor:
                context.update(descriptor["context"])
                async with AsyncExitStack() as sessions:
                    async def connect():
                        return await sessions.enter_async_context(mcp_session(descriptor["connection"], workspace, directory / "mcp.log"))
                    prepared = PreparedEnvironment(service, workspace, file_hashes(workspace), provenance, context, await connect())
                    if service == "postgres":
                        from app.postgres_checkpoints import PostgresSnapshots
                        prepared.database_snapshots = PostgresSnapshots(directory,
                            uri=descriptor["connection"]["env"]["DATABASE_URI"],
                            binaries=settings.environment_path / "postgres/bin")

                        async def rollback_database(checkpoint_id):
                            await sessions.aclose()
                            await asyncio.to_thread(prepared.database_snapshots.rollback, checkpoint_id)
                            prepared.session = await connect()

                        prepared.rollback_database = rollback_database
                    if service == "notion" and checkpoint_replay:
                        from app.notion_checkpoints import NotionSnapshots
                        from urllib.parse import urlsplit
                        from uuid import UUID
                        root_id = str(UUID(urlsplit(context["duplicated_initial_state_url"]).path.rstrip("/")[-32:]))
                        headers = json.loads(descriptor["connection"]["env"]["OPENAPI_MCP_HEADERS"])
                        snapshots = NotionSnapshots(directory, root_id=root_id,
                            token=headers["Authorization"].removeprefix("Bearer "), session=prepared.session)
                        context["checkpoint_policy"] = (
                            "Kev rollback is limited to reversible writes inside this task page. "
                            "Do not delete existing database fields, change their types, replace hosted files, "
                            "write comments or synced blocks, or archive the task root. "
                            "Only the last child of an ordinary page/block can be archived; "
                            "database rows may be archived regardless of query order. "
                            "Unsupported writes return a tool error before dispatch."
                        )
                        sessions.push_async_callback(snapshots.close)
                        prepared.notion_snapshots = snapshots
                        prepared.session = snapshots
                    yield prepared
