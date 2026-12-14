/* Recorded backend events are the sole source of execution state. History
   inspection replays the same events through this reducer. */
import type { Attempt, DomainState, EngineEvent, ID, Verification, ViewState, WorkbenchState } from './types'
import { projectBackendEvent } from '../runtime/projection'

export function applyDomainEvent(prev: DomainState, event: EngineEvent): DomainState {
  const state: DomainState = { ...prev, events: [...prev.events, event], sequence: event.sequence }
  const p = event.payload as Record<string, any>
  if (p.backendEvent) return projectBackendEvent(state, p.backendEvent, event.elapsedAt)
  switch (event.type) {
    case 'EXECUTION_STARTED': {
      const attempt = p.attempt as Attempt
      const existing = state.attempts[attempt.id] ?? attempt
      state.attempts = { ...state.attempts, [attempt.id]: { ...existing, ...attempt, status: 'running' } }
      break
    }
    case 'EXECUTION_FINISHED': {
      const attempt = state.attempts[p.attemptId]
      if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt,
        status: p.outcome === 'failed' ? 'blocked' : p.verificationRequired === false ? 'completed' : 'executed',
        execEnd: event.elapsedAt,
      } }
      break
    }
    case 'VERIFY_STARTED': {
      const attempt = state.attempts[p.attemptId]
      if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt, status: 'verifying' } }
      break
    }
    case 'VERIFY_DECIDED': {
      const verification = p.verification as Verification
      state.verifications = { ...state.verifications, [verification.id]: verification }
      const attempt = state.attempts[verification.attemptId]
      if (attempt) state.attempts = { ...state.attempts, [attempt.id]: { ...attempt,
        verificationId: verification.id, status: verification.decision === 'ACCEPT' ? 'accepted' : 'rejected',
      } }
      break
    }
  }
  return state
}
export function replayEvents(initial: DomainState, events: EngineEvent[]): DomainState {
  return events.reduce(applyDomainEvent, initial)
}
export type ViewAction =
  | { type: 'RESTORE_INSPECTION'; context: import('./types').InspectionContext }
  | { type: 'SELECT_SUBTASK'; subtaskId: ID }
  | { type: 'FOLLOW_TO'; subtaskId: ID }
  | { type: 'SELECT_ATTEMPT'; subtaskId: ID; attemptId: ID }
  | { type: 'SET_HISTORY_EVENT'; eventId: ID }
  | { type: 'BACK_TO_LIVE' }
  | { type: 'SET_FOLLOW'; follow: boolean }
  | { type: 'SET_PROMPT_DRAFT'; prompt: string }
  | { type: 'SET_EXECUTION_SKILL'; skill?: ViewState['skillDraft'] }
  | { type: 'SET_BENCHMARK'; benchmark: ViewState['benchmarkDraft'] }
  | { type: 'SET_STUDENT_MODEL'; model: string }
  | { type: 'SET_TRACE_GUIDANCE'; enabled: boolean }
  | { type: 'OPEN_DRAWER'; drawer: ViewState['drawer'] }
  | { type: 'CLOSE_DRAWER' }
export function applyViewAction(prev: WorkbenchState, action: ViewAction): WorkbenchState {
  const view = { ...prev.view }
  switch (action.type) {
    case 'RESTORE_INSPECTION': Object.assign(view, action.context); view.drawer = null; break
    case 'SELECT_SUBTASK':
      view.currentSubtaskId = action.subtaskId
      view.attemptSelection = {}
      view.followExecution = false
      break
    case 'FOLLOW_TO': view.currentSubtaskId = action.subtaskId; view.attemptSelection = {}; break
    case 'SELECT_ATTEMPT':
      view.followExecution = false
      view.attemptSelection = { ...view.attemptSelection, [action.subtaskId]: action.attemptId }
      break
    case 'SET_HISTORY_EVENT': view.mode = 'history'; view.historyEventId = action.eventId; break
    case 'BACK_TO_LIVE': view.mode = 'live'; view.historyEventId = undefined; break
    case 'SET_FOLLOW': view.followExecution = action.follow; break
    case 'SET_PROMPT_DRAFT': view.promptDraft = action.prompt; break
    case 'SET_EXECUTION_SKILL':
      view.skillDraft = action.skill
      if (action.skill) view.configDraft = { ...view.configDraft, kevVerification: true }
      break
    case 'SET_BENCHMARK': view.benchmarkDraft = action.benchmark; break
    case 'SET_STUDENT_MODEL': view.configDraft = { ...view.configDraft, studentModel: action.model }; break
    case 'SET_TRACE_GUIDANCE': view.configDraft = { ...view.configDraft, traceGuidance: action.enabled }; break
    case 'OPEN_DRAWER': view.drawer = action.drawer; break
    case 'CLOSE_DRAWER': view.drawer = null; break
  }
  return { ...prev, view }
}
