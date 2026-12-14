"""Isolated MCPMark state setup worker. Stdout is a private parent/worker protocol."""

import argparse
import importlib
import json
import os
import pwd
import secrets
import shutil
import signal
import socket
import subprocess
import sys
from contextlib import redirect_stdout
from pathlib import Path

import httpx

from app.config import BACKEND_DIR, Settings
from app.environments import browser_connection, browser_executable
from app.tasks.catalog import get_task


def import_class(name):
    module, _, cls = name.rpartition(".")
    return getattr(importlib.import_module(module), cls)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def postgres_os_user():
    # PostgreSQL refuses root. Use the existing unprivileged account for this
    # run's database processes, without creating users or changing system files.
    if os.geteuid() == 0:
        account = pwd.getpwnam("nobody")
        return {"user": account.pw_uid, "group": account.pw_gid, "extra_groups": []}
    return {}


def local_postgres(settings, directory):
    binary = settings.environment_path / "postgres/bin"
    cluster = directory / "postgres"
    if cluster.exists():
        raise RuntimeError("Refusing to reuse an existing PostgreSQL run directory")
    cluster.mkdir(mode=0o700)
    user = postgres_os_user()
    if user:
        directory.chmod(0o711)
        directory.parent.chmod(directory.parent.stat().st_mode | 0o111)
        os.chown(cluster, user["user"], user["group"])
    password = secrets.token_urlsafe(24)
    password_file = cluster / "initial-password"
    password_file.write_text(password)
    password_file.chmod(0o600)
    if user:
        os.chown(password_file, user["user"], user["group"])
    # initdb requires an empty data directory; its password file lives alongside it.
    password_path = directory / "postgres-password"
    password_file.rename(password_path)
    try:
        subprocess.run([str(binary / "initdb"), "-D", str(cluster), "-U", "postgres", "-A", "scram-sha-256",
                        "--pwfile", str(password_path), "--no-locale", "-E", "UTF8"],
                       check=True, stdout=sys.stderr, stderr=sys.stderr, **user)
    finally:
        password_path.unlink(missing_ok=True)
    port = free_port()
    with (cluster / "postgresql.conf").open("a") as configuration:
        configuration.write(f"\nlisten_addresses = '127.0.0.1'\nport = {port}\nunix_socket_directories = ''\n")
    subprocess.run([str(binary / "pg_ctl"), "-D", str(cluster), "-l", str(cluster / "server.log"), "-w", "start"],
                   check=True, stdout=sys.stderr, stderr=sys.stderr, **user)
    return {"host": "127.0.0.1", "port": port, "username": "postgres", "password": password}, cluster


def postgres_manager(settings, definition, config):
    from src.mcp_services.postgres.postgres_state_manager import PostgresStateManager

    class TaskPostgres(PostgresStateManager):
        def _setup_database(self):
            # The upstream constructor loads five templates. Only load the one
            # needed by this task, and never reuse another run's database cluster.
            name = definition.category
            if name not in {"employees", "chinook", "dvdrental", "sports", "lego"}:
                return
            backup = settings.environment_path / "postgres-backups" / f"{name}.backup"
            backup.parent.mkdir(parents=True, exist_ok=True)
            if not backup.exists():
                response = httpx.get(f"https://storage.mcpmark.ai/postgres/{name}.backup", follow_redirects=True, timeout=180)
                response.raise_for_status()
                if not response.content.startswith(b"PGDMP"):
                    raise ValueError("Invalid PostgreSQL backup")
                partial = backup.with_suffix(".partial")
                partial.write_bytes(response.content)
                partial.replace(backup)
            self._create_empty_database(name)
            subprocess.run([
                "pg_restore", "--no-owner", "--no-privileges", "--exit-on-error", "-h", self.host,
                "-p", str(self.port), "-U", self.username, "-d", name, str(backup),
            ], env={**os.environ, "PGPASSWORD": self.password}, check=True, stdout=sys.stderr, stderr=sys.stderr)

    return TaskPostgres(**config)


