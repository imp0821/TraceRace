import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { BackendEngine, emptyBackendDomain } from '../runtime/backend'
import { replayEvents, type ViewAction } from '../domain/reducer'
import type { Command, CommandResult, RunInspection } from '../domain/commands'
import type { DomainState } from '../domain/types'
import { activeSubtaskIds } from '../domain/selectors'
import { inspectionSnapshot, navigationActions, workspacePageFor, type WorkspacePage, type NavigationDestination, type NavigationTarget, type InspectionContext } from './navigation'
import { emptyComposerDraft, readWorkspaceSession, saveWorkspaceSession, type ComposerDraft, type WorkspaceSession } from './workspaceSession'
import { useStudentModels } from './useStudentModels'

function isDemoView() {
  return new URLSearchParams(window.location.search).get('view') !== 'live'
}

function linkedRun() {
  const params = new URLSearchParams(window.location.search)
  const runId = params.get('run')
  if (params.get('view') !== 'live' || !runId) return
  const step = params.get('step')
  const attempt = params.get('attempt')
  return { runId, inspection: step ? { subtaskId: step, followExecution: false,
    attemptId: attempt && /^[1-9]\d*$/.test(attempt) ? `${runId}/${step}/a${attempt}` : undefined } : undefined }
}

export interface WorkbenchApi {
  page: WorkspacePage
  setPage: (page: WorkspacePage) => void
  demoView: boolean
  studentCatalog: ReturnType<typeof useStudentModels>
  openLiveExecution: (studentModel: string, prompt?: string) => void
  navigate: (destination: NavigationDestination, target?: NavigationTarget) => void
  goBack: () => void
  canGoBack: boolean
  selectedSkillId?: string
  setSelectedSkillId: Dispatch<SetStateAction<string | undefined>>
  composerDraft: ComposerDraft
  setComposerDraft: Dispatch<SetStateAction<ComposerDraft>>
  runRecovery?: { runId: string; loading: boolean; error?: string; inspection?: RunInspection }
  state: ReturnType<BackendEngine['getSnapshot']>
  domain: DomainState /* effective domain: live, or history prefix replay */
  now: number
  live: boolean
  engine: BackendEngine
  view: (action: ViewAction) => void
  command: (cmd: Command) => CommandResult
}

