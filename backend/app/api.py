import json
from uuid import UUID
from typing import Literal

from anyio import from_thread
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse
from starlette.datastructures import UploadFile

from app.schemas import Attachment, CreateRun, EventPage, Run, ResumeFrom, ResumeRun, ResolveTask
from app.checkpoints import FileSnapshots, CheckpointError, resume_checkpoint, snapshot_store
from app.uploads import MAX_FILES, MAX_TOTAL_BYTES, UploadTooLarge, save_uploads, validate_attachments
from app.storage import RequestConflict
from app.tasks.mcpmark import MCPMarkTask, TASK_ID
from app.tasks.catalog import AUTO_TASK_ID, ENVIRONMENT_ID, SERVICES, discover_tasks
from app.tasks.home_examples import HOME_EXAMPLES
from app.environments import environment_status
from app.benchmarks import appworld, toolsandbox
from app.tasks.resolve import resolve_task
from app.services.models import ModelUnavailable
from app.trace_guidance import guidance_status, guidance_preflight
from app.verified_steps import verification_preflight
from app.skill_execution import skill_preflight
from app.distillation_provider import distillation_status

router = APIRouter(prefix="/api")


@router.post("/uploads", response_model=list[Attachment], status_code=201)
async def upload_files(request: Request):
    try:
        content_length = request.headers.get("content-length")
        if content_length and int(content_length) > MAX_TOTAL_BYTES + 1024 * 1024:
            raise HTTPException(413, "Attachments must total at most 50 MB.")
        async with request.form(max_files=MAX_FILES, max_fields=0) as form:
            files = form.getlist("files")
            if not files or any(not isinstance(file, UploadFile) for file in files) or set(form) != {"files"}:
                raise ValueError("Select files to upload.")
            return await save_uploads(request.app.state.settings, files)
    except UploadTooLarge as error:
        raise HTTPException(413, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get("/catalog")
def catalog(request: Request):
    settings = request.app.state.settings
    distiller = distillation_status(settings)
    return {
        "schemaVersion": 1,
        "benchmarks": [
            {"id": "mcpmark", "environmentId": ENVIRONMENT_ID, "evaluation": "none"},
            {"id": "toolsandbox", "environmentId": toolsandbox.ENVIRONMENT_ID, "evaluation": "none"},
            {"id": "appworld", "environmentId": appworld.ENVIRONMENT_ID, "evaluation": "official-task-only"},
        ],
        "students": [
            {"id": "qwen3-4b", "label": settings.student_4b_model, "model": settings.student_4b_model}
        ],
        "distiller": {
            "model": distiller['model'],
            "endpointConfigured": distiller['configured'],
        },
        "traceGuidance": guidance_status(settings),
        "kevVerifier": {"provider": settings.verifier_provider, "model": settings.kev_model,
            "services": ["filesystem", "postgres", "notion", "appworld"], "acceptThreshold": settings.kev_accept_threshold,
            "maxReplays": settings.kev_max_replays,
            "decisions": ["ACCEPT", "REJECT"], "policy": "binary-acceptance-threshold"},
        "capabilities": {
            "createRun": True, "eventHistory": True,
            "executeRun": True, "eventStream": False, "selectiveReplay": False,
            "filesystemCheckpoints": True, "resumeAfterSubtask": True,
            "kevCheckpointReplay": True, "postgresCheckpoints": True, "notionCheckpoints": True,
            "appworldCheckpoints": True, "appworldOfficialEvaluation": True,
            "initialRetrieval": False, "initialRuleDistillation": False,
        },
        "note": "Each run starts with subtask planning. When verification is enabled, an execution failure or a REJECT restores the previous checkpoint and reuses the experience prepared alongside the first execution within the same replay budget.",
    }


@router.get("/environments")
def list_environments(request: Request, benchmark: Literal["mcpmark", "toolsandbox", "appworld"] = "mcpmark"):
    if benchmark == "appworld":
        return [appworld.environment_status(request.app.state.settings)]
    if benchmark == "toolsandbox":
        return [toolsandbox.environment_status(request.app.state.settings)]
    return [environment_status(request.app.state.settings, service) for service in SERVICES]


@router.get("/tasks")
def list_tasks(
    request: Request, service: str | None = None, suite: str | None = None,
    benchmark: Literal["mcpmark", "toolsandbox", "appworld"] = "mcpmark",
    category: str | None = None, base_only: bool = False,
):
    if benchmark == "appworld":
        try:
            return appworld.list_tasks(request.app.state.settings, suite)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
    if benchmark == "toolsandbox":
        if service is not None or suite is not None:
            raise HTTPException(422, "ToolSandbox uses category/base_only filters, not MCPMark service/suite")
        try:
            return toolsandbox.list_tasks(request.app.state.settings, category, base_only)
        except (FileNotFoundError, ValueError) as error:
            raise HTTPException(503, str(error)) from error
    task = MCPMarkTask(request.app.state.settings)
    try:
        task.preflight()
        ready, detail = True, None
    except FileNotFoundError as error:
        ready, detail = False, str(error)
    legacy = {
        "id": TASK_ID, "label": "MCPMark filesystem demo",
        "environmentReady": ready, "detail": detail,
        "description": task.description if (task.source / "description.md").is_file() else None,
        "evaluation": "demo",
    }
    statuses = {status["service"]: status for status in list_environments(request)}
    tasks = [{
        "id": t.id, "label": t.label, "service": t.service, "suite": t.suite, "category": t.category,
        "description": t.description, "environmentReady": statuses[t.service]["environmentReady"],
        "missing": statuses[t.service]["missing"], "evaluation": "demo",
    } for t in discover_tasks(request.app.state.settings.mcpmark_root)
        if (service is None or t.service == service) and (suite is None or t.suite == suite)]
    return ([legacy] if service is None and suite is None else []) + tasks


@router.get("/tasks/examples")
def list_home_examples():
    return [{"title": example.title, "hint": example.hint, "prompt": example.prompt} for example in HOME_EXAMPLES] + [appworld.spotify_scenario.EXAMPLE]


@router.post("/tasks/resolve")
async def resolve_task_input(body: ResolveTask, request: Request):
    try:
        validate_attachments(request.app.state.settings, body.attachments)
        return await resolve_task(request.app.state.settings, request.app.state.models, body)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except (FileNotFoundError, ModelUnavailable) as error:
        raise HTTPException(503, str(error)) from error


@router.post("/runs", response_model=Run, status_code=201)
def create_run(body: CreateRun, request: Request):
    """Freeze the selected skill and its independent requirements before execution."""
    try:
        validation = body
        if body.resume_from:
            parent, _, _, _ = resume_checkpoint(request.app.state.settings, request.app.state.store, body.resume_from, task_id=body.task_id)
            if body.prompt != parent.prompt or body.attachments != parent.attachments:
                raise ValueError("A resumed run must retain its source task and attachments")
            validation = body.model_copy(update={'skill': parent.skill or body.skill})
        else:
            validate_attachments(request.app.state.settings, body.attachments)
        skill_preflight(validation)
        guidance_preflight(request.app.state.settings, validation)
        verification_preflight(request.app.state.settings, validation)
        if appworld.owns(body.task_id):
            appworld.validate_run(request.app.state.settings, body)
        if toolsandbox.owns(body.task_id):
            toolsandbox.validate_run(request.app.state.settings, body)
        elif body.task_id == AUTO_TASK_ID:
            # Compatibility alias: older clients also get a fixed environment.
            body = body.model_copy(update={"task_id": ENVIRONMENT_ID})
        store = request.app.state.store
        if body.skill and not body.resume_from:
            existing = store.existing_request(body)
            if existing:
                return existing
            saved = request.app.state.skills.get(body.skill.id)
            if not saved:
                raise ValueError('Selected Skill not found')
            if not body.follow_skill_updates and saved['version'] != body.skill.version:
                raise RequestConflict('This Skill has changed. Select its latest version before starting.')
            binding = from_thread.run(request.app.state.skill_evolution.bind, body)
            return store.create(body, skill_binding=binding)
        return store.create(body)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except FileNotFoundError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    except RequestConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.get("/runs", response_model=list[Run])
def list_runs(request: Request, limit: int = Query(default=50, ge=1, le=200)):
    return request.app.state.store.list_runs(limit)


@router.get("/runs/{run_id}", response_model=Run)
def get_run(run_id: UUID, request: Request):
    run = request.app.state.store.get(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return run


@router.get("/runs/{run_id}/events", response_model=EventPage)
def get_events(
    run_id: UUID, request: Request,
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=1000),
):
    get_run(run_id, request)
    events = request.app.state.store.events(run_id, after, limit)
    return EventPage(events=events, next_after=events[-1].sequence if events else after)


@router.post("/runs/{run_id}/start", response_model=Run, status_code=202)
async def start_run(run_id: UUID, request: Request):
    run = get_run(run_id, request)
    try:
        return request.app.state.runner.start(run)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except FileNotFoundError as error:
        raise HTTPException(503, str(error)) from error
    except RequestConflict as error:
        raise HTTPException(409, str(error)) from error


@router.post("/runs/{run_id}/resume", response_model=Run, status_code=201)
def resume_run(run_id: UUID, body: ResumeRun, request: Request):
    parent = get_run(run_id, request)
    return create_run(CreateRun(request_id=body.request_id, task_id=parent.task_id,
        prompt=parent.prompt, config=parent.config, attachments=parent.attachments,
        resume_from=ResumeFrom(run_id=run_id, subtask_id=body.subtask_id)), request)


@router.get("/runs/{run_id}/snapshots")
def list_snapshots(run_id: UUID, request: Request):
    run = get_run(run_id, request)
    if appworld.owns(run.task_id):
        result = []
        for step in run.plan:
            try:
                result.append(appworld.snapshot_manifest(request.app.state.settings, run, step.id))
            except FileNotFoundError:
                pass
        return result
    root = snapshot_store(request.app.state.settings, run)
    paths = [p for p in root.root.glob("S*/manifest.json") if p.parent.name[1:].isdigit()]
    try:
        return [root.load(path.parent.name)[0] for path in sorted(paths, key=lambda p: int(p.parent.name[1:]))]
    except CheckpointError as error:
        raise HTTPException(409, str(error)) from error


@router.get("/runs/{run_id}/snapshots/{subtask_id}")
def get_snapshot(run_id: UUID, subtask_id: str, request: Request):
    run = get_run(run_id, request)
    if appworld.owns(run.task_id):
        try:
            return appworld.snapshot_manifest(request.app.state.settings, run, subtask_id)
        except FileNotFoundError as error:
            raise HTTPException(404, str(error)) from error
    try:
        return snapshot_store(request.app.state.settings, run).load(subtask_id)[0]
    except CheckpointError as error:
        raise HTTPException(404, str(error)) from error


@router.get("/runs/{run_id}/snapshots/{subtask_id}/files/{file_path:path}")
def download_snapshot_file(run_id: UUID, subtask_id: str, file_path: str, request: Request):
    manifest = get_snapshot(run_id, subtask_id, request)
    entry = manifest.get("entries", {}).get(file_path)
    if not entry or entry["type"] != "file":
        raise HTTPException(404, "File not found in this snapshot")
    root = FileSnapshots(request.app.state.settings.runs_path / str(run_id))
    try:
        path = root.content(entry["sha256"])
        return FileResponse(path, filename=file_path.rsplit("/", 1)[-1])
    except CheckpointError as error:
        raise HTTPException(404, str(error)) from error


@router.get("/runs/{run_id}/files/{file_path:path}")
def download_file(run_id: UUID, file_path: str, request: Request):
    run = get_run(run_id, request)
    if toolsandbox.owns(run.task_id) or appworld.owns(run.task_id):
        adapter = appworld if appworld.owns(run.task_id) else toolsandbox
        root = adapter.artifact_root(request.app.state.settings, run_id)
        if file_path not in (run.result or {}).get("artifacts", []):
            raise HTTPException(404, "File not found")
    else:
        root = (request.app.state.settings.runs_path / str(run_id) / "workspace").resolve()
    path = (root / file_path).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise HTTPException(404, "File not found")
    return FileResponse(path, filename=path.name)


@router.get("/runs/{run_id}/guidance/{subtask_id}/{artifact:path}")
def guidance_artifact(run_id: UUID, subtask_id: str, artifact: str, request: Request, attempt: int = Query(1, ge=1, le=6)):
    run = get_run(run_id, request)
    allowed = {'retrieval.json', 'native-evidence.json', 'student-input.json', 'binding.json',
               'distillation/experience.json', 'distillation/student-experience.txt', 'distillation/metadata.json',
               'distillation/action-bindings.json', 'result-check.json',
               'bootstrap/retrieval.json', 'bootstrap/native-evidence.json', 'bootstrap/experience.json',
               'bootstrap/student-experience.txt', 'bootstrap/metadata.json'}
    if not run.config.trace_guidance or subtask_id not in {step.id for step in run.plan} or artifact not in allowed:
        raise HTTPException(404, 'Guidance artifact not found')
    base = (appworld.artifact_root(request.app.state.settings, run_id) if appworld.owns(run.task_id)
            else request.app.state.settings.runs_path / str(run_id))
    root = (base / 'guidance').resolve()
    directory = root / subtask_id
    if attempt > 1:
        directory /= f'attempt-{attempt}'
        binding_path = directory / 'binding.json'
        if artifact not in {'student-input.json', 'binding.json'} and binding_path.is_file():
            binding = json.loads(binding_path.read_text())
            if binding.get('sourceAttemptId') != f'{run_id}/{subtask_id}/a1' or binding.get('sourceAttemptNumber') != 1:
                raise HTTPException(404, 'Guidance source not found')
            directory = root / subtask_id
    path = (directory / artifact).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise HTTPException(404, 'Guidance artifact not found')
    return FileResponse(path, filename=path.name)


@router.get('/runs/{run_id}/verification/{subtask_id}/{artifact}')
def verification_artifact(run_id: UUID, subtask_id: str, artifact: str, request: Request, attempt: int = Query(1, ge=1, le=6)):
    run = get_run(run_id, request)
    if not run.config.kev_verification or subtask_id not in {step.id for step in run.plan} or artifact not in {'request.json', 'result.json', 'error.json', 'execution-error.json'}:
        raise HTTPException(404, 'Verification artifact not found')
    base = (appworld.artifact_root(request.app.state.settings, run_id) if appworld.owns(run.task_id)
            else request.app.state.settings.runs_path / str(run_id))
    root = (base / 'verification').resolve()
    path = (root / subtask_id / f'attempt-{attempt}' / artifact).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise HTTPException(404, 'Verification artifact not found')
    return FileResponse(path, filename=path.name)