def setup_remote_manager(settings, definition, directory, run_id):
    service = definition.service
    env = os.environ
    if service == "github":
        from src.mcp_services.github.github_state_manager import GitHubStateManager
        return GitHubStateManager(
            github_token=[s.strip() for s in env["GITHUB_TOKENS"].split(",") if s.strip()],
            eval_org=env["GITHUB_EVAL_ORG"], templates_root=str(settings.environment_path / "github-templates"),
        )
    if service == "notion":
        from src.mcp_services.notion.notion_state_manager import NotionStateManager
        # The upstream manager expects this file in cwd. Keep it outside the
        # model's filesystem workspace and never put its content in trace events.
        state = directory / "notion_state.json"
        shutil.copyfile(env["NOTION_STATE_PATH"], state)
        state.chmod(0o600)
        os.chdir(directory)

        class RunNotion(NotionStateManager):
            def _ensure_browser(self):
                from playwright.sync_api import sync_playwright
                if self._playwright is None:
                    self._playwright = sync_playwright().start()
                if self._browser is None:
                    self._browser = self._playwright.chromium.launch(
                        executable_path=str(browser_executable(settings)), headless=True,
                    )
                if self._context is None:
                    self._context = self._browser.new_context(storage_state=str(self.state_file), locale="en-US")
                return self._browser, self._context

            def _duplicate_current_initial_state(self, page, *args, **kwargs):
                from src.mcp_services.notion.notion_state_manager import PAGE_MENU_BUTTON_SELECTOR

                # A fresh Notion session can render its page body before the
                # workspace chrome is ready. Use the task's duplication timeout
                # for this first load instead of upstream's fixed 30 seconds.
                page.wait_for_selector(
                    PAGE_MENU_BUTTON_SELECTOR, state="visible",
                    timeout=kwargs.get("wait_timeout", 180_000),
                )
                return super()._duplicate_current_initial_state(page, *args, **kwargs)

            # Upstream purges old hub pages before setup. Only create our run's
            # copy; do not remove unrelated runs or source-hub pages.
            def _cleanup_eval_hub_orphans(self):
                pass

            def _cleanup_source_hub_orphans(self, exclude_page_ids=None):
                return 0

            def _cleanup_orphan_duplicate(self, *args, **kwargs):
                pass

        return RunNotion(
            source_notion_key=env["SOURCE_NOTION_API_KEY"], eval_notion_key=env["EVAL_NOTION_API_KEY"],
            eval_parent_page_title=env["EVAL_PARENT_PAGE_TITLE"],
            source_parent_page_title=env.get("SOURCE_PARENT_PAGE_TITLE", "MCPMark Source Hub"),
            browser="chromium", headless=True,
        )
    if service == "insforge":
        from src.mcp_services.insforge.insforge_state_manager import InsforgeStateManager
        return InsforgeStateManager(api_key=env["INSFORGE_API_KEY"], backend_url=env["INSFORGE_BACKEND_URL"])
    if service == "supabase":
        from src.mcp_services.supabase.supabase_state_manager import SupabaseStateManager
        return SupabaseStateManager(
            api_url=env["SUPABASE_API_URL"], api_key=env["SUPABASE_API_KEY"],
            postgres_host=env["SUPABASE_DB_HOST"], postgres_port=int(env.get("SUPABASE_DB_PORT", "54322")),
            postgres_user=env.get("SUPABASE_DB_USER", "postgres"), postgres_password=env["SUPABASE_DB_PASSWORD"],
            postgres_database=env.get("SUPABASE_DB_NAME", "postgres"),
        )
    if service == "playwright_webarena":
        from src.mcp_services.playwright_webarena.playwright_state_manager import PlaywrightStateManager

        class RunWebArena(PlaywrightStateManager):
            def __init__(self):
                config = dict(PlaywrightStateManager.CATEGORY_CONFIGS[definition.category])
                config["container_name"] = f"tracerace-{run_id[:12]}"
                config["host_port"] = free_port()
                super().__init__(docker_image_name=config["image_name"], docker_container_name=config["container_name"],
                                 host_port=config["host_port"])
                self.CATEGORY_CONFIGS = {definition.category: config}

            def _run_cmd(self, args, *, check=False):
                if args[:2] == ["docker", "run"] and "-p" in args:
                    args = list(args)
                    index = args.index("-p") + 1
                    args[index] = "127.0.0.1:" + args[index]
                return super()._run_cmd(args, check=check)

            def _wait_until_ready(self):
                # Upstream keys this setup by fixed container name; ours is
                # unique per run. Configure Magento before the readiness check.
                if definition.category == "shopping":
                    self._configure_shopping_post_start()
                if definition.category == "shopping_admin":
                    self._configure_shopping_admin_post_start()
                return super()._wait_until_ready()

        return RunWebArena()
    raise ValueError(f"No initializer for {service}")


