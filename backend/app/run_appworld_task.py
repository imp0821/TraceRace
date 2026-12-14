"""Run one AppWorld task with the local student, independently of the web demo."""

import argparse
import asyncio
import json
import os
import re
import time
import traceback
from pathlib import Path
from uuid import uuid4

import httpx

from app.config import BACKEND_DIR, DEFAULT_APPWORLD_ROOT, Settings
from app.planner import parse_plan
from app.services.appworld import appworld_session, unpack_result
from app.services.models import LocalModels


def write_json(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def schema_summary(schema: dict) -> object:
    """Expose public return fields to the planner without repeating full schemas."""
    if "properties" in schema:
        return {name: schema_summary(value) for name, value in schema["properties"].items()}
    if "items" in schema:
        return [schema_summary(schema["items"])]
    if "anyOf" in schema:
        return [schema_summary(value) for value in schema["anyOf"]]
    return schema.get("type", "any")


def planning_tool(tool) -> dict:
    success = next((schema for schema in (tool.outputSchema or {}).get("anyOf", [])
                    if schema.get("title") == "Success Response"), {})
    return {
        "name": tool.name, "description": tool.description,
        "requiredParameters": {
            name: schema_summary(tool.inputSchema["properties"][name])
            for name in tool.inputSchema.get("required", [])
        },
        "returns": schema_summary(success),
    }


def parse_appworld_plan(response: dict, tool_names: set[str]):
    choice = response["choices"][0]
    if choice.get("finish_reason") != "stop":
        raise ValueError("Planner did not finish its JSON output")
    content = choice["message"].get("content") or ""
    data = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip()))
    names = data.pop("toolNames", None)
    if not isinstance(names, list) or not names or any(not isinstance(name, str) for name in names):
        raise ValueError("Planner must select toolNames from the public tool catalog")
    unknown = set(names) - tool_names
    if unknown:
        raise ValueError(f"Planner selected unknown tools: {sorted(unknown)}")
    if "supervisor__complete_task" not in names:
        raise ValueError("Plan must include the AppWorld completion tool")
    plan_response = {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(data)}}]}
    return parse_plan(plan_response), list(dict.fromkeys(names))


