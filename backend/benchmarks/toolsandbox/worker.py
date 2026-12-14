"""Native ToolSandbox runner. Execute ONLY with this benchmark's virtualenv."""

import argparse
from contextlib import redirect_stdout
import hashlib
import json
from pathlib import Path
import random
import re
import sys
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app.benchmarks.toolsandbox_config import read_config, source_commit, source_digest, write_json
from app.benchmarks.toolsandbox_workflow import COMPLETE, LIMIT_REASONS, SubtaskWorkflow, WorkflowError
from app.benchmarks.toolsandbox_user import SimulatorExitGuard, simulator_messages
from app.checkpoints import NativeSnapshots, public_snapshot
from app.model_transport import student_parameters

RAPID_API_TOOLS = {
    "convert_currency", "search_lat_lon", "search_location_around_lat_lon",
    "search_stock", "search_weather_around_lat_lon",
}
PROTOCOL = sys.stdout


def emit(kind, **fields):
    PROTOCOL.write(json.dumps({"kind": kind, **fields}, ensure_ascii=False) + "\n")
    PROTOCOL.flush()


def event(name, payload):
    emit("event", type=name, payload=payload)


class RunError(Exception):
    pass


def scenarios(config):
    sys.path.insert(0, config["source_root"])
    import numpy as np
    from tool_sandbox.common.tool_discovery import ToolBackend
    from tool_sandbox.scenarios import named_scenarios

    random.seed(config["seed"])
    np.random.seed(config["seed"])
    return named_scenarios(preferred_tool_backend=ToolBackend.DEFAULT)


def public_task(name, scenario):
    from tool_sandbox.common.execution_context import RoleType, set_current_context
    from tool_sandbox.roles.openai_api_agent import OpenAIAPIAgent

    set_current_context(scenario.starting_context)
    visible = OpenAIAPIAgent.filter_messages(OpenAIAPIAgent.get_messages())
    prompts = [m.content for m in visible if m.sender == RoleType.USER and m.recipient == RoleType.AGENT]
    if not prompts:
        raise RunError("missing_initial_user_message")
    tools = OpenAIAPIAgent.get_available_tools()
    external = sorted({tool.__name__ for tool in tools.values()} & RAPID_API_TOOLS)
    return {
        "id": "toolsandbox/" + name, "label": name, "benchmark": "toolsandbox",
        "description": prompts[-1], "categories": [str(c) for c in scenario.categories],
        "tools": list(tools), "externalTools": external,
        "evaluation": "toolsandbox-native",
    }


def provenance(config):
    source = Path(config["source_root"])
    return {"sourceRoot": str(source), "sourceCommit": source_commit(source),
            "sourceDigest": source_digest(source), "seed": config["seed"]}


def build_catalog(home, config):
    tasks = [public_task(name, scenario) for name, scenario in scenarios(config).items()]
    (home / "data").mkdir(exist_ok=True)
    temporary = home / "data/catalog.tmp"
    write_json(temporary, {"schemaVersion": 1, **provenance(config), "tasks": tasks})
    temporary.replace(home / "data/catalog.json")
    emit("catalog", count=len(tasks))


def chat_context(config, prompt):
    """A fresh native world and its tools, without selecting an evaluation task."""
    import numpy as np
    from tool_sandbox.common.execution_context import DatabaseNamespace, ExecutionContext, RoleType, set_current_context
    from tool_sandbox.common.message_conversion import Message
    from tool_sandbox.common.tool_discovery import ToolBackend
    from tool_sandbox.roles.base_role import BaseRole
    from tool_sandbox.scenarios.base_scenarios import named_base_scenarios

    random.seed(config["seed"])
    np.random.seed(config["seed"])
    base = named_base_scenarios(ToolBackend.DEFAULT)["base"].starting_context
    context = ExecutionContext(preferred_tool_backend=ToolBackend.DEFAULT,
                               tool_deny_list=sorted(RAPID_API_TOOLS) if not config["rapid_api_key"] else None)
    context.trace_tool = True
    set_current_context(context)
    # Only native system instructions/console setup; no simulator few-shots.
    context.add_to_database(DatabaseNamespace.SANDBOX, [
        row for row in base.get_database(DatabaseNamespace.SANDBOX, get_all_history_snapshots=True).to_dicts()
        if row["sender"] == RoleType.SYSTEM and row["recipient"] in {RoleType.AGENT, RoleType.EXECUTION_ENVIRONMENT}
    ])
    for namespace in DatabaseNamespace:
        if namespace != DatabaseNamespace.SANDBOX:
            context.update_database(namespace, base.get_database(namespace))
    BaseRole.add_messages([Message(sender=RoleType.USER, recipient=RoleType.AGENT, content=prompt)])
    return context


