/* TraceRace domain model — the single data contract shared by every panel.
   Panels render selectors over this state; only engine events mutate it. */

export type ID = string
export type BenchmarkId = 'mcpmark' | 'toolsandbox' | 'appworld'

export interface RunConfig {
  studentModel: string
  traceGuidance?: boolean
  kevVerification?: boolean
}

export type RunStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'awaiting-evidence'
  | 'blocked'
  | 'completed'
  | 'failed'

export interface Run {
  id: ID
  taskId: string
  prompt: string
  config: RunConfig            // frozen at run start
  skill?: ExecutionSkill & { markdown: string }
  status: RunStatus
  parentRunId?: ID
  startedAt?: number           // elapsed run time in ms
  endedAt?: number
  note?: string
}

export interface ExecutionSkill {
  id: string
  version: number
  name: string
  followUpdates?: boolean
}

export interface Subtask {
  id: ID                      // 'S1', 'S2', ... in the generated workflow
  label: string
  description: string
  dependsOn: ID[]
}

/* ---- Execution bookkeeping ---- */

export type AttemptKind = 'initial' | 'replay'
export type AttemptStatus =
  | 'pending'
  | 'running'          // student executing
  | 'executed'         // execution done, may wait for E_C
  | 'verifying'
  | 'accepted'
  | 'completed'        // live execution finished; no verifier decision implied
  | 'rejected'
  | 'rolled-back'
  | 'invalidated'
  | 'blocked'
  | 'awaiting-evidence'

export interface Attempt {
  id: ID                      // 'run-1/S2/a2'
  runId: ID
  subtaskId: ID
  ordinal: number
  kind: AttemptKind
  status: AttemptStatus
  reason?: string             // why this attempt exists
  checkpointId?: ID
  at: number                  // creation time relative to run start
  execStart?: number
  execEnd?: number            // recorded execution endpoint
  verificationId?: ID
  verificationFailure?: { reason: string; at: number }
  executionFailure?: { reason: string; at: number }
  replayOf?: ID               // previous attempt this one replays
}

export type VerifyDecision = 'ACCEPT' | 'REJECT'

export interface Verification {
  id: ID
  runId: ID
  attemptId: ID
  subtaskId: ID
  model?: string
  reason?: string
  probabilities?: Record<string, Record<string, number>>
  requirements?: Record<string, string>
  latencyMs?: number
  acceptThreshold?: number
  maxReplays?: number
  decision: VerifyDecision
  at: number
}

/* ---- Utility feedback ---- */

export type EvidenceKind =
  | 'repair-success'
  | 'replay-failure'
  | 'constraint-violation'
  | 'counterfactual'
  | 'skill-validation'

export interface UtilityFeedback {
  id: ID                     // idempotency key: runId:evidenceId:traceId:rule
  runId: ID
  traceId: ID
  evidenceKind: EvidenceKind
  evidenceIds: ID[]
  oldValue: number
  delta: number
  newValue: number
  ruleVersion?: string
  at: number
  detail?: string
  subtaskId?: ID
  sourceAttemptId?: ID
  attemptId?: ID
  traceCount?: number
  outcome?: 'success' | 'failure'
  failureKind?: 'execution' | 'verification'
  reason?: string
}

/* ---- Console ---- */

export interface ConsoleMessage {
  id: ID
  runId?: ID
  role: 'user' | 'agent'
  text: string
  at: number
  kind?: 'summary-step' | 'live' | 'reply' | 'model-output' | 'tool-call' | 'tool-result' | 'simulated-user'
  benchmark?: BenchmarkId
  actor?: 'agent' | 'user-simulator'
  subtaskId?: ID
  turn?: number
  toolName?: string
  failed?: boolean
  studentModel?: string
  attachments?: { name: string; size: number }[]
}

/* ---- Events ---- */

export type EventType = 'BACKEND_EVENT' | 'WORKFLOW_READY' | 'EXECUTION_STARTED' | 'EXECUTION_FINISHED' | 'VERIFY_STARTED' | 'VERIFY_DECIDED'

export interface EngineEvent<P = Record<string, unknown>> {
  id: ID
  runId?: ID
  sequence: number
  elapsedAt: number         // recorded time relative to run start
  type: EventType
  payload: P
}

/* ---- Root state ---- */

export interface TraceExperience {
  procedure: string[]
  pitfalls: string[]
  checks: string[]
  evidence: { trace_id: string; step_ids: number[] }[]
  // Historical runs may still contain these fields.
  objective?: string
  preconditions?: string[]
  context_basis?: { source_ids: string[]; implication: string }[]
  initial_gap?: string
  recovery?: { trigger: string; correction: string; check: string;
    evidence: { trace_id: string; step_ids: number[] }[] }[]
}

