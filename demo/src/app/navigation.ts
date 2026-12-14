import type { DomainState, ViewState, InspectionContext } from '../domain/types'
export type { InspectionContext } from '../domain/types'
import type { ViewAction } from '../domain/reducer'

export type WorkspacePage = 'traces' | 'execution' | 'library'
export type NavigationDestination = WorkspacePage | 'skills'
export function workspacePageFor(destination: NavigationDestination): WorkspacePage {
  return destination === 'execution' ? 'execution' : 'library'
}
export interface NavigationTarget {
  subtaskId?: string
  attemptId?: string
  skillId?: string
}
export function inspectionSnapshot(view: ViewState): InspectionContext {
  const { currentSubtaskId, attemptSelection, followExecution, mode, historyEventId } = view
  return { currentSubtaskId, attemptSelection, followExecution, mode, historyEventId }
}
export function navigationActions(domain: DomainState, currentRunId: string | undefined, view: ViewState, target: NavigationTarget): ViewAction[] {
  const actions: ViewAction[] = []
  const attempt = domain.attempts[target.attemptId ?? '']
  const subtaskId = attempt?.subtaskId ?? target.subtaskId
  if (attempt && attempt.runId !== currentRunId) {
    const event = domain.events.filter(item => item.runId === attempt.runId).slice(-1)[0]
    if (event) actions.push({ type: 'SET_HISTORY_EVENT', eventId: event.id })
  }
  if (subtaskId && subtaskId !== view.currentSubtaskId) actions.push({ type: 'SELECT_SUBTASK', subtaskId })
  if (attempt) actions.push({ type: 'SELECT_ATTEMPT', subtaskId: attempt.subtaskId, attemptId: attempt.id })
  actions.push({ type: 'SET_FOLLOW', follow: false })
  return actions
}
