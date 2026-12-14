"""Run the supported task through the real backend HTTP API."""

import argparse
import json
import time
from uuid import uuid4
from pathlib import Path

import httpx

from app.tasks.mcpmark import TASK_ID, MCPMarkTask
from app.tasks.catalog import AUTO_TASK_ID, ENVIRONMENT_ID, get_task
from app.benchmarks.toolsandbox import ENVIRONMENT_ID as TOOLSANDBOX_ENVIRONMENT_ID
from app.benchmarks.appworld import ENVIRONMENT_ID as APPWORLD_ENVIRONMENT_ID
from app.config import Settings


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-url", default="http://127.0.0.1:8000")
    parser.add_argument("--student", choices=["qwen3-4b", "qwen3-8b"], default="qwen3-4b")
    parser.add_argument("--timeout", type=int, default=1860)
    parser.add_argument("--task-id", default=ENVIRONMENT_ID, help="Environment ID for free-form input, or an explicit catalog task ID")
    parser.add_argument("--prompt-file", type=Path)
    args = parser.parse_args()
    if not args.prompt_file and args.task_id in {AUTO_TASK_ID, ENVIRONMENT_ID, TOOLSANDBOX_ENVIRONMENT_ID, APPWORLD_ENVIRONMENT_ID}:
        parser.error("Environment runs require --prompt-file; use an explicit task ID to run a catalog task")
    settings = Settings()
    with httpx.Client(base_url=args.api_url, timeout=15, trust_env=False) as client:
        if args.prompt_file:
            prompt = args.prompt_file.read_text()
        elif args.task_id.startswith("toolsandbox/"):
            catalog = client.get("/api/tasks", params={"benchmark": "toolsandbox"})
            catalog.raise_for_status()
            task = next((task for task in catalog.json() if task["id"] == args.task_id), None)
            if task is None:
                parser.error("Unknown ToolSandbox task ID")
            prompt = task["description"]
        else:
            prompt = (MCPMarkTask(settings).description if args.task_id in {AUTO_TASK_ID, TASK_ID} else
                      get_task(settings, args.task_id).description)
        created = client.post("/api/runs", json={
            "requestId": str(uuid4()), "taskId": args.task_id, "prompt": prompt,
            "config": {"studentModel": args.student},
        })
        if created.is_error:
            print(created.text, flush=True)
        created.raise_for_status()
        run_id = created.json()["id"]
        print(f"Run: {run_id}", flush=True)
        started = client.post(f"/api/runs/{run_id}/start")
        if started.is_error:
            print(started.text, flush=True)
        started.raise_for_status()
        deadline = time.monotonic() + args.timeout
        after = 0
        while time.monotonic() < deadline:
            response = client.get(f"/api/runs/{run_id}/events", params={"after": after})
            response.raise_for_status()
            page = response.json()
            for event in page["events"]:
                payload = event["payload"]
                detail = payload.get("name", payload.get("status", payload.get("turn", "")))
                print(f"{event['sequence']:03d} {event['type']} {detail}", flush=True)
            after = page["nextAfter"]
            response = client.get(f"/api/runs/{run_id}")
            response.raise_for_status()
            run = response.json()
            if run["status"] != "running":
                print(json.dumps(run, ensure_ascii=False, indent=2), flush=True)
                return 0 if run["status"] == "completed" else 1
            time.sleep(1)
    print(f"Client wait timed out; inspect run {run_id} via the API (not cancelled).", flush=True)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