export interface LiveGuidance {
  attemptNumber?: number
  executionMode?: 'speculative' | 'guided' | 'unguided' | 'replay'
  sourceAttemptId?: ID
  sourceAttemptNumber?: number
  experienceSha256?: string
  reusedAt?: number
  purpose?: 'verification' | 'execution-and-verification' | 'execution'
  verificationAvailable?: boolean
  phase: 'retrieving' | 'distilling' | 'ready' | 'skipped' | 'failed'
  query?: string
  stateVersion?: string
  candidateCount?: number
  stepCount?: number
  fragments?: { fragmentId: string; traceId: string; taskId: string; title: string;
    instruction: string; stepIds: number[]; tools: string[]; taskVerified: boolean;
    subtaskVerifiedIndependently: boolean; relevance?: number; utilityAtRetrieval?: number; rankScore?: number }[]
  fallback?: string
  model?: string
  experience?: TraceExperience
  renderedExperience?: string
  applied?: boolean
  reason?: string
  failedStage?: string
  retrievalStartedAt?: number
  retrievalEndedAt?: number
  distillationStartedAt?: number
  distillationEndedAt?: number
  preparationEndedAt?: number
  executionStartedAt?: number
  executionEndedAt?: number
}

export interface DomainState {
  backend: {
    benchmark?: BenchmarkId
    studentResponseModel?: string
    scenarioEvaluation?: { success: boolean; checks: { name: string; passed: boolean }[] }
    playlistReadbacks?: Record<ID, { title: string; songs: { id: number; title: string }[] }>
    executionOnly?: boolean
    traceGuidance?: boolean
    kevVerification?: boolean
    guidance?: Record<ID, LiveGuidance>
    guidanceByAttempt?: Record<ID, LiveGuidance>
    initialGuidance?: Record<ID, LiveGuidance>
    executionStatus?: string
    resumeFrom?: { runId: ID; subtaskId: ID }
    snapshots?: Record<ID, { id: ID; resumable: boolean } & (
      { kind: 'filesystem' | 'toolsandbox' | 'postgres' | 'notion';
        changes: { path: string; operation: 'added' | 'modified' | 'deleted'; before?: { type: string } | null; after?: { type: string } | null }[] }
      | { kind: 'appworld-native'; changes: { app: string; statements: unknown[] }[] })>
    files: BackendFile[]
    subtaskFiles: Record<string, BackendFile[]>
    tools: { id: string; subtaskId: string; attemptId?: string; name: string; arguments: unknown; result?: unknown; failed?: boolean }[]
    connectionError?: string
    pendingModel?: { subtaskId?: ID; turn: number }
    pendingUserModel?: boolean
    userSimulatorModel?: string
    evaluation?: { similarity: number; milestone_similarity: number; minefield_similarity: number; turn_count: number }
    officialEvaluation?: { provider: 'appworld'; success?: boolean; numTests?: number; artifact?: string; errorType?: string }
    officialEvaluationStatus?: 'running' | 'completed' | 'failed' | 'skipped'
    verifiedSuccess?: boolean
    subtaskResults?: Record<ID, { summary?: string; before?: string; after?: string;
      source?: 'model' | 'system'; outcome?: 'succeeded' | 'failed'; forced?: boolean; reason?: string }>
    artifacts?: string[]
    toolCalls?: number
    toolErrors?: number
  }
  runs: Record<ID, Run>
  activeRunId?: ID
  tasks: Record<ID, { id: string; name: string; prompt: string; subtasks: Subtask[] }>
  attempts: Record<ID, Attempt>
  verifications: Record<ID, Verification>
  utility: Record<ID, { value: number; feedbackIds: ID[] }>
  utilityLedger: Record<ID, UtilityFeedback>
  events: EngineEvent[]
  messages: ConsoleMessage[]
  sequence: number
}

export interface BackendFile {
  path: string
  bytes: number
  characters: number | null
  sha256: string
  preview: string | null
}

export interface ViewState {
  currentSubtaskId: ID
  attemptSelection: Record<ID, ID>   // subtaskId -> attemptId override
  mode: 'live' | 'history'
  historyEventId?: ID
  followExecution: boolean
  /* drafts (not part of any run until submitted) */
  promptDraft: string
  skillDraft?: ExecutionSkill
  benchmarkDraft: BenchmarkId
  configDraft: RunConfig
  drawer: null | { kind: 'events' }
}

export interface WorkbenchState {
  domain: DomainState
  view: ViewState
}

export type InspectionContext = Pick<ViewState, 'currentSubtaskId' | 'attemptSelection' | 'followExecution' | 'mode' | 'historyEventId'>
