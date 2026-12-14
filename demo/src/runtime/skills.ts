export interface SkillSource {
  id: string
  origin: 'run' | 'retrieved'
  traceId: string
  title: string
  description: string
  subtaskIds: string[]
  fragmentIds?: string[]
  eventCount?: number
  usedForGuidance: boolean
  taskVerified: boolean | null
}

export interface EditableSkillContent {
  name: string
  description: string
  when_to_use: string[]
  preconditions: string[]
  procedure: string[]
  pitfalls: string[]
  checks: string[]
}

export interface SavedSkill {
  id: string
  name: string
  description: string
  status: 'draft' | 'candidate' | 'verified_in_scope'
  version: number
  model: string
  createdAt: string
  updatedAt?: string
  manuallyEdited?: boolean
  runId: string
  jobId: string
  markdown: string
  sources: SkillSource[]
  validation: 'not_evaluated' | 'awaiting_use' | 'checked_in_scope' | 'partially_checked' | 'contradicted'
  stepIds?: string[]
  procedureEvidence?: { stepId: string; source_id: string; event_ids: string[] }[]
  content: EditableSkillContent & { evidence: { source_id: string; event_ids: string[] }[] }
}

export interface RuleObservation {
  checkId: string | null
  kind: string
  requirement: string
  outcome: 'passed' | 'failed' | 'not_triggered' | 'unverified'
  reason: string
  events: number[]
  testingSteps: string[]
  repairEvents: number[]
}

export interface StepSuggestion {
  stepId: string
  checkId: string
  before: string
  after?: string
  scope?: string
  reason: string
  decisionReason?: string
  events: number[]
  disposition: 'checked' | 'supported' | 'withheld'
}

export interface SkillRevision {
  version: number
  parent: number | null
  origin: 'distilled' | 'manual' | 'automatic' | 'legacy'
  runId: string | null
  observedVersion?: number
  changes: StepSuggestion[]
}

export interface SkillReview {
  runId: string
  version: number
  status: string
  report: {
    note: string
    observations: RuleObservation[]
    suggestions: StepSuggestion[]
    candidateVersion?: number
  } | null
}

export interface SkillHistory {
  versions: SkillRevision[]
  reviews: SkillReview[]
  validation?: SavedSkill['validation']
}

export interface SkillJob {
  id: string
  runId: string
  sourceIds: string[]
  model: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  skillId: string | null
  error: string | null
}

export interface SkillCatalog {
  configured: boolean
  model: string | null
  message: string | null
  sources: SkillSource[]
}

export interface SkillLibraryData extends Omit<SkillCatalog, 'sources'> {
  skills: SavedSkill[]
  jobs: SkillJob[]
  supportsEvolution?: boolean
}

export interface SkillRun { id: string; prompt: string; status: string; createdAt: string }
export interface SkillExecution {
  runId: string
  skillVersion: number
  skillName: string
  prompt: string
  status: string
  createdAt: string
  planningRequests: number
  executionRequests: number
  executedSubtasks: number
  firstPassSubtasks: number
  replayedSubtasks: number
  preciseGuidanceSubtasks: number
  result: { reason?: string; failureKind?: string } | null
  verifications: { subtaskId: string; attemptNumber: number; decision: string; reason: string }[]
}
export interface TraceEvidence {
  source: SkillSource
  context: Record<string, unknown>
  events: { id: string; type: string; payload: unknown }[]
}

export class SkillRequestError extends Error {
  constructor(message: string, public status: number) { super(message) }
}

export async function skillRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, init)
  if (response.status === 204) return undefined as T
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = body?.detail
    const message = typeof detail === 'string' ? detail : Array.isArray(detail)
      ? detail.map(item => `${item.loc?.filter((part: unknown) => part !== 'body').join(' · ') ?? 'Skill'}: ${item.msg}`).join('; ')
      : 'Unable to complete the skill request. Please try again.'
    throw new SkillRequestError(message, response.status)
  }
  if (body === null) throw new Error('Unable to read the skill response. Please try again.')
  return body as T
}

export function saveSkill(skillId: string, expectedVersion: number, content: EditableSkillContent) {
  return skillRequest<SavedSkill>(`/skills/${encodeURIComponent(skillId)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion, content }),
  })
}

export function deleteSkill(skillId: string, expectedVersion: number) {
  return skillRequest<void>(`/skills/${encodeURIComponent(skillId)}?expectedVersion=${expectedVersion}`, { method: 'DELETE' })
}

export const pendingSkillJob = (job: SkillJob | null | undefined) => job?.status === 'queued' || job?.status === 'running'

export function distillSkill(runId: string, sourceIds: string[], requestId: string) {
  return skillRequest<SkillJob>(`/runs/${encodeURIComponent(runId)}/skills/distill`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, sourceIds }),
  })
}