def mcp_connection(service, config, settings, workspace):
    npm = BACKEND_DIR / "mcp/node_modules"
    if service == "postgres":
        return {"command": str(settings.mcpmark_python.parent / "postgres-mcp"),
                "args": ["--access-mode=unrestricted"], "env": {"DATABASE_URI": config["database_url"]}}
    if service == "github":
        return {"url": "https://api.githubcopilot.com/mcp/", "headers": {
            "Authorization": "Bearer " + config["github_token"], "User-Agent": "TraceRace/0.1",
        }}
    if service == "notion":
        # MCP's stdio launcher does not inherit proxy variables. Pass the
        # server's routing configuration so Node can reach the same Notion API
        # as the Python state manager.
        proxy_env = {name: os.environ[name] for name in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
        ) if os.environ.get(name)}
        return {"command": "node", "args": [str(npm / "@notionhq/notion-mcp-server/bin/cli.mjs")], "env": {
            **proxy_env,
            "OPENAPI_MCP_HEADERS": json.dumps({"Authorization": "Bearer " + os.environ["EVAL_NOTION_API_KEY"], "Notion-Version": "2022-06-28"}),
        }}
    if service == "supabase":
        key = os.environ["SUPABASE_API_KEY"]
        return {"url": os.environ["SUPABASE_API_URL"].rstrip("/") + "/mcp", "headers": {"apikey": key, "Authorization": "Bearer " + key}}
    if service == "insforge":
        return {"command": "npx", "args": ["--yes", "@insforge/mcp@1.2.11"], "env": {
            "API_KEY": os.environ["INSFORGE_API_KEY"], "API_BASE_URL": os.environ["INSFORGE_BACKEND_URL"],
        }}
    if service == "playwright_webarena":
        return browser_connection(settings, workspace)
    raise ValueError(service)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--run-directory", type=Path, required=True)
    args = parser.parse_args()
    settings = Settings()
    definition = get_task(settings, args.task_id)
    directory = args.run_directory / "environment"
    directory.mkdir(mode=0o700)
    workspace = args.run_directory / "workspace"
    workspace.mkdir(exist_ok=True)
    sys.path.insert(0, str(settings.mcpmark_root))
    os.environ["PATH"] = str(settings.environment_path / "postgres/bin") + os.pathsep + os.environ["PATH"]
    os.environ.setdefault("PGCONNECT_TIMEOUT", "10")
    for key in ("NO_PROXY", "no_proxy"):
        os.environ[key] = ",".join(filter(None, [os.environ.get(key), "localhost", "127.0.0.1"]))
    protocol = sys.stdout
    manager = task = cluster = None
    def terminate(*_):
        raise InterruptedError("Environment worker terminated")
    signal.signal(signal.SIGTERM, terminate)
    try:
        with redirect_stdout(sys.stderr):
            from src.services import SERVICES
            manager_class = import_class(SERVICES[definition.service]["components"]["task_manager"])
            task_manager = manager_class(tasks_root=settings.mcpmark_root / "tasks", task_suite=definition.suite)
            task = task_manager._create_task_from_files(definition.category, {
                "task_id": definition.slug, "instruction_path": definition.path / "description.md",
                "verification_path": definition.path / "verify.py",
            })
            if definition.service == "postgres":
                cluster = directory / "postgres"
                config, _ = local_postgres(settings, directory)
                manager = postgres_manager(settings, definition, config)
            else:
                manager = setup_remote_manager(settings, definition, directory, args.run_directory.name)
            if not manager.set_up(task):
                raise RuntimeError("MCPMark task initialization failed; inspect environment.log")
            config = manager.get_service_config_for_agent() if definition.service != "notion" else {}
            connection = mcp_connection(definition.service, config, settings, workspace)
            public = {"service": definition.service, "taskId": definition.id}
            for name in ("repository_url", "duplicated_initial_state_url", "base_url", "database_name"):
                value = getattr(task, name, None)
                if value:
                    public[name] = value
            (args.run_directory / "environment.json").write_text(json.dumps(public, indent=2) + "\n")
        protocol.write(json.dumps({"connection": connection, "context": public}) + "\n")
        protocol.flush()
        sys.stdin.readline()
    except Exception:
        import traceback
        traceback.print_exc(file=sys.stderr)
        protocol.write(json.dumps({"error": "MCPMark environment setup failed; inspect environment.log"}) + "\n")
        protocol.flush()
        return 1
    finally:
        with redirect_stdout(sys.stderr):
            if cluster is not None:
                try:
                    if manager is not None and getattr(task, "database_name", None):
                        with (workspace / "database.sql").open("w") as output:
                            subprocess.run(["pg_dump", "-h", manager.host, "-p", str(manager.port), "-U", manager.username,
                                            task.database_name], stdout=output, stderr=sys.stderr, timeout=60, check=True,
                                           env={**os.environ, "PGPASSWORD": manager.password})
                finally:
                    subprocess.run(["pg_ctl", "-D", str(cluster), "-w", "-m", "fast", "stop"],
                                   stdout=sys.stderr, stderr=sys.stderr, timeout=30, **postgres_os_user())
            if manager is not None and definition.service == "playwright_webarena":
                manager.clean_up(task)
            if manager is not None and hasattr(manager, "close"):
                manager.close()
            # Remote test repositories/pages/schemas remain inspectable. Do not
            # run upstream cleanup routines that may delete shared test resources.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
