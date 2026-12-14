import type { ConsoleMessage, DomainState, LiveGuidance, RunConfig, UtilityFeedback } from '../domain/types'
import { benchmarkFromTaskId, benchmarkInfo } from './benchmarks'

export const ENVIRONMENT_ID = 'mcpmark/environment'
export const DEFAULT_PROMPT = `You need to split a large text file into multiple smaller files with equal character counts. The task involves creating a new directory and splitting the content into exactly 3 files.

1. Create a new directory named split in the test directory
2. Split the file large_file.txt into exactly 3 files with similar character counts (maximum character difference of 100 between any two files)
3. Name the files as split_01.txt, split_02.txt, split_03.txt in the split directory`

export interface BackendEvent {
  runId: string
  sequence: number
  occurredAt: string
  type: string
  payload: Record<string, any>
}

export const liveConfig: RunConfig = {
  studentModel: 'qwen3-4b', traceGuidance: true, kevVerification: true,
}

export function projectBackendEvent(domain: DomainState, event: BackendEvent, at: number): DomainState {
  const state = { ...domain, backend: { ...domain.backend } }
  const p = event.payload
  const runId = event.runId
  const guidance = (patch: Partial<LiveGuidance>) => {
    const id = p.attemptId ?? `${runId}/${p.subtaskId}/a1`
    const item: LiveGuidance = { phase: 'retrieving', ...state.backend.guidanceByAttempt?.[id], attemptNumber: p.attemptNumber ?? 1, ...patch }
    if (p.executionMode) item.executionMode = p.executionMode
    if (p.purpose) item.purpose = p.purpose
    state.backend.guidanceByAttempt = { ...state.backend.guidanceByAttempt, [id]: item }
    state.backend.guidance = { ...state.backend.guidance, [p.subtaskId]: item }
  }
  const initialGuidance = (patch: Partial<LiveGuidance>) => {
    state.backend.initialGuidance = { ...state.backend.initialGuidance, [p.subtaskId]: {
      phase: 'retrieving', ...state.backend.initialGuidance?.[p.subtaskId], attemptNumber: 1, ...patch,
    } }
  }
  const message = (text: string, role: 'agent' | 'user' = 'agent', details: Partial<ConsoleMessage> = {}) => {
    state.messages = [...state.messages, { id: `backend-${runId}-${event.sequence}`, runId, at, text, role, benchmark: state.backend.benchmark, ...details }]
  }
  if (event.type === 'RUN_CREATED') {
    const run = p.run
    state.backend.benchmark = benchmarkFromTaskId(run.taskId)
    state.backend.executionOnly = !!run.config.executionOnly
    state.backend.traceGuidance = !!run.config.traceGuidance
    state.backend.kevVerification = !!run.config.kevVerification
    state.backend.guidance = {}
    state.backend.guidanceByAttempt = {}
    state.backend.initialGuidance = {}
    state.backend.resumeFrom = run.resumeFrom ?? undefined
    state.utility = {}; state.utilityLedger = {}
    state.activeRunId = runId
    state.runs = { ...state.runs, [runId]: {
      id: runId, taskId: run.taskId, prompt: run.prompt,
      config: { ...liveConfig, ...run.config, traceGuidance: !!run.config.traceGuidance, kevVerification: !!run.config.kevVerification }, status: 'idle', startedAt: 0,
      parentRunId: run.resumeFrom?.runId,
      skill: run.skill ?? undefined,
    } }
    state.tasks = { ...state.tasks, [run.taskId]: { id: run.taskId, name: `${run.taskId.split('/')[1] ?? 'MCP'} task`, prompt: run.prompt, subtasks: [] } }
    const pendingMessage = state.messages.find(item => item.id === p.submissionId && item.role === 'user')
    if (pendingMessage) state.messages = state.messages.map(item => item.id === p.submissionId ? { ...item, runId, text: run.prompt, attachments: run.attachments ?? item.attachments } : item)
    else message(run.prompt, 'user', { attachments: run.attachments })
  } else if (event.type === 'ENVIRONMENT_PREPARING') {
    message(`Preparing the ${benchmarkInfo(state.backend.benchmark).label} environment…`)
  } else if (event.type === 'ENVIRONMENT_READY') {
    state.backend.userSimulatorModel = p.userSimulator?.model
    message(`${p.benchmark ? benchmarkInfo(p.benchmark).label : p.service} environment ready. The student can now use its tools.`)
  } else if (event.type === 'PLANNING_STARTED') {
    message('The student is planning the task…')
  } else if (event.type === 'PLANNING_RETRY') {
    message('The plan could not be read. Asking the student to correct its format…')
  } else if (event.type === 'MODEL_REQUESTED') {
    state.backend.pendingModel = { subtaskId: p.subtaskId ?? undefined, turn: p.turn }
  } else if (event.type === 'MODEL_RESPONDED') {
    state.backend.pendingModel = undefined
    state.backend.studentResponseModel = p.response?.model ?? p.model ?? state.backend.studentResponseModel
    const content = p.response?.choices?.[0]?.message?.content
    if (p.phase !== 'planning' && typeof content === 'string' && content.trim()) {
      message(content, 'agent', { kind: 'model-output', subtaskId: p.subtaskId ?? undefined, turn: p.turn,
        studentModel: p.response?.model ?? p.model ?? state.runs[runId]?.config.studentModel })
    }
  } else if (event.type === 'USER_MODEL_REQUESTED') {
    state.backend.pendingUserModel = true
  } else if (event.type === 'USER_MESSAGE') {
    state.backend.pendingUserModel = false
    if (!p.initial) message(p.content, 'user', { kind: 'simulated-user', actor: 'user-simulator' })
  } else if (event.type === 'EVALUATION_COMPLETED') {
    state.backend.evaluation = p.evaluation
    message(`ToolSandbox official score: ${Number(p.evaluation.similarity).toFixed(4)}.`)
  } else if (event.type === 'OFFICIAL_EVALUATION_STARTED') {
    state.backend.officialEvaluationStatus = 'running'
    message('Running AppWorld official checks…')
  } else if (event.type === 'SCENARIO_STAGE_READBACK' && p.tool === 'spotify__show_playlist' && p.attemptId && Array.isArray(p.result?.songs)) {
    state.backend.playlistReadbacks = { ...state.backend.playlistReadbacks, [p.attemptId]: { title: p.result.title, songs: p.result.songs } }
  } else if (event.type === 'SCENARIO_EVALUATED') {
    const checks = p.checks as { name: string; passed: boolean }[]
    state.backend.scenarioEvaluation = { success: p.success, checks }
    message([`AppWorld scenario checks · ${checks.filter(check => check.passed).length}/${checks.length} passed`,
      ...checks.map(check => `${check.passed ? '✓' : '✗'} ${check.name}`)].join('\n'))
  } else if (event.type === 'OFFICIAL_EVALUATION_COMPLETED') {
    state.backend.officialEvaluationStatus = 'completed'
    state.backend.officialEvaluation = { provider: 'appworld', ...p }
    message(`AppWorld official checks: ${p.success ? 'PASSED' : 'FAILED'} (${p.numTests} tests).`)
  } else if (event.type === 'OFFICIAL_EVALUATION_FAILED') {
    state.backend.officialEvaluationStatus = 'failed'
    state.backend.officialEvaluation = { provider: 'appworld', ...p }
    message('AppWorld official evaluation could not finish. No score was produced.')
  } else if (event.type === 'OFFICIAL_EVALUATION_SKIPPED') {
    state.backend.officialEvaluationStatus = 'skipped'
    message(p.reason === 'custom_task' ? 'Custom task: no AppWorld official tests apply.' : 'Execution-only run: official scoring was disabled.')
  } else if (event.type === 'WORKFLOW_READY') {
    const run = state.runs[runId]
    state.tasks = { ...state.tasks, [run.taskId]: { ...state.tasks[run.taskId], subtasks: p.subtasks.map((step: any) => ({
      id: step.id, label: step.title, description: step.instruction, dependsOn: step.dependsOn,
    })) } }
    message(p.subtasks.map((step: any) => `${step.id}: ${step.title}`).join('\n'))
  } else if (event.type === 'SUBTASK_STARTED') {
    state.backend.subtaskResults = { ...state.backend.subtaskResults, [p.subtaskId]: { before: p.checkpoint } }
    if (state.backend.traceGuidance || state.backend.kevVerification) {
      const id = p.attemptId ?? `${runId}/${p.subtaskId}/a1`
      state.attempts = { ...state.attempts, [id]: { id, runId, subtaskId: p.subtaskId,
        ordinal: p.attemptNumber ?? 1, kind: p.attemptNumber > 1 ? 'replay' : 'initial', status: 'pending', at: state.attempts[id]?.at ?? at,
        checkpointId: p.checkpointId, replayOf: p.attemptNumber > 1 ? `${runId}/${p.subtaskId}/a${p.attemptNumber - 1}` : undefined } }
    }
    message(`${p.subtaskId} · ${p.title}`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'INITIAL_RETRIEVAL_STARTED') {
    const id = p.attemptId ?? `${runId}/${p.subtaskId}/a1`
    state.attempts = { ...state.attempts, [id]: { id, runId, subtaskId: p.subtaskId,
      ordinal: 1, kind: 'initial', status: 'pending', at } }
    initialGuidance({ query: p.query, retrievalStartedAt: at })
  } else if (event.type === 'INITIAL_RETRIEVAL_COMPLETED') {
    initialGuidance({ candidateCount: p.candidateCount, retrievalEndedAt: at })
  } else if (event.type === 'INITIAL_DISTILLATION_STARTED') {
    initialGuidance({ phase: 'distilling', distillationStartedAt: at })
  } else if (event.type === 'INITIAL_DISTILLATION_COMPLETED') {
    initialGuidance({ phase: 'ready', renderedExperience: p.renderedExperience,
      experienceSha256: p.experienceSha256, distillationEndedAt: at, preparationEndedAt: at })
  } else if (event.type === 'INITIAL_GUIDANCE_SKIPPED' || event.type === 'INITIAL_GUIDANCE_FAILED') {
    initialGuidance({ phase: event.type === 'INITIAL_GUIDANCE_SKIPPED' ? 'skipped' : 'failed',
      reason: p.reason, failedStage: p.stage, preparationEndedAt: at })
  } else if (event.type === 'TRACE_GUIDANCE_REUSED') {
    const source = state.backend.guidanceByAttempt?.[p.sourceAttemptId]
    guidance({ ...source, attemptNumber: p.attemptNumber, sourceAttemptId: p.sourceAttemptId,
      sourceAttemptNumber: p.sourceAttemptNumber, experienceSha256: p.experienceSha256, reusedAt: at,
      executionMode: 'replay', purpose: 'execution-and-verification', applied: false,
      executionStartedAt: undefined, executionEndedAt: undefined, verificationAvailable: undefined })
    message(p.experienceAvailable === false
      ? `${p.subtaskId} · Replaying without precise experience; no precise experience was prepared.`
      : `${p.subtaskId} · Reusing experience prepared alongside attempt ${p.sourceAttemptNumber}.`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'TRACE_RETRIEVAL_STARTED') {
    guidance({ phase: 'retrieving', query: p.query, stateVersion: p.stateVersion, retrievalStartedAt: at })
    message(`${p.subtaskId} · Searching teacher traces…`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'TRACE_RETRIEVAL_COMPLETED') {
    guidance({ candidateCount: p.candidateCount, fragments: p.fragments, stepCount: p.stepCount,
      fallback: p.fallback, retrievalEndedAt: at })
    state.utility = { ...state.utility }
    for (const fragment of p.fragments) {
      if (fragment.utilityAtRetrieval !== undefined) state.utility[fragment.traceId] = {
        value: fragment.utilityAtRetrieval, feedbackIds: state.utility[fragment.traceId]?.feedbackIds ?? [],
      }
    }
    message(`${p.subtaskId} · Retrieved ${p.fragments.length} fragments (${p.stepCount} execution steps).`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'UTILITY_FEEDBACK_RECORDED') {
    const feedback: UtilityFeedback = { ...p.feedback, at }
    if (!state.utilityLedger[feedback.id]) {
      state.utilityLedger = { ...state.utilityLedger, [feedback.id]: feedback }
      const current = state.utility[feedback.traceId] ?? { value: feedback.oldValue, feedbackIds: [] }
      state.utility = { ...state.utility, [feedback.traceId]: {
        value: feedback.newValue, feedbackIds: [...current.feedbackIds, feedback.id],
      } }
    }
  } else if (event.type === 'TRACE_DISTILLATION_STARTED') {
    guidance({ phase: 'distilling', model: p.model, distillationStartedAt: at })
    message(`${p.subtaskId} · ${p.model} is distilling experience…`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'TRACE_DISTILLATION_COMPLETED') {
    guidance({ phase: 'ready', model: p.model, experience: p.experience,
      renderedExperience: p.renderedExperience, distillationEndedAt: at, preparationEndedAt: at })
  } else if (event.type === 'TRACE_GUIDANCE_SKIPPED') {
    guidance({ phase: 'skipped', reason: p.reason, preparationEndedAt: at })
    message(`${p.subtaskId} · ${p.reason}`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'TRACE_GUIDANCE_FAILED') {
    guidance({ phase: 'failed', reason: p.message, failedStage: p.stage, preparationEndedAt: at })
    message(`${p.subtaskId} · ${p.message}`, 'agent', { subtaskId: p.subtaskId, failed: true })
  } else if (event.type === 'SUBTASK_EXECUTION_STARTED') {
    const experienceApplied = p.contextualExperienceApplied ?? p.experienceApplied
    if (state.backend.traceGuidance) guidance({ executionStartedAt: at, applied: experienceApplied })
    if ((p.attemptNumber ?? 1) === 1 && state.backend.initialGuidance?.[p.subtaskId]) {
      initialGuidance({ applied: !!p.bootstrapExperienceApplied })
    }
    message(`${p.subtaskId} · ${p.executionMode === 'speculative' ? 'Executing alongside retrieval and distillation' : experienceApplied ? 'Executing with distilled experience' : state.runs[runId]?.skill ? 'Executing with Skill' : 'Executing without experience'}.`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'SUBTASK_EXECUTION_COMPLETED' || event.type === 'SUBTASK_EXECUTION_INTERRUPTED') {
    if (state.backend.traceGuidance) guidance({ executionEndedAt: at })
  } else if (event.type === 'SUBTASK_EXECUTION_FAILED') {
    const attempt = state.attempts[p.attemptId]
    if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt, status: 'blocked',
      execEnd: attempt.execEnd ?? at, executionFailure: { reason: p.reason, at } } }
    const endedAt = state.backend.guidanceByAttempt?.[p.attemptId]?.executionEndedAt ?? at
    if (state.backend.traceGuidance) guidance({ executionEndedAt: endedAt })
    message(`${p.subtaskId} · Execution failed: ${p.reason}.`, 'agent', { subtaskId: p.subtaskId, failed: true })
  } else if (event.type === 'VERIFICATION_STARTED') {
    if (state.backend.traceGuidance) guidance({ verificationAvailable: p.guidanceAvailable })
  } else if (event.type === 'ROLLBACK_COMPLETED') {
    const attempt = state.attempts[p.attemptId]
    if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt, status: 'rolled-back', execEnd: attempt.execEnd ?? at } }
    message(`${p.subtaskId} · Restored checkpoint ${p.checkpointId}.`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'REPLAY_STARTED') {
    message(`${p.subtaskId} · Attempt ${p.attemptNumber}: ${p.reusePreparedGuidance ? 'replaying with the experience already prepared in parallel' : 'replay started'}.`, 'agent', { subtaskId: p.subtaskId })
  } else if (event.type === 'VERIFICATION_FAILED') {
    const attempt = state.attempts[p.attemptId]
    if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt, status: 'blocked',
      verificationFailure: { reason: p.reason, at } } }
    message(p.reason === 'legacy_non_binary_decision'
      ? `${p.subtaskId} · Archived run used an invalid non-binary decision. Start a new run with the corrected verifier.`
      : `${p.subtaskId} · Verifier request failed · ${p.reason}`, 'agent', { subtaskId: p.subtaskId, failed: true })
  } else if (event.type === 'VERIFICATION_COMPLETED') {
    message(`${p.subtaskId} · ${p.model ?? 'Verifier'} · ${p.decision} (${p.reason}).`, 'agent', { subtaskId: p.subtaskId, failed: p.decision === 'REJECT' })
  } else if (event.type === 'SUBTASK_COMPLETED') {
    if (state.backend.traceGuidance && !state.backend.kevVerification) guidance({ executionEndedAt: at })
    if (p.snapshot) state.backend.snapshots = { ...state.backend.snapshots, [p.subtaskId]: p.snapshot }
    if (p.files) {
      state.backend.files = p.files
      state.backend.subtaskFiles = { ...state.backend.subtaskFiles, [p.subtaskId]: p.files }
    }
    state.backend.subtaskResults = { ...state.backend.subtaskResults, [p.subtaskId]: {
      ...state.backend.subtaskResults?.[p.subtaskId], summary: p.summary, after: p.checkpoint,
      ...(p.outcome ? { source: p.source, outcome: p.outcome, forced: p.forced, reason: p.reason } : {}),
    } }
    // The final reply is already displayed on MODEL_RESPONDED. Keep a fallback
    // for older event streams that only include the subtask summary.
    const reply = [...state.messages].reverse().find(item => item.runId === runId && item.kind === 'model-output' && item.subtaskId === p.subtaskId && item.text === p.summary)
    message(p.outcome === 'failed'
      ? `${p.subtaskId} ended by the system (${p.reason}). Completion was not confirmed.`
      : `${p.subtaskId} finished.${!reply && p.summary ? ` ${p.summary}` : ''}`,
      'agent', { subtaskId: p.subtaskId, ...(p.outcome === 'failed' ? { failed: true } : {}) })
  } else if (event.type === 'SNAPSHOT_RESTORED') {
    state.backend.snapshots = { ...state.backend.snapshots, [p.subtaskId]: p.snapshot }
    state.attempts = { ...state.attempts }
    for (const subtaskId of p.completedSubtasks) {
      const id = `${runId}/${subtaskId}/a1`
      state.attempts[id] = { id, runId, subtaskId, ordinal: 1, kind: 'initial', status: 'completed', at }
    }
    message(`Restored the state after ${p.subtaskId} from run ${p.sourceRunId}. Earlier subtasks are retained; execution continues with the next step.`)
  } else if (event.type === 'TOOL_CALLED') {
    const actor = p.role === 'user' ? 'user-simulator' : 'agent'
    if (actor === 'user-simulator') state.backend.pendingUserModel = false
    let argumentsValue: unknown = p.call.function.arguments
    try { argumentsValue = JSON.parse(p.call.function.arguments) } catch { /* show the actual model output */ }
    state.backend.tools = [...state.backend.tools, { id: p.call.id, subtaskId: p.subtaskId, attemptId: p.attemptId, name: p.call.function.name, arguments: argumentsValue }]
    message(typeof argumentsValue === 'string' ? argumentsValue : JSON.stringify(argumentsValue, null, 2), 'agent', {
      kind: 'tool-call', subtaskId: p.subtaskId, toolName: p.call.function.name, actor,
    })
  } else if (event.type === 'TOOL_RETURNED') {
    state.backend.tools = state.backend.tools.map(tool => tool.id === p.callId && tool.attemptId === p.attemptId ? { ...tool, result: p.result, failed: !!p.result.isError } : tool)
    message(JSON.stringify(p.result, null, 2), 'agent', {
      kind: 'tool-result', subtaskId: p.subtaskId, toolName: p.name, failed: !!p.result.isError,
      actor: String(p.role).toLowerCase() === 'user' ? 'user-simulator' : 'agent',
    })
  } else if (event.type === 'ARTIFACTS_READY') {
    state.backend.files = p.files
  } else if (event.type === 'RUN_STATUS_CHANGED') {
    state.backend.executionStatus = p.status
    if (['completed', 'failed', 'blocked'].includes(p.status)) {
      state.backend.pendingModel = undefined
      state.backend.pendingUserModel = false
      state.backend.evaluation = p.result?.evaluation ?? state.backend.evaluation
      state.backend.officialEvaluation = p.result?.officialEvaluation ?? state.backend.officialEvaluation
      state.backend.verifiedSuccess = p.result?.verifiedSuccess
      state.backend.artifacts = p.result?.artifacts ?? []
      state.backend.toolCalls = p.result?.toolCalls
      state.backend.toolErrors = p.result?.toolErrors
    }
    const run = state.runs[runId]
    const terminal = ['failed', 'blocked'].includes(p.status)
    const reason = p.result?.verification && !['ACCEPT', 'REJECT'].includes(p.result.verification.decision) ? 'Legacy run used an invalid non-binary decision. Start a new run with the corrected verifier.' : p.result?.reason === 'message_limit' ? 'Message limit reached before the conversation ended.' : p.result?.message ?? p.result?.reason
    if (run) state.runs = { ...state.runs, [runId]: { ...run, status: p.status, endedAt: terminal || p.status === 'completed' ? at : undefined, note: reason } }
    if (p.status === 'completed') message(state.backend.executionOnly
      ? 'Task execution finished.'
      : `${benchmarkInfo(state.backend.benchmark).label} run completed. See run artifacts in Run Details.`)
    if (terminal) {
      state.backend.initialGuidance = Object.fromEntries(Object.entries(state.backend.initialGuidance ?? {}).map(([id, item]) => [id,
        ['retrieving', 'distilling'].includes(item.phase) ? { ...item, phase: 'failed' as const, preparationEndedAt: at } : item,
      ]))
      state.backend.guidanceByAttempt = Object.fromEntries(Object.entries(state.backend.guidanceByAttempt ?? {}).map(([id, item]) => [id,
        ['retrieving', 'distilling'].includes(item.phase) ? { ...item, phase: 'failed' as const,
          failedStage: item.phase === 'retrieving' ? 'retrieval' : 'distillation', reason: 'Run stopped during trace preparation.', preparationEndedAt: at } : item,
      ]))
      state.backend.guidance = Object.fromEntries(Object.entries(state.backend.guidance ?? {}).map(([id, item]) => [id,
        ['retrieving', 'distilling'].includes(item.phase) ? { ...item, phase: 'failed' as const,
          failedStage: item.phase === 'retrieving' ? 'retrieval' : 'distillation', reason: 'Run stopped during trace preparation.', preparationEndedAt: at } : item,
      ]))
      state.attempts = Object.fromEntries(Object.entries(state.attempts).map(([id, attempt]) => [id,
        attempt.runId === runId && ['running', 'pending', 'executed', 'verifying'].includes(attempt.status) ? { ...attempt, status: 'blocked', execEnd: attempt.execEnd ?? at } : attempt,
      ]))
      message(reason ? `Execution stopped: ${reason}` : `Execution stopped: ${p.status}.`)
    }
  }
  return state
}
