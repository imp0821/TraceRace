import type { ExecutionSkill, ViewState } from '../domain/types'
import type { RunInspection } from '../domain/commands'
import { liveConfig } from '../runtime/projection'
import type { WorkspacePage } from './navigation'

export const WORKSPACE_SESSION_KEY = 'tracerace.workspace.v1'

export interface ComposerDraft {
  text: string
  autoEnvironment: boolean
  sandboxTaskId: string
  attachmentNames: string[]
}

export const emptyComposerDraft = (): ComposerDraft => ({ text: '', autoEnvironment: true, sandboxTaskId: '', attachmentNames: [] })

export interface WorkspaceSession {
  version: 1
  page: WorkspacePage
  runId?: string
  composer: ComposerDraft
  selectedSkillId?: string
  skillDraft?: ExecutionSkill
  studentModel: string
  benchmark: ViewState['benchmarkDraft']
  traceGuidance: boolean
  inspection?: RunInspection
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined

export function readWorkspaceSession(): WorkspaceSession | undefined {
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(WORKSPACE_SESSION_KEY) ?? 'null')
    if (!record(saved) || saved.version !== 1) return
    const composer = record(saved.composer) ? saved.composer : {}
    const skill = record(saved.skillDraft) ? saved.skillDraft : undefined
    const inspection = record(saved.inspection) ? saved.inspection : undefined
    return {
      version: 1,
      page: saved.page === 'library' ? 'library' : saved.page === 'traces' ? 'traces' : 'execution',
      runId: id(saved.runId),
      composer: {
        text: typeof composer.text === 'string' ? composer.text.slice(0, 32000) : '',
        autoEnvironment: composer.autoEnvironment !== false,
        sandboxTaskId: id(composer.sandboxTaskId) ?? '',
        attachmentNames: Array.isArray(composer.attachmentNames)
          ? composer.attachmentNames.filter((name): name is string => typeof name === 'string').slice(0, 20) : [],
      },
      selectedSkillId: id(saved.selectedSkillId),
      skillDraft: skill && id(skill.id) && typeof skill.name === 'string' && Number.isInteger(skill.version) && Number(skill.version) > 0
        ? { id: skill.id as string, name: skill.name, version: Number(skill.version),
          ...(skill.followUpdates === true ? { followUpdates: true } : {}) } : undefined,
      studentModel: liveConfig.studentModel,
      benchmark: saved.benchmark === 'appworld' || saved.benchmark === 'toolsandbox' ? saved.benchmark : 'mcpmark',
      traceGuidance: saved.traceGuidance !== false,
      inspection: inspection && id(inspection.subtaskId) ? {
        subtaskId: inspection.subtaskId as string,
        attemptId: id(inspection.attemptId),
        followExecution: inspection.followExecution !== false,
        historyEventId: id(inspection.historyEventId),
      } : undefined,
    }
  } catch {
    // Storage may be unavailable or contain data from an older build.
    return undefined
  }
}

export function saveWorkspaceSession(session: WorkspaceSession): void {
  try { window.sessionStorage.setItem(WORKSPACE_SESSION_KEY, JSON.stringify(session)) }
  catch { /* The workspace remains usable when browser storage is unavailable. */ }
}
