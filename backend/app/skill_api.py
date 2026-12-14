import asyncio
import json
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import Field

from app.api import get_run
from app.schemas import Schema
from app.skill_distillation import EditableSkillContent, render_skill, skill_status
from app.skill_sources import SkillError
from app.storage import RequestConflict

router = APIRouter(prefix='/api')


class DistillSkill(Schema):
    request_id: UUID
    source_ids: list[str] = Field(min_length=1, max_length=200)


class EditSkill(Schema):
    expected_version: int = Field(ge=1, strict=True)
    content: EditableSkillContent


@router.get('/runs/{run_id}/skill-sources')
def sources(run_id: UUID, request: Request):
    run = get_run(run_id, request)
    try:
        return {**skill_status(request.app.state.settings), 'runId': str(run.id),
                'sources': request.app.state.skill_manager.sources.catalog(run)}
    except SkillError as error:
        raise HTTPException(409, str(error)) from error


@router.get('/runs/{run_id}/skill-source')
async def preview_source(run_id: UUID, source_id: str, request: Request):
    run = get_run(run_id, request)
    resolver = request.app.state.skill_manager.sources
    try:
        selected = await asyncio.to_thread(resolver.selection, run, [source_id])
        return await asyncio.to_thread(resolver.materialize, run, selected[0])
    except SkillError as error:
        raise HTTPException(422, str(error)) from error
    except Exception:
        raise HTTPException(503, 'Trace evidence is unavailable.') from None


@router.post('/runs/{run_id}/skills/distill', status_code=202)
async def distill(run_id: UUID, body: DistillSkill, request: Request):
    run = get_run(run_id, request)
    try:
        return await request.app.state.skill_manager.start(run, body.request_id, body.source_ids)
    except SkillError as error:
        raise HTTPException(422, str(error)) from error
    except RequestConflict as error:
        raise HTTPException(409, str(error)) from error


@router.get('/runs/{run_id}/skill-distillations')
def jobs(run_id: UUID, request: Request):
    get_run(run_id, request)
    return request.app.state.skills.jobs(run_id)


@router.get('/skill-distillations/{job_id}')
def job(job_id: UUID, request: Request):
    result = request.app.state.skills.job(job_id)
    if result is None:
        raise HTTPException(404, 'Skill distillation not found')
    return result


@router.get('/skills')
def skills(request: Request):
    return {**skill_status(request.app.state.settings), 'skills': request.app.state.skills.list(),
            'jobs': request.app.state.skills.recent_jobs(), 'supportsEvolution': True}


@router.get('/skills/{skill_id}')
def skill(skill_id: UUID, request: Request):
    result = request.app.state.skills.get(skill_id)
    if result is None:
        raise HTTPException(404, 'Skill not found')
    return result


@router.put('/skills/{skill_id}')
def edit_skill(skill_id: UUID, body: EditSkill, request: Request):
    try:
        result = request.app.state.skills.edit(
            skill_id, body.expected_version, body.content.model_dump(), render_skill(body.content))
    except RequestConflict as error:
        raise HTTPException(409, str(error)) from error
    if result is None:
        raise HTTPException(404, 'Skill not found')
    return result


@router.get('/skills/{skill_id}/executions')
def executions(skill_id: UUID, request: Request, limit: int = Query(default=50, ge=1, le=200)):
    skill(skill_id, request)
    return request.app.state.store.skill_executions(skill_id, limit)


@router.get('/skills/{skill_id}/evolution')
def evolution(skill_id: UUID, request: Request):
    skill(skill_id, request)
    return request.app.state.skills.history(skill_id)


@router.get('/skills/{skill_id}/versions/{version}')
def skill_version(skill_id: UUID, version: int, request: Request):
    result = request.app.state.skills.version(skill_id, version)
    if result is None:
        raise HTTPException(404, 'Saved version not found')
    return result


@router.delete('/skills/{skill_id}', status_code=204)
def delete_skill(skill_id: UUID, request: Request, expected_version: int = Query(alias='expectedVersion', ge=1)):
    try:
        deleted = request.app.state.skills.delete(skill_id, expected_version)
    except RequestConflict as error:
        raise HTTPException(409, str(error)) from error
    if not deleted:
        raise HTTPException(404, 'Skill not found')
    return Response(status_code=204)


@router.get('/skills/{skill_id}/download')
def download(skill_id: UUID, request: Request):
    result = skill(skill_id, request)
    return Response(result['markdown'], media_type='text/markdown',
                    headers={'Content-Disposition': f'attachment; filename="{result["name"]}-SKILL.md"'})


@router.get('/skills/{skill_id}/source')
def saved_source(skill_id: UUID, source_id: str, request: Request):
    result = skill(skill_id, request)
    if source_id not in {source['id'] for source in result['sources']}:
        raise HTTPException(404, 'Skill source not found')
    path = (request.app.state.settings.runs_path / result['runId'] / 'skill-distillations'
            / result['jobId'] / 'evidence.json')
    if not path.is_file():
        raise HTTPException(404, 'Saved skill evidence is unavailable')
    return next(trace for trace in json.loads(path.read_text()) if trace['source']['id'] == source_id)
