/* Selectors: every panel reads the same state through these functions.
   `now` is elapsed run time; history mode substitutes the inspected event's
   time. */

import type {
  Attempt,
  DomainState,
  EngineEvent,
  ID,
  Run,
  Subtask,
  Verification,
} from './types'
export function taskIdOf(domain: DomainState): string {
  const run = domain.activeRunId ? domain.runs[domain.activeRunId] : undefined
  return run ? run.taskId : (Object.keys(domain.tasks)[0] ?? '')
}

export function subtasksOf(domain: DomainState): Subtask[] {
  return domain.tasks[taskIdOf(domain)]?.subtasks ?? []
}

export function activeRunOf(domain: DomainState): Run | undefined {
  return domain.activeRunId ? domain.runs[domain.activeRunId] : undefined
}

export function currentSubtask(domain: DomainState, viewSubtaskId: ID): Subtask {
  const list = subtasksOf(domain)
  // Planning may still be pending, and historical runs may have no plan.
  // Keep inspection safe without inserting fictional workflow nodes.
  return list.find((s) => s.id === viewSubtaskId) ?? list[0] ?? {
    id: '', label: 'No subtask plan', description: 'Follow the native conversation in User Console.',
    dependsOn: [],
  }
}

export function attemptsOf(domain: DomainState, runId?: ID): Attempt[] {
  const id = runId ?? domain.activeRunId
  return Object.values(domain.attempts)
    .filter((a) => a.runId === id)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

export function attemptsForSubtask(domain: DomainState, subtaskId: ID, runId?: ID): Attempt[] {
  return attemptsOf(domain, runId).filter((a) => a.subtaskId === subtaskId)
}

/** The attempt a panel should show for a subtask: the user's explicit pick,
    else the newest attempt that is not invalidated, else the newest. */
export function resolveAttempt(domain: DomainState, subtaskId: ID, override?: ID): Attempt | undefined {
  const all = attemptsForSubtask(domain, subtaskId)
  if (all.length === 0) return undefined
  if (override) {
    const found = all.find((a) => a.id === override)
    if (found) return found
  }
  const live = all.filter((a) => a.status !== 'invalidated')
  return (live.length ? live : all)[live.length ? live.length - 1 : all.length - 1]
}

export function verificationOf(domain: DomainState, attempt: Attempt | undefined): Verification | undefined {
  return attempt?.verificationId ? domain.verifications[attempt.verificationId] : undefined
}

/* ---------------- workflow projection ---------------- */

export type NodeStatus = 'pending' | 'running' | 'completed' | 'accepted' | 'rejected' | 'rolled-back' | 'awaiting-evidence' | 'blocked'

export interface NodeProjection {
  subtask: Subtask
  status: NodeStatus
  hasReplay: boolean
  attemptCount: number
  latestAttempt?: Attempt
}

export function workflowReady(domain: DomainState): boolean {
  return !!domain.activeRunId && domain.events.some(e => e.runId === domain.activeRunId && e.type === 'WORKFLOW_READY')
}

export function nodeProjection(domain: DomainState): NodeProjection[] {
  if (!workflowReady(domain)) return []
  const runId = domain.activeRunId
  return subtasksOf(domain).map((subtask) => {
    const attempts = attemptsForSubtask(domain, subtask.id, runId)
    const committed = attempts.some((a) => a.status === 'accepted')
    const anyRunning = attempts.some((a) => ['running', 'executed', 'verifying', 'pending'].includes(a.status))
    const last = attempts[attempts.length - 1]
    let status: NodeStatus = 'pending'
    if (committed) status = 'accepted'
    else if (last?.status === 'completed') status = 'completed'
    else if (last?.status === 'blocked') status = 'blocked'
    else if (last?.status === 'awaiting-evidence') status = 'awaiting-evidence'
    else if (anyRunning) status = 'running'
    else if (last?.status === 'rejected') status = 'rejected'
    else if (attempts.some((a) => a.status === 'rolled-back')) status = 'rolled-back'
    return {
      subtask,
      status,
      hasReplay: attempts.some((a) => a.kind === 'replay'),
      attemptCount: attempts.length,
      latestAttempt: last,
    }
  })
}

export function activeSubtaskIds(domain: DomainState): ID[] {
  const runId = domain.activeRunId
  const set = new Set<ID>()
  for (const a of attemptsOf(domain, runId)) {
    if (['running', 'executed', 'verifying', 'pending'].includes(a.status)) set.add(a.subtaskId)
  }
  return [...set]
}

/* ---------------- Gantt model ---------------- */

export interface GanttBar {
  id: string
  lane: 'execution' | 'distillation' | 'verification'
  subtaskId: ID
  attemptId: ID
  label: string
  kind: 'exec' | 'bootstrap' | 'contextual' | 'verification'
  start: number
  end: number         /* elapsed or recorded end */
  progressEnd?: number /* NOW for in-flight bars */
  status: 'running' | 'done' | 'planned' | 'reverted' | 'stopped'
  /** Recorded retrieval and distillation intervals. */
  traceStages?: { retrieval: { start: number; end: number }; distillation?: { start: number; end: number } }
  attemptKind: Attempt['kind']
  verificationDecision?: Verification['decision'] | 'PENDING'
  verificationError?: string
  /** Recorded elapsed time at which the student execution emitted EXECUTION_FINISHED. */
  executionFinishedAt?: number
  /** True only after the execution itself emitted EXECUTION_FINISHED. */
  executionFinished?: boolean
}

export interface GanttMilestone {
  id: string
  subtaskId: ID
  attemptId: ID
  at: number
  decision: Verification['decision'] | 'REPAIRED' | 'ROLLBACK' | 'REPLAY' | 'PENDING' | 'WAITING' | 'BASELINE_READY' | 'BASELINE_CHECK'
  verificationId?: ID
}

/** Planning belongs to the run, before any subtask or attempt exists. */
export interface PlanningBar {
  id: string
  lane: 'planning'
  kind: 'planning'
  label: string
  start: number
  end: number
  status: 'running' | 'done' | 'stopped'
  subtaskId?: never
  attemptId?: never
  traceStages?: never
  executionFinished?: never
  executionFinishedAt?: never
  verificationDecision?: never
}

export type TimelineBar = GanttBar | PlanningBar

export interface GanttModel {
  bars: TimelineBar[]
  milestones: GanttMilestone[]
  totalMs: number
  startMs: number
  now: number
}

export function ganttModel(domain: DomainState, now: number): GanttModel {
  const bars: TimelineBar[] = []
  const milestones: GanttMilestone[] = []
  const run = activeRunOf(domain)
  const startMs = run?.startedAt ?? 0
  const stoppedAt = run && ['completed', 'failed', 'blocked'].includes(run.status)
    ? Math.max(startMs, ...domain.events.filter(e => e.runId === run.id).map(e => e.elapsedAt))
    : now
  // A completed run can resume for a manual replay. Its earlier endedAt is
  // historical and must not clip the new attempt while the run is active.
  const clock = Math.min(now, run?.status === 'completed' ? run.endedAt ?? stoppedAt : stoppedAt)
  const subtasks = subtasksOf(domain)
  const attempts = attemptsOf(domain)
  const events = domain.events.filter(e => e.runId === run?.id)

  let planning: PlanningBar | undefined
  for (const event of events) {
    if (event.elapsedAt > clock) continue
    const native = event.payload.backendEvent as { type: string; payload: { status?: string } } | undefined
    if (!native) continue
    if (native.type === 'PLANNING_STARTED') {
      if (planning) { planning.end = event.elapsedAt; planning.status = 'stopped' }
      planning = { id: `${event.id}/planning`, kind: 'planning', lane: 'planning', label: 'Subtask planning',
        start: event.elapsedAt, end: clock, status: 'running' }
      bars.push(planning)
    } else if (planning && (native.type === 'WORKFLOW_READY'
      || native.type === 'RUN_STATUS_CHANGED' && ['completed', 'failed', 'blocked'].includes(native.payload.status ?? ''))) {
      planning.end = event.elapsedAt
      planning.status = native.type === 'WORKFLOW_READY' ? 'done' : 'stopped'
      planning = undefined
    }
  }

  for (const attempt of attempts) {
    const subtask = subtasks.find(s => s.id === attempt.subtaskId)
    if (!subtask) continue
    const reverted = ['rolled-back', 'invalidated'].includes(attempt.status)
    const cancelledAt = reverted ? Math.min(clock, ...events.filter(event => {
      const source = event.payload.backendEvent as any
      return source?.type === 'ROLLBACK_COMPLETED' && source.payload.attemptId === attempt.id
    }).map(event => event.elapsedAt)) : clock
    const finished = events.find(e => e.type === 'EXECUTION_FINISHED' && e.payload.attemptId === attempt.id)
    // Fix the endpoint when the recorded execution-completion event arrives.
    if (attempt.execStart !== undefined && attempt.execStart <= clock) {
      const executionFinishedAt = finished?.elapsedAt
      const stopped = attempt.status === 'blocked'
      const end = Math.max(attempt.execStart, Math.min(clock, executionFinishedAt ?? (stopped ? attempt.execEnd : undefined) ?? cancelledAt))
      bars.push({ id: `${attempt.id}/exec`, lane: 'execution', subtaskId: attempt.subtaskId,
        attemptId: attempt.id, label: `${attempt.subtaskId} ${subtask.label}`, kind: 'exec',
        start: attempt.execStart, end, progressEnd: end,
        status: reverted ? 'reverted' : finished ? 'done' : stopped ? 'stopped' : 'running', attemptKind: attempt.kind,
        executionFinishedAt, executionFinished: executionFinishedAt !== undefined })
    }

    // Only recorded retrieval/distillation work gets a bar. A replay references
    // the original lesson without duplicating its time interval.
    const precise = domain.backend?.traceGuidance ? domain.backend.guidanceByAttempt?.[attempt.id] ?? domain.backend.guidance?.[attempt.subtaskId] : undefined
    for (const [kind, guidance] of [['contextual', precise]] as const) {
      if (!guidance?.sourceAttemptId && guidance?.retrievalStartedAt !== undefined && guidance.retrievalStartedAt <= clock) {
        const start = guidance.retrievalStartedAt
        const end = Math.max(start, Math.min(clock, guidance.preparationEndedAt ?? guidance.distillationEndedAt
          ?? (guidance.distillationStartedAt === undefined ? guidance.retrievalEndedAt : undefined) ?? clock))
        const retrievalEnd = Math.max(start, Math.min(end, guidance.retrievalEndedAt ?? end))
        const distillationStart = guidance.distillationStartedAt
        bars.push({ id: `${attempt.id}/exp`, lane: 'distillation', kind,
          subtaskId: attempt.subtaskId, attemptId: attempt.id, attemptKind: attempt.kind,
          label: `Precise retrieval & distillation · ${attempt.subtaskId}`, start, end,
          status: guidance.phase === 'failed' ? 'stopped' : ['ready', 'skipped'].includes(guidance.phase) ? 'done' : 'running',
          traceStages: { retrieval: { start, end: retrievalEnd },
            ...(distillationStart !== undefined && distillationStart <= clock
              ? { distillation: { start: distillationStart, end: Math.max(distillationStart, end) } } : {}) },
        })
      }
    }

    const verification = attempt.verificationId ? domain.verifications[attempt.verificationId] : undefined
    const verificationStarted = events.find(e => e.type === 'VERIFY_STARTED' && (e.payload as any).attemptId === attempt.id)
    if (verification) {
      milestones.push({ id: `${attempt.id}/ver`, subtaskId: attempt.subtaskId, attemptId: attempt.id,
        at: verification.at, decision: verification.decision, verificationId: verification.id })
    }
    /* Verification has its own recorded interval, separate from execution
       completion and the subsequent state-commit milestone. */
    if (verificationStarted || verification) {
      const verifyStart = verificationStarted?.elapsedAt ?? Math.max(startMs, (verification?.at ?? clock))
      const verifyEnd = verification?.at ?? attempt.verificationFailure?.at ?? clock
      if (verifyStart <= clock && verifyEnd >= verifyStart) {
        bars.push({ id: `${attempt.id}/verify`, lane: 'verification', subtaskId: attempt.subtaskId,
          attemptId: attempt.id, label: `Verification · ${attempt.subtaskId}`, kind: 'verification',
          start: verifyStart, end: Math.max(verifyStart, Math.min(clock, verifyEnd)), progressEnd: Math.min(clock, verifyEnd),
          status: reverted ? 'reverted' : verification || attempt.verificationFailure ? 'done' : 'running', attemptKind: attempt.kind,
          verificationError: attempt.verificationFailure?.reason, verificationDecision: verification?.decision ?? 'PENDING' })
      }
    }
  }

  // Fixed normal-run horizon. Only extend in coarse blocks when a replay or
  // evidence wait exceeds it; advancing an idle clock must not shrink history.
  const block = 30_000
  const maxEnd = Math.max(startMs + 60_000, clock, ...bars.map(b => b.end), ...milestones.map(m => m.at))
  const totalMs = Math.ceil((maxEnd - startMs) / block) * block
  return { bars, milestones, totalMs, startMs, now: clock }
}

/* ---------------- C3 verification ---------------- */

export interface RepairLogEntry {
  id: ID
  at: number
  title: string
  detail?: string
  kind: 'located' | 'rollback' | 'replay' | 'repaired' | 'feedback' | 'intervention' | 'blocked'
  targetAttemptId?: ID
  eventId: ID
}

export function repairLog(domain: DomainState): RepairLogEntry[] {
  const out: RepairLogEntry[] = []
  for (const event of domain.events) {
    if (event.runId !== domain.activeRunId) continue
    const source = event.payload.backendEvent as any
    const detail = source?.payload
    const labels: Record<string, string> = {
      ROLLBACK_STARTED: 'Restoring checkpoint', ROLLBACK_COMPLETED: 'Checkpoint restored',
      ROLLBACK_FAILED: 'Checkpoint restore failed', REPLAY_STARTED: 'Replay with prepared experience',
      SUBTASK_EXECUTION_FAILED: 'Execution failed', REPLAY_EXHAUSTED: 'Replay budget exhausted',
    }
    if (source && labels[source.type]) out.push({ id: event.id, at: event.elapsedAt, eventId: event.id,
      kind: source.type.includes('FAILED') || source.type.includes('EXHAUSTED') ? 'blocked' : source.type.startsWith('REPLAY') ? 'replay' : 'rollback',
      title: `${detail.subtaskId} · ${labels[source.type]}`, detail: `Attempt ${detail.attemptNumber} · checkpoint ${detail.checkpointId}`,
      targetAttemptId: detail.attemptId })
    if (source?.type === 'SUBTASK_COMMITTED' && detail.attemptNumber > 1) out.push({
      id: event.id, at: event.elapsedAt, eventId: event.id, kind: 'repaired',
      title: `${detail.subtaskId} replay committed (attempt ${detail.attemptNumber})`, targetAttemptId: detail.attemptId,
    })
    if (source?.type === 'UTILITY_FEEDBACK_RECORDED' && detail.feedback) {
      const feedback = detail.feedback
      out.push({ id: event.id, at: event.elapsedAt, eventId: event.id, kind: 'feedback',
        title: `Utility ${feedback.delta > 0 ? '+' : ''}${feedback.delta.toFixed(2)} → ${feedback.traceId}`,
        detail: feedback.detail, targetAttemptId: feedback.attemptId })
    }
    if (event.type === 'VERIFY_DECIDED') {
      const verification = event.payload.verification as Verification
      if (verification.decision === 'REJECT') out.push({
        id: event.id, at: event.elapsedAt, eventId: event.id, kind: 'located',
        title: `${verification.model ?? 'Verifier'} rejected ${verification.subtaskId}`, detail: verification.reason,
        targetAttemptId: verification.attemptId,
      })
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

/* ---------------- misc ---------------- */

export function fmtElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1_000).toFixed(1)}s`
}

export function eventsOfRun(domain: DomainState): EngineEvent[] {
  const runId = domain.activeRunId
  return domain.events.filter((e) => e.runId === runId)
}
