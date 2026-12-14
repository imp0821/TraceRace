import { attemptsForSubtask, currentSubtask, ganttModel, resolveAttempt, type GanttBar } from '../../domain/selectors'
import type { Attempt, DomainState } from '../../domain/types'

export function pipelineTimestamp(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1_000))
  return `${seconds}s`
}
/** Acceptance and commitment are distinct backend events. */
export function commitTime(domain: DomainState, attempt: Attempt) {
  return domain.events.find(event => event.runId === attempt.runId && event.type === 'BACKEND_EVENT'
    && (event.payload.backendEvent as any)?.type === 'SUBTASK_COMMITTED'
    && (event.payload.backendEvent as any)?.payload.attemptId === attempt.id)?.elapsedAt
}
export function lifecycleModel(domain: DomainState, now: number, subtaskId: string, override?: string, timeline = ganttModel(domain, now)) {
  const subtask = currentSubtask(domain, subtaskId)
  const attempt = resolveAttempt(domain, subtask.id, override)
  const attempts = attemptsForSubtask(domain, subtask.id)
  const bars = timeline.bars.filter((bar): bar is GanttBar => bar.kind !== 'planning' && bar.attemptId === attempt?.id)
  const execution = bars.find(bar => bar.kind === 'exec')
  const synthesis = bars.find(bar => bar.kind === 'contextual')
  const gate = bars.find(bar => bar.kind === 'verification')
  const verification = attempt?.verificationId ? domain.verifications[attempt.verificationId] : undefined
  const replay = !!attempt && attempt.kind !== 'initial'
  const committedAt = attempt ? commitTime(domain, attempt) : undefined
  const committed = committedAt !== undefined
  const reverted = attempt?.status === 'rolled-back' || attempt?.status === 'invalidated'
  const resultReady = execution?.executionFinishedAt !== undefined
  const evidenceReady = (domain.backend.kevVerification && !domain.backend.traceGuidance)
    || !!domain.backend.guidanceByAttempt?.[attempt?.id ?? '']?.preparationEndedAt
  const forcedEnd = domain.backend.subtaskResults?.[subtask.id]?.forced
  const waitStart = attempt?.status === 'completed' || forcedEnd ? undefined : execution?.executionFinishedAt
  const waitEnd = gate?.start ?? Math.min(timeline.now, verification?.at ?? timeline.now)
  const terminal = reverted || !!verification || attempt?.status === 'blocked' || attempt?.status === 'completed'
  const waiting = waitStart !== undefined && !gate && !terminal
  const status = !attempt ? 'Not started' : reverted ? (attempt.status === 'rolled-back' ? 'Rolled back' : 'Invalidated')
    : forcedEnd ? 'Stopped (limit reached)' : attempt.status === 'completed' ? 'Completed' : committed ? 'Committed' : verification?.decision === 'REJECT' ? 'Rejected'
    : attempt.status === 'blocked' ? 'Blocked'
    : verification?.decision === 'ACCEPT' ? 'Ready to commit' : gate ? 'Verifying'
    : waiting ? (evidenceReady ? 'Ready to verify' : 'Waiting for distillation')
    : execution ? 'Executing' : replay ? (synthesis ? 'Preparing experience' : 'Preparing replay') : 'Preparing'
  return { subtask, attempt, attempts, execution, synthesis, gate, verification, replay,
    committedAt, committed, reverted, resultReady, evidenceReady, waitStart, waitEnd, waiting, status }
}
