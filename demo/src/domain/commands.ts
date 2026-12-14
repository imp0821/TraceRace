import type { ID } from './types'

export interface TaskCandidate { id: string; label: string }
export interface CommandResult { ok: boolean; message?: string }
export interface RunInspection {
  subtaskId: string
  attemptId?: string
  followExecution: boolean
  historyEventId?: string
}
export type Command =
  | { type: 'START_RUN'; taskId?: string; autoEnvironment?: boolean; files?: File[];
      onCandidates?: (tasks: TaskCandidate[]) => void; onSubmitted?: (error?: string) => void }
  | { type: 'CLEAR_RUN' }
  | { type: 'RESUME_AFTER'; subtaskId: ID }
  | { type: 'OPEN_RUN'; runId: ID; inspection?: RunInspection }
