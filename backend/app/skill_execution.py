"""Use a saved Skill as task guidance without another retrieval or distillation."""

from app.schemas import CreateRun, Run, SkillSnapshot


def skill_preflight(run: CreateRun | Run):
    if not run.skill:
        return
    if run.task_id not in {'mcpmark/environment', 'mcpmark/auto'} and not run.task_id.startswith(
        ('mcpmark/filesystem/', 'mcpmark/postgres/')
    ):
        raise ValueError('Skill execution currently supports MCPMark filesystem and PostgreSQL tasks.')
    if not run.config.kev_verification:
        raise ValueError('Skill execution requires Kev verification for rollback and replay.')


def skill_message(skill: SkillSnapshot) -> dict:
    return {'role': 'user', 'content': (
        f'Selected Skill: {skill.name} (v{skill.version})\n'
        'Use this saved experience to plan and execute the current task. The current task, '
        'available tool schemas and observed environment take precedence over its examples. '
        'Resolve example paths, identifiers and values against the current task and real tool results. '
        'During execution, complete only the requested subtask.\n\n'
        f'{skill.markdown}'
    )}


def execution_summary(run: Run, events: list) -> dict:
    requests = [event.payload for event in events if event.type == 'MODEL_REQUESTED'
                and event.payload.get('skillId') == str(run.skill.id)
                and event.payload.get('skillVersion') == run.skill.version]
    execution = [item for item in requests if item.get('phase') == 'execution']
    attempts = {item.get('attemptId') for item in execution}
    used_precise = {event.payload['subtaskId'] for event in events
                   if event.type == 'SUBTASK_EXECUTION_STARTED'
                   and event.payload.get('attemptId') in attempts
                   and event.payload.get('contextualExperienceApplied')}
    first_pass = {event.payload['subtaskId'] for event in events
                  if event.type == 'SUBTASK_COMMITTED' and event.payload.get('attemptNumber') == 1}
    verifications = [event.payload for event in events if event.type == 'VERIFICATION_COMPLETED']
    return {'runId': str(run.id), 'skillId': str(run.skill.id), 'skillVersion': run.skill.version,
            'skillName': run.skill.name, 'prompt': run.prompt, 'status': run.status,
            'createdAt': run.created_at.isoformat(), 'result': run.result,
            'planningRequests': len(requests) - len(execution), 'executionRequests': len(execution),
            'executedSubtasks': len({item['subtaskId'] for item in execution}),
            'firstPassSubtasks': len(first_pass),
            'replayedSubtasks': len({item['subtaskId'] for item in execution if item.get('attemptNumber', 1) > 1}),
            'preciseGuidanceSubtasks': len(used_precise),
            'verifications': [{key: item.get(key) for key in ('subtaskId', 'attemptNumber', 'decision', 'reason')}
                              for item in verifications]}
