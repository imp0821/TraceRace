import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { GRAPHS, type CaseId } from './cases'
import { buildScenario, changesRun, hashFromState, relayReducer, stateFromHash, stepAt, type ModeRun, type RelayAction, type RelayState, type Scenario, type StepRun } from './scenario'

const MS_PER_SECOND = 1000

/** idle: clock at 0 · playing · paused (by Pause or a drag) · done (Skip or the end; can still be dragged back) */
export type RunStatus = 'idle' | 'playing' | 'paused' | 'done'

interface RelayApi {
  state: RelayState
  sc: Scenario
  dispatch: (action: RelayAction) => void
  /** global scenario clock in seconds: 0 before ▶ Run, Infinity once the run is over (finite again when dragged back) */
  now: number
  status: RunStatus
  playing: boolean
  play: () => void
  pause: () => void
  resume: () => void
  /** Skip: jump to the end of the run */
  stop: () => void
  /** move the clock to global time t (pauses; the end is Skip; not before a run; before the run ends, not past the moment it has reached) */
  seek: (t: number) => void
  /** Pause at a failed check so the user can inspect the attempt. */
  autoStop: boolean
  setAutoStop: (on: boolean) => void
  /** playback is paused on a catch (the Resume button asks for attention) */
  stopped: boolean
  /** run of the mode shown in the detail panels */
  run: ModeRun
  /** step shown in the detail panels and its local clock (now − its start) */
  shown: StepRun
  lnow: number
  /** detail panels follow the running step while ▶ Run plays or is paused (until a step is picked) */
  follow: boolean
  /** tasks whose current setup has been run to the end (results may be shown) */
  ran: Partial<Record<CaseId, boolean>>
  /** Trace Graph page: the imported traces of each data source for this session (absent: its defaults).
      Only that page reads it; the Execution page always uses the whole graph. */
  lib: Partial<Record<CaseId, string[]>>
  setLib: (caseId: CaseId, ids: string[] | null) => void
  /** step whose picked path the Trace Graph page lays over the graph (null: none) */
  overlay: string | null
  /** from the Execution (or Skill) page: import the default traces as well (no animation) and show the step's path */
  showPath: (step: string, from?: 'Execution' | 'Skill') => void
  /** the page the path overlay was opened from */
  overlayFrom: 'Execution' | 'Skill'
  clearPath: () => void
}

const Ctx = createContext<RelayApi | null>(null)

