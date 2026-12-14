"""Live subtask retrieval -> native Step evidence -> validated experience.

Only the rendered lesson is returned to the student runner. Every stage emits
durable events and saves its real inputs/outputs for inspection. Missing matches
are explicit. The runner decides whether preparation precedes execution or runs
alongside it. Unavailable optional guidance does not replace independent
verification and does not by itself invalidate the student's execution.
"""

import asyncio
import json
from pathlib import Path
from time import perf_counter

from app.trace_distillation import TraceDistiller
from app.services.tool_catalog import DISCOVER
from app.trace_coverage import coverage_context, retrieval_history, select_coverage
from app.trace_requirements import candidate_actions, review_requirements
from app.trace_context import frozen_context
from app.trace_retrieval import read_evidence
from app.trace_vector_retrieval import search
from app.storage import RunStore


class TraceGuidanceError(RuntimeError):
    pass


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def guidance_status(settings):
    configured = bool(settings.trace_database_path and settings.trace_database_path.is_file())
    try:
        teacher = TraceDistiller(settings)
        return {'configured': configured, 'model': teacher.model, 'services': ['filesystem', 'postgres', 'playwright', 'notion', 'appworld'],
                'message': None if configured else 'Trace retrieval database is not configured.'}
    except Exception:
        return {'configured': False, 'model': None, 'services': ['filesystem', 'postgres', 'playwright', 'notion', 'appworld'],
                'message': 'Trace distillation is not configured. Set TRACERACE_DISTILLER_* in .env.'}


def guidance_preflight(settings, run):
    if run.skill or not run.config.trace_guidance:
        return
    if not run.task_id.startswith(('mcpmark/', 'appworld/')):
        raise ValueError('Trace experience supports MCPMark and AppWorld tasks.')
    status = guidance_status(settings)
    if not status['configured']:
        raise ValueError(status['message'])


def public_fragment(card):
    return {'fragmentId': card['fragment_id'], 'traceId': card['trace_id'], 'taskId': card['task_id'],
            'title': card['title'], 'instruction': card['instruction'], 'stepIds': card['step_ids'],
            'tools': card['tools'], 'taskVerified': card['task_verified'],
            'subtaskVerifiedIndependently': card['subtask_verified_independently'],
            **{public: card[key] for key, public in (
                ('cosine_similarity', 'relevance'), ('utility_at_retrieval', 'utilityAtRetrieval'),
                ('rank_score', 'rankScore'), ('coverage_selection', 'coverageSelection')) if key in card}}