def play_chat(agent, environment, max_messages):
    """Drive native tool execution until the agent replies to the real user."""
    from tool_sandbox.common.execution_context import DatabaseNamespace, RoleType, get_current_context
    from tool_sandbox.roles.base_role import BaseRole

    for index, message in enumerate(BaseRole.get_messages()):
        if message.sender == RoleType.SYSTEM and message.recipient == RoleType.EXECUTION_ENVIRONMENT:
            environment.respond(ending_index=index)
    initial_index = get_current_context().max_sandbox_message_index
    while get_current_context().max_sandbox_message_index - initial_index < max_messages:
        # Native parallel tool execution can replace the global context.
        recipient = get_current_context().get_database(DatabaseNamespace.SANDBOX)["recipient"][-1]
        if recipient == RoleType.USER:
            return True
        if recipient == RoleType.AGENT:
            agent.respond()
        elif recipient == RoleType.EXECUTION_ENVIRONMENT:
            environment.respond()
        else:
            raise RunError("unexpected_recipient")
    return get_current_context().get_database(DatabaseNamespace.SANDBOX)["recipient"][-1] == RoleType.USER


def run(home, config, request):
    import attrs
    import httpx
    from openai import NOT_GIVEN, OpenAI
    from openai._types import Omit
    from tool_sandbox.common.execution_context import DatabaseNamespace, RoleType, get_current_context, ExecutionContext, set_current_context
    from tool_sandbox.roles.execution_environment import ExecutionEnvironment, respond_to_single_message
    from tool_sandbox.roles.openai_api_agent import OpenAIAPIAgent
    from tool_sandbox.roles.openai_api_user import OpenAIAPIUser

    name = request["task_id"].removeprefix("toolsandbox/")
    environment_only = name == "environment"
    execution_only = request.get("execution_only", False)
    if environment_only:
        chat_context(config, request["prompt"])
        task = {"description": request["prompt"], "categories": []}
    else:
        scenario = scenarios(config).get(name)
        if scenario is None:
            raise RunError("unknown_scenario")
        task = public_task(name, scenario)
        if task["description"].strip() != request["prompt"].strip():
            raise RunError("scenario_prompt_changed")
        if task["description"] != request["prompt"]:
            # Accept copy/paste boundary whitespace while retaining the exact
            # submitted text in the native conversation and model requests.
            import polars as pl
            context = scenario.starting_context
            opening = context.get_database(DatabaseNamespace.SANDBOX)
            if (opening.height != 1 or opening["sender"][0] != RoleType.USER
                    or opening["recipient"][0] != RoleType.AGENT
                    or opening["content"][0] != task["description"]):
                raise RunError("invalid_scenario_opening")
            context.update_database(DatabaseNamespace.SANDBOX,
                                    opening.with_columns(pl.lit(request["prompt"]).alias("content")))
            task = {**task, "description": request["prompt"]}
        if task["externalTools"] and not config["rapid_api_key"]:
            raise RunError("rapid_api_key_missing")
        scenario.max_messages = config["max_messages"]
    resume_state = request.get("resume_state")
    if resume_state:
        if resume_state["sourceDigest"] != provenance(config)["sourceDigest"] or resume_state["seed"] != config["seed"]:
            raise RunError("checkpoint_environment_changed")
        restored = ExecutionContext.from_dict(resume_state["context"])
        set_current_context(restored)
        if not environment_only:
            scenario.starting_context = restored
    artifact_dir = home / "runs" / request["run_id"]
    started = perf_counter()
    counters = {"modelTurns": 0, "userModelTurns": 0, "toolCalls": 0, "toolErrors": 0}
    usage = {role: {k: 0 for k in ("prompt_tokens", "completion_tokens", "total_tokens")}
             for role in ("agent", "user")}
    clients = []
    agent_config = request["agent"]
    local_parameters = student_parameters("local", seed=config["seed"])

    def snapshot(path="checkpoint.json"):
        destination = artifact_dir / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix(".tmp")
        write_json(temporary, get_current_context().to_dict(serialize_console=False))
        temporary.replace(destination)

    class Endpoint:
        def __init__(self, endpoint, role):
            self.role = role
            self.model_name = endpoint["model"]
            self.parameters = endpoint.get("completion_parameters", local_parameters)
            # The SDK requires an api_key even when the configured service uses another header or no auth.
            headers = {"Authorization": Omit(), **endpoint["headers"]} if "headers" in endpoint else {}
            self.openai_client = OpenAI(
                base_url=endpoint["base_url"], api_key=endpoint.get("api_key") or "local",
                default_headers=headers,
                timeout=config["request_timeout_seconds"], max_retries=0,
                http_client=httpx.Client(trust_env=False),
            )
            clients.append(self.openai_client)

        def model_inference(self, openai_messages, openai_tools, *, phase="execution", subtask_id=None):
            if openai_tools is None:
                openai_tools = NOT_GIVEN
            counter = "modelTurns" if self.role == "agent" else "userModelTurns"
            counters[counter] += 1
            metadata = {"role": self.role, "turn": counters[counter], "model": self.model_name,
                        "phase": phase, "subtaskId": subtask_id}
            if self.role == "agent":
                event("MODEL_REQUESTED", {**metadata, "messages": openai_messages,
                                         "tools": [] if openai_tools is NOT_GIVEN else openai_tools})
            else:
                # Simulator system instructions/few-shots are evaluator data, not agent inputs.
                event("USER_MODEL_REQUESTED", metadata)
            response = self.openai_client.chat.completions.create(
                model=self.model_name, messages=openai_messages, tools=openai_tools,
                extra_body=self.parameters,
            )
            if not response.choices:
                raise RunError("invalid_model_response")
            raw = response.model_dump(mode="json")
            if self.role == "agent":
                event("MODEL_RESPONDED", {**metadata, "response": raw})
            for key in usage[self.role]:
                usage[self.role][key] += int((raw.get("usage") or {}).get(key) or 0)
            choice = response.choices[0]
            if phase == "planning":
                # The shared plan parser validates stop reason and retries once.
                return response
            if choice.finish_reason == "length":
                raise RunError("model_output_truncated")
            if choice.finish_reason not in {"stop", "tool_calls"}:
                raise RunError("unexpected_model_stop")
            message = choice.message
            if not message.tool_calls:
                if not isinstance(message.content, str) or not message.content.strip():
                    raise RunError("empty_model_response")
                # The upstream parser distinguishes None from an empty list.
                message.tool_calls = None
            for call in message.tool_calls or []:
                allowed = set() if openai_tools is NOT_GIVEN else {t["function"]["name"] for t in openai_tools}
                if call.function.name not in allowed:
                    raise RunError("invalid_tool_name")
                # Upstream embeds IDs as Python identifiers in its native tool bridge.
                if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]{0,127}", call.id):
                    raise RunError("invalid_tool_call_id")
                try:
                    arguments = json.loads(call.function.arguments)
                except (TypeError, ValueError):
                    raise RunError("invalid_tool_arguments") from None
                if not isinstance(arguments, dict):
                    raise RunError("invalid_tool_arguments")
                if self.role == "agent" and call.function.name != COMPLETE:
                    counters["toolCalls"] += 1
                    if counters["toolCalls"] > request.get("max_tool_calls", 64):
                        raise RunError("tool_call_budget_exhausted")
                if call.function.name != COMPLETE:
                    event("TOOL_CALLED", {**metadata, "call": call.model_dump(mode="json")})
            return response

    class Agent(Endpoint, OpenAIAPIAgent):
        def model_inference(self, openai_messages, openai_tools):
            return workflow.respond(openai_messages, [] if openai_tools is NOT_GIVEN else openai_tools)

        def respond(self, ending_index=None):
            super().respond(ending_index)
            snapshot()

    class User(Endpoint, OpenAIAPIUser):
        def __init__(self, endpoint, role):
            super().__init__(endpoint, role)
            self.exit_guard = SimulatorExitGuard()

        def model_inference(self, openai_messages, openai_tools):
            response = super().model_inference(simulator_messages(openai_messages), openai_tools)
            message = response.choices[0].message
            if not message.tool_calls:
                # Native message indexes advance even in a loop; compare actual
                # world data, excluding conversation history and snapshot indexes.
                world = {str(namespace): get_current_context().get_database(namespace).to_dicts()
                         for namespace in DatabaseNamespace if namespace != DatabaseNamespace.SANDBOX}
                digest = hashlib.sha256(json.dumps(world, sort_keys=True).encode()).hexdigest()
                # OpenAI's user role here is the agent speaking to the simulator.
                agent_text = next((m["content"] for m in reversed(openai_messages) if m["role"] == "user"), "")
                if self.exit_guard.observe(agent_text, message.content, digest):
                    event("USER_SIMULATOR_STOPPED", {"reason": "user_simulator_stalled", "source": "system",
                                                      "repeatedTurns": self.exit_guard.repeated_turns})
                    # Do not append another duplicate or pretend that the model
                    # called end_conversation. The run stops as blocked below.
                    raise RunError("user_simulator_stalled")
            return response

        def respond(self, ending_index=None):
            before = len(self.get_messages())
            super().respond(ending_index)
            for message in self.get_messages()[before:]:
                if message.recipient == RoleType.AGENT:
                    event("USER_MESSAGE", {"content": message.content})
            snapshot()

    class Environment(ExecutionEnvironment):
        def respond(self, ending_index=None):
            if resume_state and ending_index is not None:
                # Rebuild only the console imports. The normal environment path
                # consumes tool_trace from the latest message, which belongs to
                # a completed action in a restored conversation.
                message = self.get_messages(ending_index)[-1]
                if message.sender != RoleType.SYSTEM or message.recipient != RoleType.EXECUTION_ENVIRONMENT:
                    raise RunError("invalid_checkpoint_setup")
                respond_to_single_message(get_current_context().interactive_console, message, self.role_type)
                return
            before = len(self.get_messages())
            super().respond(ending_index)
            outcomes = []
            for message in self.get_messages()[before:]:
                is_error = bool(message.tool_call_exception)
                counters["toolErrors"] += int(is_error)
                event("TOOL_RETURNED", {
                    "role": str(message.recipient), "callId": message.openai_tool_call_id,
                    "subtaskId": workflow.current_id if message.recipient == RoleType.AGENT else None,
                    "name": message.openai_function_name,
                    "result": {"isError": is_error, "content": [{"type": "text", "text": message.content}]},
                    "toolTrace": message.tool_trace,
                })
                if message.recipient == RoleType.AGENT:
                    outcomes.append((message.openai_tool_call_id, is_error))
            snapshot()
            workflow.returned(outcomes)

    agent_parameters = agent_config.get("completion_parameters", local_parameters)
    generation = {key: agent_parameters[key] for key in ("max_tokens", "temperature", "top_p") if key in agent_parameters}
    generation.update(agent_parameters.get("chat_template_kwargs", {}))
    metadata = {
        "benchmark": "toolsandbox", "taskId": request["task_id"], **provenance(config),
        "mode": "environment" if environment_only else "execution" if execution_only else "evaluation",
        "maxMessages": config["max_messages"],
        "agent": {k: agent_config[k] for k in ("base_url", "model")},
        "generation": generation,
        "categories": task["categories"],
    }
    if environment_only:
        metadata["tools"] = sorted(OpenAIAPIAgent.get_available_tools())
        metadata["unavailableTools"] = sorted(RAPID_API_TOOLS) if not config["rapid_api_key"] else []
    else:
        metadata["userSimulator"] = {k: config["user"][k] for k in ("base_url", "model")}
    write_json(artifact_dir / "environment.json", metadata)
    event("ENVIRONMENT_READY", metadata)
    event("USER_MESSAGE", {"content": task["description"], "initial": True})
    agent = Agent(agent_config, "agent")
    native_snapshots = NativeSnapshots(artifact_dir)

    def save_resume(subtask_id, workflow_state):
        workflow_state["userCount"] = sum(m.sender == RoleType.USER for m in
            OpenAIAPIAgent.filter_messages(OpenAIAPIAgent.get_messages()))
        manifest = native_snapshots.capture(subtask_id, {
            "context": get_current_context().to_dict(serialize_console=False), "workflow": workflow_state,
            "sourceDigest": metadata["sourceDigest"], "seed": config["seed"],
        })
        return public_snapshot(manifest)

    workflow = SubtaskWorkflow(
        lambda messages, tools, **kwargs: Endpoint.model_inference(agent, messages, tools, **kwargs),
        event, artifact_dir, snapshot, request.get("max_agent_turns", 20), save_resume=save_resume,
    )
    if resume_state:
        workflow.restore(resume_state["workflow"])
        restored_manifest = native_snapshots.capture(request["resume_from"]["subtaskId"], resume_state)
        event("SNAPSHOT_RESTORED", {"sourceRunId": request["resume_from"]["runId"],
            "subtaskId": request["resume_from"]["subtaskId"], "snapshot": public_snapshot(restored_manifest),
            "completedSubtasks": [s["subtaskId"] for s in workflow.completed]})
    try:
        if environment_only:
            replied = play_chat(agent, Environment(), config["max_messages"])
            if not replied:
                workflow.finish_exhausted("message_limit")
            snapshot()
            answers = [m.content for m in OpenAIAPIAgent.filter_messages(OpenAIAPIAgent.get_messages())
                       if m.sender == RoleType.AGENT and m.recipient == RoleType.USER]
            return {
                **metadata, "status": "completed" if replied and workflow.finished else "blocked" if replied else "failed",
                "reason": "agent_replied" if replied and workflow.finished else "awaiting_user" if replied else "message_limit",
                "finalAnswer": answers[-1] if answers else None,
                "completedSubtasks": workflow.completed,
                "subtaskResults": workflow.results,
                **counters, "usage": usage, "elapsedSeconds": round(perf_counter() - started, 3),
            }
        roles = {RoleType.AGENT: agent, RoleType.USER: User(config["user"], "user"),
                 RoleType.EXECUTION_ENVIRONMENT: Environment()}
        evaluation = None
        if execution_only:
            # Keep the original state and user simulator, but never call the scorer.
            ending_context = scenario.play(roles=roles, scenario_name=name)
            snapshot()
        else:
            result = scenario.play_and_evaluate(
                roles=roles, output_directory=artifact_dir / "native", scenario_name=name,
            )
            ending_context = result.ending_context
            evaluation = attrs.asdict(result.evaluation_result)
            write_json(artifact_dir / "evaluation.json", evaluation)
            event("EVALUATION_COMPLETED", {"benchmark": "toolsandbox", "evaluation": evaluation})
        active = bool(ending_context.get_database(DatabaseNamespace.SANDBOX)["conversation_active"][-1])
        if active:
            workflow.finish_exhausted("message_limit")
        answers = [m.content for m in OpenAIAPIAgent.filter_messages(OpenAIAPIAgent.get_messages())
                   if m.sender == RoleType.AGENT and m.recipient == RoleType.USER]
        return {
            **metadata, "status": "completed" if not active and workflow.finished else "failed",
            "reason": "message_limit" if active else "conversation_ended" if workflow.finished else "incomplete_plan",
            "conversationEnded": not active, **({"evaluation": evaluation} if evaluation is not None else {}),
            "completedSubtasks": workflow.completed,
            "subtaskResults": workflow.results,
            "finalAnswer": answers[-1] if answers else None,
            **counters, "usage": usage, "elapsedSeconds": round(perf_counter() - started, 3),
        }
    except (RunError, WorkflowError) as error:
        reason = str(error)
        if reason not in LIMIT_REASONS:
            raise
        workflow.finish_exhausted(reason)
        snapshot()
        return {
            **metadata, "status": "blocked" if reason == "user_simulator_stalled" else "failed", "reason": reason,
            **({"conversationEnded": False, "terminationSource": "system",
                "message": "The user simulator repeated the same exchange three times without a change in environment state. The run was stopped; task completion was not verified."}
               if reason == "user_simulator_stalled" else {}),
            "completedSubtasks": workflow.completed, "subtaskResults": workflow.results,
            **counters, "usage": usage, "elapsedSeconds": round(perf_counter() - started, 3),
        }
    finally:
        for client in clients:
            client.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["catalog", "run"])
    parser.add_argument("--home", type=Path, required=True)
    args = parser.parse_args()
    # Only JSONL protocol goes to stdout; upstream progress/logging goes to stderr.
    with redirect_stdout(sys.stderr):
        try:
            request = json.load(sys.stdin) if args.mode == "run" else None
            config = request["config"] if request else read_config(args.home)
            sys.path.insert(0, config["source_root"])
            if args.mode == "catalog":
                build_catalog(args.home, config)
            else:
                result = run(args.home, config, request)
                emit("result", result=result)
        except Exception as error:
            # SDK exceptions can contain provider responses and credentials.
            emit("error", status="failed" if isinstance(error, (RunError, WorkflowError)) and str(error) != "invalid_plan" else "blocked",
                 reason=str(error) if isinstance(error, (RunError, WorkflowError)) else "worker_error",
                 errorType=type(error).__name__)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