class SmokeRun:
    def __init__(self, args):
        self.args = args
        self.id = str(uuid4())
        self.directory = BACKEND_DIR / "data/appworld-runs" / self.id
        self.directory.mkdir(parents=True)
        self.started = time.monotonic()
        self.messages: list[dict] = []
        self.result = {
            "id": self.id, "taskId": args.task_id, "studentModel": args.student,
            "status": "running", "completedSubtasks": [], "toolCalls": 0,
            "toolErrors": 0, "modelCalls": 0, "usage": {}, "evaluation": None,
            "artifacts": str(self.directory),
        }

    def event(self, kind: str, **payload) -> None:
        event = {"type": kind, "elapsedSeconds": round(time.monotonic() - self.started, 3), **payload}
        with (self.directory / "trace.jsonl").open("a") as file:
            file.write(json.dumps(event, ensure_ascii=False) + "\n")
        write_json(self.directory / "messages.json", self.messages)

    async def infer(self, models: LocalModels, messages: list[dict], tools=None, step_id=None):
        self.event("MODEL_REQUESTED", stepId=step_id, messages=messages)
        response = await models.student(self.args.student, messages, tools=tools)
        self.result["modelCalls"] += 1
        for name, value in response.get("usage", {}).items():
            if isinstance(value, int):
                self.result["usage"][name] = self.result["usage"].get(name, 0) + value
        self.event("MODEL_RETURNED", stepId=step_id, response=response)
        if response["choices"][0].get("finish_reason") == "length":
            raise RuntimeError("Model output was truncated by the token budget")
        return response

    async def execute(self, world, api_url: str, specs: dict) -> None:
        async with httpx.AsyncClient(timeout=60, trust_env=False) as client:
            models = LocalModels(Settings(), client)
            async with appworld_session(
                self.args.root, api_url, self.args.apps, self.directory / "mcp.log",
            ) as session:
                catalog = (await session.list_tools()).tools
                catalog_by_name = {tool.name: tool for tool in catalog}
                write_json(self.directory / "tool-catalog.json", [tool.model_dump(mode="json") for tool in catalog])
                planning_messages = [
                    {"role": "system", "content": (
                        "Plan the user's AppWorld task as sequential subtasks using the public tool catalog. "
                        "Choose only the tools needed, including any needed authentication and lookups. "
                        "Match requested information to the documented return fields, not just tool names. "
                        "Plan how to obtain every required argument: access tokens come from app login; "
                        "account passwords come from the supervisor's account-password tool. "
                        "Return only JSON with toolNames (a list of exact catalog names) and subtasks "
                        '(a list of {"id":"S1","title":"...","instruction":"...","dependsOn":[]}). '
                        "Use consecutive IDs; each later step depends only on its predecessor. "
                        "Choose the number of subtasks needed; do not add unnecessary stages. "
                        "Instructions must be plain strings. Preserve the user's request exactly. "
                        "Unknown identifiers, credentials and answers must come from actual tool responses, not guesses. "
                        "Plan to call supervisor__complete_task with the concise answer in the final subtask. "
                        "toolNames must include EVERY tool used in the plan, including supervisor__complete_task. "
                        "Only plan now; do not execute or answer the question."
                    )},
                    {"role": "user", "content": json.dumps({
                        "tools": [planning_tool(tool) for tool in catalog],
                        "supervisor": specs["supervisor"], "task": specs["instruction"],
                    }, ensure_ascii=False)},
                ]
                print("Planning with the local student...", flush=True)
                response = await self.infer(models, planning_messages)
                write_json(self.directory / "planning-draft.json", response)
                # Reduce the catalog before final planning. Derive authentication
                # dependencies from required parameters; do not manufacture steps.
                draft = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "",
                                          response["choices"][0]["message"]["content"].strip()))
                candidates = set(draft["toolNames"])
                if candidates - set(catalog_by_name):
                    raise ValueError("Tool discovery returned names outside the public catalog")
                candidates.add("supervisor__complete_task")
                for name in list(candidates):
                    if "access_token" in catalog_by_name[name].inputSchema.get("required", []):
                        login = name.split("__", 1)[0] + "__login"
                        if login in catalog_by_name:
                            candidates.update([login, "supervisor__show_account_passwords"])
                planning_messages = [
                    planning_messages[0],
                    {"role": "user", "content": (
                        "Create the final executable plan using the following narrowed public tool documentation. "
                        "Check every required parameter: no credentials or access tokens are provided yet. "
                        "Authentication MUST happen BEFORE the first API that requires access_token. "
                        "Retrieve the app's password using "
                        "supervisor__show_account_passwords, then call that app's login API with the "
                        "supervisor email and the retrieved password. Never use placeholder tokens. "
                        "Check that the documented return fields supply the requested answer: "
                        "a boolean indicates yes/no and cannot provide a count. "
                        "Omit tools unrelated to the user's question. "
                        "Include every needed tool in toolNames. Submit the answer with supervisor__complete_task "
                        "in the final step. Return JSON, choosing the number of steps yourself.\n"
                        + json.dumps({
                            "tools": [{
                                "name": name, "description": catalog_by_name[name].description,
                                "parameters": catalog_by_name[name].inputSchema,
                                "returns": planning_tool(catalog_by_name[name])["returns"],
                            } for name in sorted(candidates)],
                            "supervisor": specs["supervisor"], "task": specs["instruction"],
                        }, ensure_ascii=False)
                    )},
                ]
                response = await self.infer(models, planning_messages)
                write_json(self.directory / "planning-response.json", response)
                plan, selected_names = parse_appworld_plan(response, set(catalog_by_name))
                write_json(self.directory / "plan.json", {
                    **plan.model_dump(by_alias=True), "toolNames": selected_names,
                })
                self.result["subtaskCount"] = len(plan.subtasks)
                self.event("WORKFLOW_READY", plan=plan.model_dump(by_alias=True), toolNames=selected_names)
                tools = [{"type": "function", "function": {
                    "name": name, "description": catalog_by_name[name].description,
                    "parameters": catalog_by_name[name].inputSchema,
                }} for name in selected_names]
                write_json(self.directory / "selected-tools.json", tools)
                for step in plan.subtasks:
                    print(f"  {step.id}: {step.title}", flush=True)
                self.messages = [
                    {"role": "system", "content": (
                        "Execute the assigned AppWorld subtask using real tools. All subtasks share one world "
                        "and the full conversation, so reuse prior results, IDs and access tokens. "
                        "Read tool results carefully and never invent credentials, IDs, counts or success. "
                        "Use only the provided tool schemas, supplying required arguments from observed results. "
                        "If a prerequisite is missing, perform its tool calls as part of the current subtask. "
                        "For missing access tokens, get the app password with supervisor__show_account_passwords "
                        "and log in using the supervisor email. Never request simulated account credentials from the user. "
                        "Tool messages with isError=true are failures: correct the cause before continuing. "
                        "Stay within the current subtask; return a brief factual answer when it is done. "
                        "Only in the final subtask, call supervisor__complete_task with the actual concise answer "
                        "and status success once the entire task is done. Do not end with a promise to call tools."
                    )},
                    {"role": "user", "content": json.dumps({
                        "task": specs["instruction"], "supervisor": specs["supervisor"],
                        "plan": plan.model_dump(by_alias=True),
                    }, ensure_ascii=False)},
                ]
                for index, step in enumerate(plan.subtasks):
                    step_started = time.monotonic()
                    self.messages.append({"role": "user", "content": (
                        f"Execute {step.id}: {step.title}\n{step.instruction}\n"
                        f"This is subtask {index + 1} of {len(plan.subtasks)}."
                    )})
                    self.event("SUBTASK_STARTED", stepId=step.id)
                    pending_error = False
                    failed_calls: dict[str, int] = {}
                    for turn in range(self.args.max_turns):
                        response = await self.infer(models, self.messages, tools, step.id)
                        choice = response["choices"][0]
                        message = choice["message"]
                        self.messages.append(message)
                        calls = message.get("tool_calls") or []
                        if not calls:
                            if choice.get("finish_reason") != "stop" or not message.get("content"):
                                raise RuntimeError(f"{step.id}: student did not finish its response")
                            if pending_error:
                                raise RuntimeError(f"{step.id}: student stopped with an unresolved tool error")
                            self.result["completedSubtasks"].append(step.id)
                            self.event("SUBTASK_COMPLETED", stepId=step.id, content=message["content"],
                                       durationSeconds=round(time.monotonic() - step_started, 3))
                            print(f"{step.id} finished: {message['content']}", flush=True)
                            break
                        for call in calls:
                            self.result["toolCalls"] += 1
                            if self.result["toolCalls"] > self.args.max_tool_calls:
                                raise RuntimeError("Tool call budget exhausted")
                            name = call["function"]["name"]
                            self.event("TOOL_CALLED", stepId=step.id, call=call)
                            print(f"{step.id}: {name}", flush=True)
                            try:
                                arguments = json.loads(call["function"]["arguments"])
                                if name not in selected_names:
                                    raise ValueError("Use only the selected tools with their provided schemas")
                                if name == "supervisor__complete_task" and index != len(plan.subtasks) - 1:
                                    raise ValueError("Only complete the entire task in the final subtask")
                                result = await session.call_tool(name, arguments)
                                raw = result.model_dump(mode="json", by_alias=True, exclude_none=True)
                                payload, is_error = unpack_result(raw, catalog_by_name[name].outputSchema)
                            except (ValueError, TypeError) as error:
                                raw = {"isError": True, "content": [{"type": "text", "text": str(error)}]}
                                payload, is_error = unpack_result(raw)
                            self.event("TOOL_RETURNED", stepId=step.id, name=name, isError=is_error, result=raw)
                            self.messages.append({
                                "role": "tool", "tool_call_id": call["id"],
                                "content": json.dumps({"isError": is_error, "response": payload}, ensure_ascii=False),
                            })
                            pending_error = is_error
                            if is_error:
                                self.result["toolErrors"] += 1
                                signature = name + call["function"]["arguments"]
                                failed_calls[signature] = failed_calls.get(signature, 0) + 1
                                if failed_calls[signature] >= 3:
                                    raise RuntimeError(f"{step.id}: identical tool call failed three times")
                            else:
                                failed_calls.clear()
                    else:
                        raise RuntimeError(f"{step.id}: model turn budget exhausted")
                # This inspection is harness work, not a student-generated tool call.
                raw = (await session.call_tool("supervisor__show_active_task", {})).model_dump(mode="json", by_alias=True)
                active_task, is_error = unpack_result(raw, catalog_by_name["supervisor__show_active_task"].outputSchema)
                self.event("TASK_STATE_INSPECTED", result=raw, isError=is_error)
                self.result["activeTask"] = active_task
                self.result["taskCompleted"] = world.task_completed()
                if is_error or not self.result["taskCompleted"] or active_task.get("status") != "success":
                    raise RuntimeError("Student ended without marking the AppWorld task successful")
                self.result["status"] = "completed"

    def run(self) -> int:
        os.environ["APPWORLD_ROOT"] = str(self.args.root)
        os.environ["APPWORLD_CACHE"] = str(BACKEND_DIR / "data/appworld-cache")
        for key in ("NO_PROXY", "no_proxy"):
            os.environ[key] = ",".join(filter(None, [os.environ.get(key, ""), "localhost", "127.0.0.1", "0.0.0.0"]))
        print(f"Run: {self.id}\nArtifacts: {self.directory}", flush=True)
        try:
            from appworld import AppWorld
            from appworld.environment import AppWorldServers

            specs = json.loads((self.args.root / "data/tasks" / self.args.task_id / "specs.json").read_text())
            # Public instruction/profile only. No oracle solution or answer is supplied to the student.
            write_json(self.directory / "task.json", specs)
            servers = AppWorldServers(
                experiment_name=f"tracerace/{self.id}", remote_apis_port="{port}",
                remote_environment_port="{port}", timeout=45,
            )
            try:
                servers.start()
                with AppWorld(task_id=self.args.task_id, load_ground_truth=self.args.evaluate, **servers.defaults) as world:
                    self.result["worldOutputDirectory"] = world.output_directory
                    try:
                        async def bounded_execution():
                            async with asyncio.timeout(self.args.timeout):
                                await self.execute(world, servers.defaults["remote_apis_url"], specs)
                        asyncio.run(bounded_execution())
                    finally:
                        world.save()
                    if self.args.evaluate:
                        # A single post-run check; never fed back into model planning/execution.
                        evaluation = world.evaluate().to_dict()
                        write_json(self.directory / "evaluation.json", evaluation)
                        self.result["evaluation"] = {"success": evaluation["success"], "numTests": evaluation["num_tests"]}
            finally:
                servers.stop()
        except Exception as error:
            self.result["status"] = "failed"
            (self.directory / "error.log").write_text(traceback.format_exc())
            while isinstance(error, BaseExceptionGroup) and len(error.exceptions) == 1:
                error = error.exceptions[0]
            self.result["error"] = str(error)
            self.event("RUN_FAILED", error=str(error))
        finally:
            self.result["elapsedSeconds"] = round(time.monotonic() - self.started, 3)
            write_json(self.directory / "messages.json", self.messages)
            write_json(self.directory / "result.json", self.result)
        print(json.dumps(self.result, ensure_ascii=False, indent=2), flush=True)
        evaluation_passed = (self.result["evaluation"] or {}).get("success", True)
        return 0 if self.result["status"] == "completed" and evaluation_passed else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_APPWORLD_ROOT)
    parser.add_argument("--task-id", default="6bdbc26_1")
    parser.add_argument("--apps", nargs="+", default=["spotify"])
    parser.add_argument("--student", choices=["qwen3-4b", "qwen3-8b"], default="qwen3-4b")
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--max-turns", type=int, default=20)
    parser.add_argument("--max-tool-calls", type=int, default=64)
    parser.add_argument("--evaluate", action="store_true", help="Check this one task after execution; never feeds oracle data to the model")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", args.task_id):
        parser.error("task-id must be an AppWorld task identifier")
    args.root = args.root.resolve()
    args.apps = list(dict.fromkeys(["supervisor", *args.apps]))
    return SmokeRun(args).run()


if __name__ == "__main__":
    raise SystemExit(main())
