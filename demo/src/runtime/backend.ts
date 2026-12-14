import type { Command, RunInspection, TaskCandidate } from '../domain/commands'
import type { BenchmarkId, DomainState, EngineEvent, WorkbenchState } from '../domain/types'
import { applyDomainEvent, applyViewAction, type ViewAction } from '../domain/reducer'
import { DEFAULT_PROMPT, ENVIRONMENT_ID, liveConfig, type BackendEvent } from './projection'
import { benchmarkFromTaskId, benchmarkInfo } from './benchmarks'
import { EVENT_POLL_MS, TIMELINE_BUFFER_MS, TimelineClock } from './timelineClock'

export function emptyBackendDomain(): DomainState {
  return {
    tasks: { [ENVIRONMENT_ID]: { id: ENVIRONMENT_ID, name: 'Task', prompt: '', subtasks: [] } },
    utility: {},
    runs: {}, attempts: {}, verifications: {}, utilityLedger: {},
    events: [], messages: [], sequence: 0,
    backend: { files: [], subtaskFiles: {}, tools: [] },
  }
}

export class BackendEngine {
  state: WorkbenchState = {
    domain: emptyBackendDomain(),
    view: {
      currentSubtaskId: '', attemptSelection: {}, mode: 'live', followExecution: true,
      promptDraft: DEFAULT_PROMPT, benchmarkDraft: 'mcpmark', configDraft: liveConfig,
      drawer: null,
    },
  }
  now = 0
  revision = 0
  running = false
  selectedRunId?: string
  loadingRunId?: string
  runLoadError?: { runId: string; message: string; inspection?: RunInspection }
  private listeners = new Set<() => void>()
  private timer?: ReturnType<typeof setTimeout>
  private controller = new AbortController()
  private epoch = 0
  private after = 0
  private busy = false
  private runConfig = liveConfig
  private runBenchmark: BenchmarkId = 'mcpmark'
  private traceGuidance = false
  private kevVerification = false
  private submissionId?: string
  private timeline = new TimelineClock()
  private timelineRunId?: string

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = () => this.state
  // Interpolate received batches; never extrapolate an unfinished bar past them.
  timelineNow() {
    return this.running ? this.timeline.read() : this.now
  }
  private confirmTimeline(through: number) {
    const runId = this.state.domain.activeRunId
    if (!runId) return
    if (this.timelineRunId !== runId) {
      this.timelineRunId = runId
      this.timeline.reset(Math.max(0, through - TIMELINE_BUFFER_MS))
    }
    this.timeline.confirm(through)
  }
  private notify() { this.revision++; this.listeners.forEach(listener => listener()) }
  applyView(action: ViewAction) {
    if (this.busy && action.type === 'SET_BENCHMARK') return
    this.state = applyViewAction(this.state, action); this.notify()
  }
  note(text: string, role: 'user' | 'agent' = 'agent') {
    this.state = { ...this.state, domain: { ...this.state.domain, messages: [...this.state.domain.messages, {
      id: crypto.randomUUID(), runId: this.state.domain.activeRunId, role, text, at: this.now,
    }] } }
    this.notify()
  }
  dispose() {
    clearTimeout(this.timer); this.controller.abort()
    this.loadingRunId = undefined
    this.running = this.busy = false
  }