class TraceGuidance:
    def __init__(self, settings, utility_store=None):
        self.settings = settings
        self.distiller = TraceDistiller(settings)
        self.utility_store = utility_store or RunStore(settings.database_path)
        if utility_store is None:
            self.utility_store.initialize()

    async def prepare(self, *, task_id: str, step, messages, tools, service, directory: Path, record,
                      exclude_task_ids=(), environment_context=None, delivery_mode=None):
        # The concurrent student may create this attempt directory to persist its
        # frozen input first. Retrieval and distillation write distinct files.
        directory.mkdir(parents=True, exist_ok=True)
        started = perf_counter()
        stage = 'retrieval'
        subtask = messages[-1]['content']
        excluded = list(dict.fromkeys([task_id, *exclude_task_ids]))
        state = frozen_context(step, messages, environment_context)
        if delivery_mode is not None:
            state['delivery_mode'] = delivery_mode
        if step.result_check is not None:
            state['result_check'] = step.result_check.model_dump()
        save(directory / 'frozen-context.json', state)
        request = {'kind': 'contextual', 'description': subtask, 'service': service,
                   'candidate_limit': 30, 'top_k': self.settings.trace_retrieval_top_k,
                   'exclude_task_ids': excluded,
                   'available_tools': [tool['function']['name'] for tool in tools], 'state': state}
        scope = coverage_context(service, step)
        record('TRACE_RETRIEVAL_STARTED', {'subtaskId': step.id, 'query': subtask,
            'stateVersion': state['version'], 'excludedTaskIds': excluded,
            'service': service, 'coverageScope': scope})
        try:
            profile = await asyncio.to_thread(self.utility_store.coverage_profile, service, scope)
            request['utility'] = profile['utility']
            request['coverage'] = retrieval_history(profile, service, step)
            retrieved = await asyncio.to_thread(search, self.settings.trace_database_path, request,
                **self.settings.embedding_options(),
                cache_dir=self.settings.trace_vector_cache_dir, min_similarity=self.settings.trace_min_similarity)
            pool = retrieved['candidates']
            if len(pool) > 1 and request['top_k'] > 1:
                actions = await asyncio.to_thread(candidate_actions, self.settings.trace_database_path,
                                                  self.settings.trace_vector_cache_dir, pool)
                review, matches = await review_requirements(self.distiller, state, tools, actions)
                retrieved['requirementReview'] = review
                retrieved['requirementMatches'] = matches
                if matches:
                    retrieved['selected'] = select_coverage(pool, request['top_k'], request['coverage'], matches)
            save(directory / 'candidates.json', retrieved)
            cards = retrieved['selected']
            retrieved['evidence_fragments'] = [c['fragment_id'] for c in cards]
            save(directory / 'retrieval.json', retrieved)
            evidence = await asyncio.to_thread(read_evidence, self.settings.trace_database_path, cards,
                                               include_dependencies=True) if cards else {'contexts': [], 'step_count': 0}
            save(directory / 'native-evidence.json', evidence)
            record('TRACE_RETRIEVAL_COMPLETED', {'subtaskId': step.id,
                'candidateCount': len(retrieved['candidates']), 'fragments': [public_fragment(c) for c in cards],
                **({'requirementReview': retrieved['requirementReview']} if 'requirementReview' in retrieved else {}),
                'stepCount': evidence['step_count'], 'method': retrieved['method'],
                'embeddingModel': retrieved['embedding_model'], 'scoredFragments': retrieved['scored_fragments'],
                'queryEmbeddingMs': retrieved['query_embedding_ms'], 'cosineMs': retrieved['cosine_ms'],
                'elapsedMs': round((perf_counter() - started) * 1000)})
            if not cards:
                record('TRACE_GUIDANCE_SKIPPED', {'subtaskId': step.id, 'reason': 'No applicable trace found.'})
                return ''
            stage = 'distillation'
            record('TRACE_DISTILLATION_STARTED', {'subtaskId': step.id, 'model': self.distiller.model,
                                                 'stepCount': evidence['step_count']})
            distillation_tools = tools
            if service == 'appworld' and any(tool['function']['name'] == DISCOVER for tool in tools):
                # Hundreds of AppWorld schemas are available for eligibility.
                # Send exact schemas of retrieved methods to the teacher, avoiding
                # unrelated documentation; native evidence remains unmodified.
                needed = {name for card in cards for name in card['tools']} | {'spotify__rank_library_songs'}
                distillation_tools = [tool for tool in tools if tool['function']['name'] in needed]
            guide = await self.distiller.distill(subtask=subtask, task=messages[1]['content'], state=state,
                tools=distillation_tools, cards=cards, evidence=evidence, directory=directory / 'distillation',
                appworld=service == 'appworld')
            metadata = json.loads((directory / 'distillation/metadata.json').read_text())
            experience = json.loads((directory / 'distillation/experience.json').read_text())
            bindings_file = directory / 'distillation/action-bindings.json'
            record('TRACE_DISTILLATION_COMPLETED', {'subtaskId': step.id, 'model': self.distiller.model,
                'experience': experience, 'renderedExperience': guide,
                **({'actionBindings': json.loads(bindings_file.read_text())} if bindings_file.is_file() else {}),
                'elapsedMs': round(metadata['elapsed_seconds'] * 1000)})
            return guide
        except asyncio.CancelledError:
            record('TRACE_GUIDANCE_FAILED', {'subtaskId': step.id, 'stage': stage,
                'message': 'Trace preparation was interrupted.'})
            raise
        except Exception as error:
            # Do not expose provider errors, response bodies or credentials.
            failure = {'status': 'unavailable', 'stage': stage, 'error_type': type(error).__name__,
                       'experience_available': False, 'fallback': 'continue_without_precise_experience',
                       'elapsed_seconds': perf_counter() - started}
            save(directory / 'preparation-status.json', failure)
            record('TRACE_GUIDANCE_FAILED', {'subtaskId': step.id, 'stage': stage,
                'errorType': type(error).__name__, 'experienceAvailable': False,
                'fallback': 'continue_without_precise_experience',
                'message': f'Trace {stage} failed. Continuing without precise experience; '
                           'the configured verification gate still applies.'})
            return ''
