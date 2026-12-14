"""User-initiated skill generation, separate from online trace guidance."""

import asyncio
import hashlib
import json
import logging
from pathlib import Path
from typing import Annotated
from uuid import uuid4

import httpx
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from app.skill_sources import SkillError, SkillSources
from app.skill_store import now
from app.trace_distillation import TraceDistiller, write_json
from app.distillation_provider import distillation_status

logger = logging.getLogger(__name__)
PROMPT = Path(__file__).parent / 'prompts/skill_distillation_v1.txt'
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1600)]


class Citation(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    source_id: str
    event_ids: list[str] = Field(min_length=1, max_length=100)


class ProcedureCitation(Citation):
    step: int = Field(ge=1, le=12)


class EditableSkillContent(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    name: str = Field(pattern=r'^[a-z0-9]+(?:-[a-z0-9]+)*$', min_length=1, max_length=64)
    description: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1024)]
    when_to_use: list[Text] = Field(min_length=1, max_length=8)
    preconditions: list[Text] = Field(max_length=10)
    procedure: list[Text] = Field(min_length=1, max_length=12)
    pitfalls: list[Text] = Field(max_length=10)
    checks: list[Text] = Field(min_length=1, max_length=10)


class SkillContent(EditableSkillContent):
    evidence: list[Citation] = Field(min_length=1, max_length=200)
    procedure_evidence: list[ProcedureCitation] = Field(default_factory=list, max_length=200)


def validate_skill(value, traces):
    if isinstance(value, dict) and 'error' in value:
        raise SkillError('The selected traces did not support a reusable skill. Select additional or more relevant traces.')
    try:
        content = SkillContent.model_validate(value)
    except ValidationError:
        raise SkillError('The model returned an invalid skill. Retry the selection.') from None
    known = {trace['source']['id']: {event['id'] for event in trace['events']} for trace in traces}
    if any(c.source_id not in known or not set(c.event_ids).issubset(known[c.source_id])
           for c in [*content.evidence, *content.procedure_evidence]):
        raise SkillError('The model cited evidence outside the selected traces. Retry the selection.')
    if any(c.step > len(content.procedure) for c in content.procedure_evidence):
        raise SkillError('The model cited a procedure step outside the generated skill.')
    if 'procedure_evidence' in content.model_fields_set and {c.step for c in content.procedure_evidence} != set(range(1, len(content.procedure) + 1)):
        raise SkillError('Each generated step needs its own supporting trace event.')
    return content


def read_skill_completion(data, traces, output_limit):
    choices = data.get('choices')
    if not choices or not isinstance(choices, list) or not isinstance(choices[0], dict):
        raise SkillError('The teacher returned no completion choice for this skill.')
    choice = choices[0]
    reason = choice.get('finish_reason')
    message = choice.get('message') or {}
    if reason == 'content_filter' or message.get('refusal'):
        raise SkillError('The teacher filtered the skill response.')
    if reason == 'length':
        usage = data.get('usage') or {}
        completion = usage.get('completion_tokens')
        reasoning = (usage.get('completion_tokens_details') or {}).get('reasoning_tokens')
        counts = [f'configured output limit {output_limit}']
        if type(completion) is int:
            counts.append(f'{completion} completion tokens')
        if type(reasoning) is int:
            counts.append(f'{reasoning} reasoning tokens')
        raise SkillError(f'The teacher stopped at a token limit (finish_reason=length, {", ".join(counts)}). '
                         'Check TRACERACE_DISTILLER_SKILL_MAX_TOKENS and the teacher reasoning settings.')
    if reason in ('insufficient_system_resource', 'aborted'):
        raise SkillError(f'The teacher interrupted skill generation (finish_reason={reason}). Retry later.')
    if reason in ('tool_calls', 'function_call') or message.get('tool_calls') or message.get('function_call'):
        raise SkillError('The teacher requested a tool call while generating the skill. Skill generation requires JSON output.')
    if reason != 'stop':
        raise SkillError('The teacher returned an unrecognized or missing finish_reason for this skill.')

    text = message.get('content')
    if not isinstance(text, str) or not text.strip():
        raise SkillError('The teacher finished with empty skill content (finish_reason=stop).')
    if text.strip().startswith('```'):
        text = '\n'.join(text.strip().splitlines()[1:-1])
    try:
        value = json.loads(text)
    except ValueError:
        raise SkillError('The teacher returned invalid JSON for the skill.') from None
    return validate_skill(value, traces)


def render_skill(content):
    lines = ['---', f'name: {content.name}',
             'description: ' + json.dumps(content.description, ensure_ascii=False), '---', '',
             '# ' + content.name.replace('-', ' ').capitalize(), '']
    for title, items in [('When to use', content.when_to_use), ('Prerequisites', content.preconditions),
                         ('Procedure', content.procedure), ('Pitfalls', content.pitfalls),
                         ('Completion checks', content.checks)]:
        if items:
            lines.extend(['## ' + title, ''])
            lines.extend(f'{index}. {item}' if title == 'Procedure' else '- ' + item
                         for index, item in enumerate(items, 1))
            lines.append('')
    return '\n'.join(lines)