  dispatch(command: Command): { ok: boolean; message?: string } {
    if (this.state.view.mode !== 'live') return { ok: false, message: 'Return to live mode first.' }
    if (command.type === 'CLEAR_RUN') {
      if (this.busy) return { ok: false, message: 'Wait for the student run to finish before resetting.' }
      this.selectedRunId = undefined; this.loadingRunId = undefined; this.runLoadError = undefined
      this.state = { ...this.state, domain: emptyBackendDomain() }; this.now = 0; this.notify()
      return { ok: true }
    }
    if (command.type === 'START_RUN') {
      if (this.busy) return { ok: false, message: 'A task is already running.' }
      if (!this.state.view.promptDraft.trim()) return { ok: false, message: 'Enter a task first.' }
      if (!command.autoEnvironment && command.taskId) {
        const benchmark = this.state.view.benchmarkDraft
        const valid = benchmark === 'toolsandbox' ? /^toolsandbox\/[a-zA-Z0-9_]+$/.test(command.taskId)
          : benchmark === 'appworld' && /^appworld\/[a-zA-Z0-9_-]+$/.test(command.taskId)
        if (!valid || command.taskId.endsWith('/environment')) return { ok: false, message: 'Choose an official task for this benchmark.' }
      }
      if (!command.autoEnvironment && this.state.view.benchmarkDraft !== 'mcpmark') {
        if (command.files?.length) return { ok: false, message: `${benchmarkInfo(this.state.view.benchmarkDraft).label} tasks do not accept file attachments.` }
      }
      this.running = true
      this.busy = true
      void this.start(command.files ?? [], command.onSubmitted, command.taskId, command.autoEnvironment, command.onCandidates)
      return { ok: true }
    }
    if (command.type === 'OPEN_RUN') {
      if (this.busy) return { ok: false, message: 'Wait for this run to finish before opening another execution.' }
      this.busy = true
      this.selectedRunId = this.loadingRunId = command.runId
      this.runLoadError = undefined
      this.notify()
      void this.openRun(command.runId, command.inspection)
      return { ok: true }
    }
    if (command.type === 'RESUME_AFTER') {
      if (this.busy) return { ok: false, message: 'Wait for this run to stop before resuming a snapshot.' }
      if (!this.state.domain.backend?.snapshots?.[command.subtaskId]?.resumable) return { ok: false, message: 'No restorable snapshot is available for this step.' }
      this.busy = true; this.running = true
      void this.resumeAfter(command.subtaskId)
      return { ok: true }
    }
    return { ok: false, message: 'Unsupported run command.' }
  }

  private emit(type: EngineEvent['type'], payload: Record<string, unknown>, at: number) {
    const sequence = this.state.domain.sequence + 1
    const runId = (payload.backendEvent as BackendEvent | undefined)?.runId ?? this.state.domain.activeRunId
    this.state = { ...this.state, domain: applyDomainEvent(this.state.domain, {
      id: `${runId ?? 'local'}/event-${sequence}`, runId,
      sequence, elapsedAt: at, type, payload,
    }) }
    this.now = Math.max(this.now, at)
  }