export function RelayProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(relayReducer, undefined, () => stateFromHash(window.location.hash))
  const sc = useMemo(() => buildScenario(state), [state])
  const [now, setNow] = useState(0)
  const [status, setStatus] = useState<RunStatus>('idle')
  const [pinned, setPinned] = useState(false)
  const [ran, setRan] = useState<Partial<Record<CaseId, boolean>>>({})
  const tRef = useRef(0)
  const [lib, setLibs] = useState<Partial<Record<CaseId, string[]>>>({})
  const [path, setPath] = useState<{ caseId: CaseId; step: string; from: 'Execution' | 'Skill' } | null>(null)
  const frame = useRef(0)
  /** the latest moment the run has reached: before it ends, the clock cannot be dragged past it */
  const reached = useRef(0)
  const [autoStop, setAutoStopState] = useState(true)
  const autoStopRef = useRef(autoStop)
  const setAutoStop = useCallback((on: boolean) => { autoStopRef.current = on; setAutoStopState(on) }, [])
  // the catches of the run shown (its mode may change while playing)
  const stopsRef = useRef<number[]>([])
  const [stopped, setStopped] = useState(false)
  useEffect(() => { stopsRef.current = sc.runs[state.mode].events.filter(e => e.verdict === 'REJECT' || e.verdict === 'GUARD').map(e => e.at) }, [sc, state.mode])

  useEffect(() => {
    const hash = hashFromState(state)
    if (hash !== window.location.hash) window.history.replaceState(null, '', hash)
  }, [state])

  // the latest status, pin and run, for finish() called from a running frame loop
  const live = useRef({ status, pinned, mode: state.mode, sc })
  live.current = { status, pinned, mode: state.mode, sc }

  const finish = useCallback(() => {
    cancelAnimationFrame(frame.current)
    // the run ends (or is skipped) where the panels are: if they were following it past the plan, the
    // step on screen stays shown, instead of jumping back to the step picked before the run
    const { status: s0, pinned: p0, mode, sc: sc0 } = live.current, run0 = sc0.runs[mode], t = tRef.current
    if ((s0 === 'playing' || s0 === 'paused') && !p0 && Number.isFinite(t) && t >= run0.plan[1]) {
      dispatch({ type: 'SET_STEP', step: stepAt(run0, t).id })
      setPinned(true)
    }
    tRef.current = Infinity
    reached.current = Infinity
    setNow(Infinity)
    setStatus('done')
    setStopped(false)
    setRan(r => ({ ...r, [state.caseId]: true }))
  }, [state.caseId])

  /** run the clock from t at one even pace */
  const loop = useCallback((from: number) => {
    cancelAnimationFrame(frame.current)
    const end = sc.end + 0.4
    let t = from, last = performance.now()
    setStatus('playing')
    setStopped(false)
    const step = (wall: number) => {
      // a hidden tab pauses the frames: never jump more than 50 ms at once
      const prev = t
      t += Math.min(50, Math.max(0, wall - last)) / MS_PER_SECOND
      last = wall
      // stop on a catch (just past it, so everything decided at that moment is shown)
      const stop = autoStopRef.current ? stopsRef.current.find(x => x > prev && x <= t) : undefined
      if (stop !== undefined) { tRef.current = stop + 1e-6; reached.current = Math.max(reached.current, tRef.current); setNow(stop + 1e-6); setStatus('paused'); setStopped(true); return }
      if (t >= end) { finish(); return }
      tRef.current = t
      reached.current = Math.max(reached.current, t)
      setNow(t)
      frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
  }, [sc, finish])

  const play = useCallback(() => {
    tRef.current = 0
    reached.current = 0
    setNow(0)
    setPinned(false)
    setRan(r => ({ ...r, [state.caseId]: false }))
    loop(0)
  }, [loop, state.caseId])
  const pause = useCallback(() => { cancelAnimationFrame(frame.current); setStatus('paused') }, [])
  const resume = useCallback(() => loop(Number.isFinite(tRef.current) ? tRef.current : 0), [loop])
  const seek = useCallback((t: number) => {
    if (status === 'idle') return
    // an unfinished run can be dragged back, never past the moment it has reached
    if (status !== 'done') t = Math.min(t, reached.current)
    if (t >= sc.end) { finish(); return }
    cancelAnimationFrame(frame.current)
    setStopped(false)
    tRef.current = Math.max(0, t)
    setNow(tRef.current)
    if (status !== 'done') setStatus('paused')
  }, [status, sc, finish])

  // a change to what runs resets the clock to 0; a change of view keeps it
  const send = useCallback((action: RelayAction) => {
    if (changesRun(state, action)) {
      cancelAnimationFrame(frame.current)
      tRef.current = 0
      setNow(0)
      setStatus('idle')
      reached.current = 0
      setStopped(false)
      if (action.type !== 'SELECT_CELL') setRan(r => ({ ...r, [state.caseId]: false }))
    } else if (action.type === 'SET_STEP' || action.type === 'SET_ATTEMPT') {
      setPinned(true)
    }
    dispatch(action)
  }, [state])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  const setLib = useCallback((caseId: CaseId, ids: string[] | null) => setLibs(l => {
    const next = { ...l }
    if (ids) next[caseId] = ids
    else delete next[caseId]
    return next
  }), [])
  const showPath = useCallback((step: string, from: 'Execution' | 'Skill' = 'Execution') => {
    const c = state.caseId, base = GRAPHS[c].defaults
    setLibs(l => ({ ...l, [c]: [...new Set([...(l[c] ?? base), ...base])] }))
    setPath({ caseId: c, step, from })
  }, [state.caseId])
  const clearPath = useCallback(() => setPath(null), [])
  const overlay = path && path.caseId === state.caseId ? path.step : null
  const overlayFrom = path?.from ?? 'Execution'

  const api = useMemo(() => {
    const run = sc.runs[state.mode]
    const follow = (status === 'playing' || status === 'paused') && !pinned
    const shown = follow ? stepAt(run, now) : run.steps.find(st => st.id === state.step) ?? run.steps[0]
    return { state, sc, dispatch: send, now, status, playing: status === 'playing', play, pause, resume, stop: finish, seek, autoStop, setAutoStop, stopped, run, shown, lnow: now - shown.t0, follow, ran,
      lib, setLib, overlay, overlayFrom, showPath, clearPath }
  }, [state, sc, send, now, status, pinned, play, pause, resume, finish, seek, autoStop, setAutoStop, stopped, ran, lib, setLib, overlay, overlayFrom, showPath, clearPath])
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>
}

export function useRelay(): RelayApi {
  const api = useContext(Ctx)
  if (!api) throw new Error('useRelay outside RelayProvider')
  return api
}
