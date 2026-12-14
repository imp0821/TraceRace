import { activeRunOf, attemptsForSubtask, ganttModel, subtasksOf, workflowReady } from '../domain/selectors'
import type { DomainState, RunStatus } from '../domain/types'
import { lifecycleModel } from '../features/pipeline/lifecycle'

const statusLabels: Record<RunStatus, string> = {
  idle: 'Preparing', running: 'Running', paused: 'Paused',
  'awaiting-evidence': 'Waiting', blocked: 'Blocked', completed: 'Completed', failed: 'Failed',
}

/** This reads the live domain, never the step/attempt selected for inspection. */
export function runOverview(domain: DomainState, now: number) {
  const run = activeRunOf(domain)
  if (!run) return undefined
  const events = domain.events.filter(event => event.runId === run.id)
  const terminal = ['completed', 'failed', 'blocked'].includes(run.status)
  const end = terminal ? run.endedAt ?? events[events.length - 1]?.elapsedAt ?? now : now
  const elapsed = Math.max(0, Math.floor((end - (run.startedAt ?? 0)) / 1000))
  const timeline = ganttModel(domain, now)
  const ready = workflowReady(domain)
  const steps = ready ? subtasksOf(domain).map(step => {
    const latest = attemptsForSubtask(domain, step.id).slice(-1)[0]
    return lifecycleModel(domain, now, step.id, latest?.id, timeline)
  }) : []
  const completed = steps.filter(step => !step.reverted && (step.committed
    || step.attempt?.status === 'completed' && !domain.backend?.subtaskResults?.[step.subtask.id]?.forced)).length
  const phases = new Map<string, string[]>()
  const add = (phase: string, id: string) => phases.set(phase, [...(phases.get(phase) ?? []), id])
  for (const step of steps) {
    if (step.reverted || step.committed || step.attempt?.status === 'completed') continue
    const id = step.subtask.id
    const guidance = domain.backend?.guidanceByAttempt?.[step.attempt?.id ?? ''] ?? domain.backend?.initialGuidance?.[id]
    if (step.status === 'Executing') add(step.replay ? 'Replay' : 'Execute', id)
    else if (step.status === 'Verifying') add('Verify', id.replace(/^S/, 'V'))
    else if (step.status === 'Ready to commit') add('Commit', id)
    else if (step.status === 'Ready to verify') add('Await verification', id)
    else if (step.status === 'Waiting for distillation') add(guidance?.phase === 'retrieving' ? 'Await traces' : 'Await distillation', id)
    else if (guidance?.phase === 'retrieving') add('Retrieve traces', id)
    else if (guidance?.phase === 'distilling') add('Distill traces', id)
    else if (step.attempt) add(step.status, id)
  }
  let activity = [...phases].map(([phase, ids]) => `${phase} ${ids.join(', ')}`).join(' · ')
  if (!activity) {
    const planning = timeline.bars.some(bar => bar.kind === 'planning' && bar.status === 'running')
    const initial = Object.entries(domain.backend?.initialGuidance ?? {}).find(([, item]) => ['retrieving', 'distilling'].includes(item.phase))
    activity = planning ? 'Planning subtasks' : initial ? `${initial[1].phase === 'retrieving' ? 'Retrieve traces' : 'Distill traces'} ${initial[0]}`
      : !ready ? 'Preparing environment' : completed === steps.length ? 'Finalizing results' : 'Preparing next step'
  }
  if (domain.backend?.pendingUserModel) activity = 'Waiting for user simulator'
  if (domain.backend?.officialEvaluationStatus === 'running') activity = 'Running official evaluation'
  if (run.status === 'completed') activity = ready && completed === steps.length ? 'All steps finished' : 'Task finished'
  else if (run.status === 'failed' || run.status === 'blocked') activity = run.note || 'Execution stopped'
  else if (run.status === 'awaiting-evidence') activity = run.note || 'Waiting for evidence'
  const reconnecting = !terminal && !!domain.backend?.connectionError
  if (reconnecting) activity = 'Connection interrupted · Retrying'
  return {
    runId: run.id,
    status: reconnecting ? 'Reconnecting' : statusLabels[run.status],
    tone: reconnecting || ['paused', 'awaiting-evidence'].includes(run.status) ? 'waiting'
      : run.status === 'completed' ? 'completed' : ['failed', 'blocked'].includes(run.status) ? 'failed' : 'running',
    activity,
    detail: reconnecting ? domain.backend!.connectionError! : activity,
    completed, total: ready && steps.length ? steps.length : undefined,
    elapsed: `${elapsed}s`,
  }
}