  private async request(path: string, init?: RequestInit) {
    const response = await fetch(`/api${path}`, { ...init, signal: this.controller.signal,
      headers: { ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...init?.headers } })
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new Error(typeof error.detail === 'string' ? error.detail : `Backend request failed (${response.status}).`)
    }
    return response.json()
  }

  private ingest(event: BackendEvent) {
    if (event.sequence <= this.after) return
    if (!this.epoch) this.epoch = Date.parse(event.occurredAt)
    const at = Math.max(0, Date.parse(event.occurredAt) - this.epoch)
    if (event.type === 'RUN_CREATED') {
      this.runBenchmark = benchmarkFromTaskId(event.payload.run.taskId)
      this.traceGuidance = !!event.payload.run.config.traceGuidance
      this.kevVerification = !!event.payload.run.config.kevVerification
      event = { ...event, payload: { ...event.payload, submissionId: this.submissionId } }
    }
    // Archive records remain unchanged on disk. Invalid old decisions are shown
    // as a legacy error, never recast as a valid binary verdict.
    if (event.type === 'VERIFICATION_COMPLETED' && !['ACCEPT', 'REJECT'].includes(event.payload.decision)) {
      event = { ...event, type: 'VERIFICATION_FAILED', payload: { ...event.payload, reason: 'legacy_non_binary_decision' } }
    }
    this.emit(event.type === 'WORKFLOW_READY' ? 'WORKFLOW_READY' : 'BACKEND_EVENT', { backendEvent: event, source: 'student' }, at)
    if ((event.type === 'SUBTASK_STARTED' && !this.traceGuidance && !this.kevVerification) || event.type === 'SUBTASK_EXECUTION_STARTED') {
      const subtaskId = event.payload.subtaskId
      const ordinal = event.payload.attemptNumber ?? 1
      const id = event.payload.attemptId ?? `${event.runId}/${subtaskId}/a1`
      this.emit('EXECUTION_STARTED', { source: 'student', attempt: {
        id, runId: event.runId, subtaskId, checkpointId: event.payload.checkpointId,
        ordinal, kind: ordinal > 1 ? 'replay' : 'initial', status: 'running',
        replayOf: ordinal > 1 ? `${event.runId}/${subtaskId}/a${ordinal - 1}` : undefined,
        at: this.state.domain.attempts[id]?.at ?? at, execStart: at,
      } }, at)
    } else if (event.type === 'SUBTASK_EXECUTION_COMPLETED' || event.type === 'SUBTASK_EXECUTION_INTERRUPTED' || (event.type === 'SUBTASK_COMPLETED' && !this.kevVerification)) {
      this.emit('EXECUTION_FINISHED', { source: event.payload.source === 'system' ? 'system' : 'student',
        attemptId: event.payload.attemptId ?? `${event.runId}/${event.payload.subtaskId}/a1`, verificationRequired: this.kevVerification,
        outcome: event.payload.outcome,
      }, at)
    } else if (event.type === 'VERIFICATION_STARTED') {
      this.emit('VERIFY_STARTED', { attemptId: event.payload.attemptId }, at)
    } else if (event.type === 'VERIFICATION_COMPLETED') {
      const p = event.payload
      this.emit('VERIFY_DECIDED', { verification: {
        id: `${p.attemptId}/verification`, runId: event.runId, attemptId: p.attemptId, subtaskId: p.subtaskId,
        decision: p.decision, reason: p.reason, model: p.model, probabilities: p.probabilities, requirements: p.requirements,
        acceptThreshold: p.acceptThreshold, latencyMs: p.latencyMs,
        maxReplays: p.maxReplays, at,
      } }, at)
    }
    this.after = event.sequence
    this.now = Math.max(this.now, at)
  }

  private async start(files: File[], onSubmitted?: (error?: string) => void, selectedTaskId?: string,
    autoEnvironment = false, onCandidates?: (tasks: TaskCandidate[]) => void) {
    this.selectedRunId = undefined; this.runLoadError = undefined
    this.controller = new AbortController()
    clearTimeout(this.timer)
    this.epoch = 0; this.after = 0; this.now = 0
    const prompt = this.state.view.promptDraft
    const skill = this.state.view.skillDraft
    this.runBenchmark = this.state.view.benchmarkDraft
    let taskId = selectedTaskId ?? benchmarkInfo(this.runBenchmark).environmentId
    let created = false
    const studentModel = this.state.view.configDraft.studentModel
    this.runConfig = { ...this.state.view.configDraft }
    this.submissionId = crypto.randomUUID()
    const messages = [...this.state.domain.messages, { id: this.submissionId, role: 'user' as const, text: prompt, at: 0,
      attachments: files.map(file => ({ name: file.name, size: file.size })) }]
    this.state = { ...this.state, domain: { ...emptyBackendDomain(), messages }, view: { ...this.state.view, mode: 'live', historyEventId: undefined, currentSubtaskId: 'S1', followExecution: true } }
    this.note(files.length ? `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`
      : autoEnvironment ? 'Preparing tools for this task…' : `Starting ${benchmarkInfo(this.runBenchmark).label}…`)
    try {
      let attachments = []
      if (files.length) {
        const form = new FormData()
        for (const file of files) form.append('files', file, file.name)
        attachments = await this.request('/uploads', { method: 'POST', body: form })
      }
      if (autoEnvironment) {
        const resolved = await this.request('/tasks/resolve', { method: 'POST', body: JSON.stringify({
          prompt, config: { studentModel }, attachments, candidateId: selectedTaskId,
        }) })
        if (!resolved.taskId) {
          onCandidates?.(resolved.candidates ?? [])
          throw new Error(resolved.message ?? 'Choose the task that matches the intended initial data.')
        }
        taskId = resolved.taskId
        this.runBenchmark = benchmarkFromTaskId(taskId)
      }
      this.traceGuidance = !skill && ['mcpmark', 'appworld'].includes(this.runBenchmark) && this.runConfig.traceGuidance !== false
      const rollbackSupported = this.runBenchmark === 'appworld' || taskId === 'mcpmark/environment'
        || /^mcpmark\/(filesystem|postgres|notion)\//.test(taskId)
      this.kevVerification = (!!skill || this.traceGuidance) && rollbackSupported && this.runConfig.kevVerification !== false
      const skillSupported = taskId === 'mcpmark/environment' || /^mcpmark\/(filesystem|postgres)\//.test(taskId)
      if (skill && (!skillSupported || !this.kevVerification)) {
        throw new Error('Skill execution requires a MCPMark filesystem or PostgreSQL task with verification enabled.')
      }
      const officialAppWorld = this.runBenchmark === 'appworld'
        && !['appworld/environment', 'appworld/spotify-edm-playlist'].includes(taskId)
      const config = { studentModel, traceGuidance: this.traceGuidance, kevVerification: this.kevVerification,
        ...(officialAppWorld ? { executionOnly: false } : autoEnvironment ? { executionOnly: true } : {}) }
      const run = await this.request('/runs', { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID(), taskId, prompt, config, attachments,
        ...(skill ? { skill: { id: skill.id, version: skill.version },
          ...(skill.followUpdates ? { followSkillUpdates: true } : {}) } : {}),
      }) })
      created = true
      this.selectedRunId = run.id
      this.notify()
      await this.request(`/runs/${run.id}/start`, { method: 'POST' })
      if (skill && !skill.followUpdates && this.state.view.skillDraft === skill) this.applyView({ type: 'SET_EXECUTION_SKILL' })
      onSubmitted?.()
      await this.poll(run.id)
    } catch (error) {
      this.running = false; this.busy = false
      if (autoEnvironment && !created) this.state = { ...this.state, domain: { ...this.state.domain,
        messages: this.state.domain.messages.filter(message => message.id !== this.submissionId) } }
      const message = error instanceof Error ? error.message : 'Unable to start the backend task.'
      onSubmitted?.(message)
      if (!this.controller.signal.aborted) this.note(message)
    }
  }

  private async openRun(runId: string, inspection?: RunInspection) {
    this.controller.abort()
    const controller = new AbortController()
    this.controller = controller
    clearTimeout(this.timer)
    try {
      const run = await this.request(`/runs/${encodeURIComponent(runId)}`)
      if (controller.signal.aborted) return
      const events: BackendEvent[] = []
      let after = 0
      let requestedAt = Date.now()
      while (true) {
        requestedAt = Date.now()
        const page = await this.request(`/runs/${encodeURIComponent(runId)}/events?after=${after}&limit=1000`)
        if (controller.signal.aborted) return
        events.push(...page.events)
        if (page.events.length < 1000) break
        after = page.events[page.events.length - 1].sequence
      }
      this.epoch = 0; this.after = 0; this.now = 0; this.submissionId = undefined
      this.runBenchmark = benchmarkFromTaskId(run.taskId)
      this.traceGuidance = !!run.config.traceGuidance
      this.kevVerification = !!run.config.kevVerification
      this.runConfig = { ...liveConfig, ...run.config }
      this.state = { ...this.state, domain: emptyBackendDomain(), view: { ...this.state.view,
        mode: 'live', historyEventId: undefined, currentSubtaskId: 'S1', attemptSelection: {}, followExecution: true } }
      for (const event of events) this.ingest(event)
      if (inspection) {
        const subtasks = this.state.domain.tasks[run.taskId]?.subtasks ?? []
        if (subtasks.some(step => step.id === inspection.subtaskId)) {
          this.state = applyViewAction(this.state, { type: 'SELECT_SUBTASK', subtaskId: inspection.subtaskId })
          const attempt = inspection.attemptId ? this.state.domain.attempts[inspection.attemptId] : undefined
          if (attempt?.subtaskId === inspection.subtaskId) this.state = applyViewAction(this.state,
            { type: 'SELECT_ATTEMPT', subtaskId: inspection.subtaskId, attemptId: attempt.id })
        }
        this.state = applyViewAction(this.state, { type: 'SET_FOLLOW', follow: inspection.followExecution })
        if (this.state.domain.events.some(event => event.id === inspection.historyEventId)) {
          this.state = applyViewAction(this.state, { type: 'SET_HISTORY_EVENT', eventId: inspection.historyEventId! })
        }
      }
      this.loadingRunId = undefined
      this.running = this.busy = (this.state.domain.runs[runId]?.status ?? run.status) === 'running'
      this.confirmTimeline(Math.max(this.now, this.epoch ? requestedAt - this.epoch : 0))
      this.notify()
      if (this.running) void this.poll(runId)
    } catch (error) {
      if (controller.signal.aborted) return
      this.loadingRunId = undefined
      this.running = this.busy = false
      this.runLoadError = { runId, inspection, message: error instanceof Error ? error.message : 'Unable to open this execution.' }
      this.notify()
    }
  }

  private async resumeAfter(subtaskId: string) {
    this.controller = new AbortController()
    clearTimeout(this.timer)
    try {
      const parentId = this.state.domain.activeRunId!
      const run = await this.request(`/runs/${parentId}/resume`, { method: 'POST',
        body: JSON.stringify({ requestId: crypto.randomUUID(), subtaskId }) })
      this.selectedRunId = run.id
      this.notify()
      await this.request(`/runs/${run.id}/start`, { method: 'POST' })
      this.epoch = 0; this.after = 0; this.now = 0; this.submissionId = undefined
      this.runBenchmark = benchmarkFromTaskId(run.taskId)
      this.traceGuidance = !!run.config.traceGuidance
      this.kevVerification = !!run.config.kevVerification
      this.runConfig = { ...liveConfig, studentModel: run.config.studentModel, traceGuidance: this.traceGuidance, kevVerification: this.kevVerification }
      this.state = { ...this.state, domain: emptyBackendDomain(), view: { ...this.state.view,
        benchmarkDraft: this.runBenchmark, currentSubtaskId: subtaskId, followExecution: true, mode: 'live', historyEventId: undefined } }
      await this.poll(run.id)
    } catch (error) {
      this.running = false; this.busy = false
      this.note(error instanceof Error ? error.message : 'Unable to resume this snapshot.')
    }
  }

  private async poll(runId: string) {
    if (this.controller.signal.aborted) return
    const startedAt = performance.now()
    let failed = false
    try {
      if (this.state.domain.backend?.executionStatus !== 'completed') {
        const requestedAt = Date.now()
        const page = await this.request(`/runs/${runId}/events?after=${this.after}`)
        for (const event of page.events) this.ingest(event)
        const last = page.events[page.events.length - 1] as BackendEvent | undefined
        const lastAt = last ? Date.parse(last.occurredAt) - this.epoch : 0
        // A full page may still have an undisclosed completion in the next batch.
        // Request time, not response time, excludes time spent waiting for the reply.
        this.confirmTimeline(Math.max(lastAt, page.events.length < 100 && this.epoch ? requestedAt - this.epoch : 0))
      }
      if (this.epoch) this.now = Math.max(this.now, Date.now() - this.epoch)
      const run = this.state.domain.runs[runId]
      this.busy = !run || !['completed', 'failed', 'blocked'].includes(run.status)
      this.running = this.busy
      this.state = { ...this.state, domain: { ...this.state.domain, backend: { ...this.state.domain.backend!, connectionError: undefined } } }
      this.notify()
    } catch (error) {
      if (this.controller.signal.aborted) return
      failed = true
      this.state = { ...this.state, domain: { ...this.state.domain, backend: { ...this.state.domain.backend!, connectionError: 'Connection interrupted. Reconnecting…' } } }
      this.notify()
    }
    // Keep the polling cadence independent of request latency, with one request at a time.
    if (this.running) this.timer = setTimeout(() => { void this.poll(runId) },
      failed ? 1000 : Math.max(16, EVENT_POLL_MS - (performance.now() - startedAt)))
  }
}