class SkillDistiller(TraceDistiller):
    def __init__(self, settings=None, *, client=None):
        super().__init__(settings, client=client)
        self.prompt = PROMPT.read_text()

    async def generate(self, traces, directory):
        request = self.provider.request([
            {'role': 'system', 'content': self.prompt},
            {'role': 'user', 'content': json.dumps({'selected_traces': traces}, ensure_ascii=False)},
        ], skill=True)
        write_json(directory / 'request.json', request)
        (directory / 'prompt.txt').write_text(self.prompt)

        async def send(client):
            response = await client.post(self.endpoint, headers=self.provider.headers(), json=request,
                                         timeout=self.provider.timeout)
            if not response.is_success:
                raise SkillError(f'Skill distillation returned HTTP {response.status_code}. Retry later.')
            data = response.json()
            write_json(directory / 'response.json', data)
            content = read_skill_completion(data, traces, self.provider.settings.distiller_skill_max_tokens)
            return content, data.get('usage')

        if self.client is not None:
            return await send(self.client)
        async with httpx.AsyncClient(trust_env=False, timeout=self.provider.timeout) as client:
            return await send(client)


def skill_status(settings):
    return distillation_status(settings)


class SkillManager:
    def __init__(self, settings, runs, store):
        self.settings, self.runs, self.store = settings, runs, store
        self.sources = SkillSources(settings, runs)
        self.tasks = set()
        self.semaphore = asyncio.Semaphore(1)

    async def start(self, run, request_id, source_ids):
        selected = await asyncio.to_thread(self.sources.selection, run, source_ids)
        try:
            distiller = SkillDistiller(self.settings)
        except Exception:
            raise SkillError('Skill distillation is not configured. Set TRACERACE_DISTILLER_* in .env.') from None
        job, created = self.store.create_job(run.id, request_id, source_ids, distiller.model)
        if created:
            task = asyncio.create_task(self._generate(run, job, selected, distiller), name=f'skill-{job["id"]}')
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        return job

    async def _generate(self, run, job, selected, distiller):
        directory = self.settings.runs_path / str(run.id) / 'skill-distillations' / job['id']
        try:
            async with self.semaphore:
                job = self.store.update_job(job, status='running', startedAt=now())
                directory.mkdir(parents=True, exist_ok=False)
                write_json(directory / 'selection.json', selected)
                traces = []
                async with asyncio.timeout(self.settings.skill_timeout_seconds):
                    for source in selected:
                        trace = await asyncio.to_thread(self.sources.materialize, run, source)
                        traces.append(trace)
                        if len(json.dumps(traces, ensure_ascii=False)) > self.settings.skill_max_input_chars:
                            raise SkillError('Selected traces exceed the skill input budget. Select fewer or smaller traces; no evidence was truncated.')
                    frozen = json.dumps(traces, ensure_ascii=False, sort_keys=True)
                    write_json(directory / 'evidence.json', traces)
                    content, usage = await distiller.generate(traces, directory)
                skill = {'id': str(uuid4()), 'name': content.name, 'description': content.description,
                         'status': 'draft', 'version': 1, 'createdAt': now(), 'model': distiller.model,
                         'runId': str(run.id), 'jobId': job['id'], 'sources': selected,
                         'content': content.model_dump(exclude={'procedure_evidence'}), 'markdown': render_skill(content),
                         'procedureEvidence': [c.model_dump() for c in content.procedure_evidence],
                         'evidenceSha256': hashlib.sha256(frozen.encode()).hexdigest(),
                         'promptSha256': hashlib.sha256(distiller.prompt.encode()).hexdigest(),
                         'usage': usage, 'validation': 'not_evaluated'}
                write_json(directory / 'skill.json', skill)
                (directory / 'SKILL.md').write_text(skill['markdown'])
                self.store.complete(job, skill)
        except asyncio.CancelledError:
            self.store.update_job(job, status='failed', endedAt=now(), error='Distillation was interrupted. Submit again to retry.')
            raise
        except Exception as error:
            message = str(error) if isinstance(error, SkillError) else (
                'Skill distillation timed out. Retry with fewer traces.' if isinstance(error, (TimeoutError, httpx.TimeoutException))
                else 'Skill distillation failed. Check source availability and retry.')
            # Provider bodies and credential-bearing exceptions must not reach API/log output.
            logger.warning('Skill distillation %s failed (%s)', job['id'], type(error).__name__)
            self.store.update_job(job, status='failed', endedAt=now(), error=message)

    async def close(self):
        pending = list(self.tasks)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