const Ctx = createContext<WorkbenchApi | null>(null)

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const [savedSession] = useState(readWorkspaceSession)
  const [requestedRun] = useState(linkedRun)
  const restoreRunId = requestedRun?.runId ?? savedSession?.runId
  const restoreInspection = requestedRun?.inspection ?? (restoreRunId === savedSession?.runId ? savedSession?.inspection : undefined)
  const [demoView, setDemoView] = useState(isDemoView)
  const [page, setPage] = useState<WorkspacePage>(requestedRun ? 'execution' : savedSession?.page ?? (demoView ? 'traces' : 'execution'))
  const studentCatalog = useStudentModels(page === 'execution' || !demoView)
  const [selectedSkillId, setSelectedSkillId] = useState<string | undefined>(savedSession?.selectedSkillId)
  const [composerDraft, setComposerDraft] = useState<ComposerDraft>(() => savedSession?.composer ?? emptyComposerDraft())
  const [navigationStack, setNavigationStack] = useState<{
    page: WorkspacePage; context: InspectionContext; runId?: string; selectedSkillId?: string
    scroll: { element: HTMLElement; top: number; left: number }[]
  }[]>([])
  const engineRef = useRef<BackendEngine | null>(null)
  if (engineRef.current === null) {
    engineRef.current = new BackendEngine()
    if (savedSession) {
      const initial = engineRef.current
      initial.applyView({ type: 'SET_STUDENT_MODEL', model: savedSession.studentModel })
      initial.applyView({ type: 'SET_BENCHMARK', benchmark: savedSession.benchmark })
      initial.applyView({ type: 'SET_TRACE_GUIDANCE', enabled: savedSession.traceGuidance })
      initial.applyView({ type: 'SET_EXECUTION_SKILL', skill: savedSession.skillDraft })
    }
    engineRef.current.selectedRunId = engineRef.current.loadingRunId = restoreRunId
  }
  const engine = engineRef.current

  useEffect(() => {
    const restoreView = () => {
      const demo = isDemoView()
      if (demo !== demoView) {
        setDemoView(demo)
        setPage('execution')
      }
    }
    window.addEventListener('popstate', restoreView)
    return () => window.removeEventListener('popstate', restoreView)
  }, [demoView])

  useEffect(() => {
    if (restoreRunId) {
      engine.dispatch({ type: 'OPEN_RUN', runId: restoreRunId, inspection: restoreInspection })
    }
    return () => engine.dispose()
  }, [engine, restoreRunId, restoreInspection])

  const subscription = useMemo(() => {
    let cached: { state: ReturnType<BackendEngine['getSnapshot']>; now: number; revision: number } | null = null
    return {
      subscribe: engine.subscribe,
      getSnapshot: () => {
        if (!cached || cached.revision !== engine.revision) {
          cached = { state: engine.state, now: engine.now, revision: engine.revision }
        }
        return cached
      },
    }
  }, [engine])

  const snap = useSyncExternalStore(subscription.subscribe, subscription.getSnapshot)

  const runId = snap.state.domain.activeRunId
  const pinnedStep = !snap.state.view.followExecution ? snap.state.view.currentSubtaskId : undefined
  const pinnedAttempt = pinnedStep ? snap.state.domain.attempts[snap.state.view.attemptSelection[pinnedStep]]?.ordinal : undefined
  useEffect(() => {
    if (demoView || !runId || engine.loadingRunId || engine.runLoadError) return
    const url = new URL(window.location.href)
    url.searchParams.set('run', runId)
    if (pinnedStep) url.searchParams.set('step', pinnedStep)
    else url.searchParams.delete('step')
    if (pinnedAttempt) url.searchParams.set('attempt', String(pinnedAttempt))
    else url.searchParams.delete('attempt')
    window.history.replaceState(null, '', url)
  }, [demoView, runId, pinnedStep, pinnedAttempt, engine, engine.loadingRunId, engine.runLoadError])

  const session: WorkspaceSession = {
    version: 1, page, composer: composerDraft, selectedSkillId,
    runId: engine.selectedRunId ?? snap.state.domain.activeRunId,
    skillDraft: snap.state.view.skillDraft,
    studentModel: snap.state.view.configDraft.studentModel,
    benchmark: snap.state.view.benchmarkDraft,
    traceGuidance: snap.state.view.configDraft.traceGuidance !== false,
    inspection: engine.loadingRunId ? restoreInspection : engine.runLoadError?.inspection ?? {
      subtaskId: snap.state.view.currentSubtaskId,
      attemptId: snap.state.view.attemptSelection[snap.state.view.currentSubtaskId],
      followExecution: snap.state.view.followExecution,
      historyEventId: snap.state.view.mode === 'history' ? snap.state.view.historyEventId : undefined,
    },
  }
  const sessionJson = JSON.stringify(session)
  const latestSession = useRef(session)
  latestSession.current = session
  useEffect(() => { if (latestSession.current) saveWorkspaceSession(latestSession.current) }, [sessionJson])
  useEffect(() => {
    const save = () => { if (latestSession.current) saveWorkspaceSession(latestSession.current) }
    window.addEventListener('pagehide', save)
    return () => window.removeEventListener('pagehide', save)
  }, [])

  /* History mode: rebuild the exact state at an inspected event by replaying
     the event prefix through the same pure reducer. */
  const historyCache = useRef(new Map<string, DomainState>())
  const domain = useMemo(() => {
    if (snap.state.view.mode === 'live' || !snap.state.view.historyEventId) return snap.state.domain
    const eventId = snap.state.view.historyEventId
    const cachedState = historyCache.current.get(eventId)
    if (cachedState) return cachedState
    const idx = snap.state.domain.events.findIndex((e) => e.id === eventId)
    if (idx < 0) return snap.state.domain
    const base = emptyBackendDomain()
    const replayed = replayEvents(base, snap.state.domain.events.slice(0, idx + 1))
    if (historyCache.current.size > 80) historyCache.current.clear()
    historyCache.current.set(eventId, replayed)
    return replayed
  }, [snap.state])

  const historyNow = useMemo(() => {
    if (snap.state.view.mode === 'live' || !snap.state.view.historyEventId) return snap.now
    const event = snap.state.domain.events.find((e) => e.id === snap.state.view.historyEventId)
    return event?.elapsedAt ?? snap.now
  }, [snap])

  /* Follow execution: keep Current Subtask on the running set unless the
     user picked a node manually (SELECT_SUBTASK disables follow). */
  useEffect(() => {
    if (snap.state.view.mode !== 'live') return
    if (!snap.state.view.followExecution) return
    const run = domain.activeRunId ? domain.runs[domain.activeRunId] : undefined
    if (!run || (run.status !== 'running' && run.status !== 'paused')) return
    const active = activeSubtaskIds(domain)
    if (active.length === 0) return
    if (!active.includes(snap.state.view.currentSubtaskId)) {
      engine.applyView({ type: 'FOLLOW_TO', subtaskId: active[0] })
    }
  }, [snap, domain, engine])

  const api = useMemo<WorkbenchApi>(() => ({
    page,
    setPage,
    demoView,
    studentCatalog,
    openLiveExecution: (studentModel, prompt) => {
      engine.applyView({ type: 'SET_STUDENT_MODEL', model: studentModel })
      if (prompt) setComposerDraft({ ...emptyComposerDraft(), text: prompt, autoEnvironment: true })
      const url = new URL(window.location.href)
      url.searchParams.set('view', 'live')
      url.hash = ''
      window.history.pushState(null, '', url)
      setPage('execution')
      setDemoView(false)
    },
    selectedSkillId,
    setSelectedSkillId,
    composerDraft,
    setComposerDraft,
    runRecovery: engine.loadingRunId
      ? { runId: engine.loadingRunId, loading: true }
      : engine.runLoadError ? { ...engine.runLoadError, loading: false, error: engine.runLoadError.message } : undefined,
    canGoBack: navigationStack.length > 0,
    navigate: (nextPage, target = {}) => {
      const scroll = Array.from(document.querySelectorAll<HTMLElement>('.workbench:not([hidden]) *'))
        .filter(element => element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth)
        .map(element => ({ element, top: element.scrollTop, left: element.scrollLeft }))
      const previous = { page, context: inspectionSnapshot(engine.state.view),
        runId: engine.state.domain.activeRunId, selectedSkillId, scroll }
      setNavigationStack(stack => [...stack.slice(-19), previous])
      engine.applyView({ type: 'CLOSE_DRAWER' })
      for (const action of navigationActions(engine.state.domain, domain.activeRunId, engine.state.view, target)) engine.applyView(action)
      if (target.skillId) setSelectedSkillId(target.skillId)
      setPage(workspacePageFor(nextPage))
      if (nextPage !== 'execution' && nextPage !== 'library') {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(`[data-library-section="${nextPage}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }))
      }
    },
    goBack: () => {
      const previous = navigationStack[navigationStack.length - 1]
      if (!previous) return
      engine.applyView({ type: 'CLOSE_DRAWER' })
      if (previous.runId === engine.state.domain.activeRunId) engine.applyView({ type: 'RESTORE_INSPECTION', context: previous.context })
      setPage(previous.page)
      setSelectedSkillId(previous.selectedSkillId)
      setNavigationStack(stack => stack.slice(0, -1))
      requestAnimationFrame(() => requestAnimationFrame(() => {
        for (const { element, top, left } of previous.scroll) { element.scrollTop = top; element.scrollLeft = left }
      }))
    },
    state: snap.state,
    domain,
    now: historyNow,
    live: snap.state.view.mode === 'live',
    engine,
    view: (action) => engine.applyView(action),
    command: (cmd) => {
      const result = engine.dispatch(cmd)
      if (result.ok && (cmd.type === 'CLEAR_RUN' || cmd.type === 'START_RUN' || cmd.type === 'RESUME_AFTER')) {
        setNavigationStack([])
        if (cmd.type === 'CLEAR_RUN') setSelectedSkillId(undefined)
        const url = new URL(window.location.href)
        url.searchParams.delete('run')
        url.searchParams.delete('step')
        url.searchParams.delete('attempt')
        window.history.replaceState(null, '', url)
      }
      return result
    },
  }), [snap.state, snap.revision, domain, historyNow, engine, page, demoView, studentCatalog, navigationStack, selectedSkillId, composerDraft])

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>
}

export function useWorkbench(): WorkbenchApi {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useWorkbench must be used inside WorkbenchProvider')
  return ctx
}
