import { useEffect, useRef } from 'react'
import { Panel } from '../../components/common/Panel'
import { MODES } from './cases'
import { useRelay } from './RelayContext'
import { UNDO_DELAY, narrate } from './narration'
import { Peek } from './Peek'
import type { StepRun } from './scenario'
import { PipelineLanes } from './PipelineLanes'
import { revealX, useSideScroll } from './sideScroll'
import { RaceChart } from './RaceChart'

/* Centre column:
     Workflow   empty before a run; while the planner runs (run.plan) the subtasks appear one
                by one; then one compact chip per step of the run shown (status, attempts, validation)
     Pipeline   the whole task under three modes on one clock, then the step timeline of one step
   The event log of earlier versions is gone: its events are in the step timeline and the
   left column's step list. */

export function stepStatus(st: StepRun, now: number): { text: string; cls: string } {
  const ck = st.clock, T = st.t0, rp = st.replay
  if (now < T) return { text: '○ pending', cls: 'is-pending' }
  if (now < T + ck.end) {
    if (st.mode === 'prompt' && now < T + ck.a1[0]) return { text: '◌ waiting for V', cls: 'is-wait' }
    if (ck.a2 && now >= T + (ck.check ?? Infinity)) return now < T + ck.check! + UNDO_DELAY ? { text: '✗ caught', cls: 'is-caught-now' }
      : { text: now < T + ck.a2[0] ? `↺ ${st.ckptId}` : '● A2 on V', cls: 'is-redo' }
    if (rp && !rp.early && now >= T + (ck.filter ?? Infinity)) return { text: '◇ escalated · on V', cls: 'is-running' }
    if (rp && now >= T + ck.a1[1]) return { text: '◌ filtering', cls: 'is-running' }
    return { text: '● A1 running', cls: 'is-running' }
  }
  if (st.mode !== 'replay' || !rp) return { text: '– not validated', cls: 'is-plain' }
  if (rp.early) return { text: '✓ A1 · early commit', cls: 'is-done' }
  return rp.rollback ? { text: '✓ A2 · redo on V', cls: 'is-caught' }
    : { text: `✓ A1 · ${rp.coverage.text}`, cls: 'is-done' }
}

export function RelayWorkflow() {
  const { run, shown, now, status, dispatch } = useRelay()
  const [p0, p1] = run.plan, planning = now < p1
  // the planner emits the subtasks one by one over its span
  // a plan of more than four steps keeps the card width of a four-step plan; the row scrolls sideways
  const many = run.steps.length > 4
  const track = useRef<HTMLDivElement>(null)
  const more = useSideScroll(track, status !== 'idle')
  useEffect(() => {
    const el = track.current, card = el?.querySelector<HTMLElement>('.rl-wf-chip.is-sel')
    if (el && card) revealX(el, card.offsetLeft, card.offsetLeft + card.offsetWidth, 8, status !== 'playing')
  }, [shown.id, status, run])
  useEffect(() => { track.current?.scrollTo({ left: 0 }) }, [run.steps.length])
  const emitted = status === 'idle' ? 0 : planning ? Math.floor((now - p0) / (p1 - p0) * (run.steps.length + 1)) : run.steps.length
  return <Panel icon="workflow" title="Workflow" expandable={false} className="rl-wf-panel" bodyClassName="rl-wf-body">
    {status === 'idle' ? <div className="rl-wf-empty">The plan appears here after Run</div> : <div className={`rl-wf-row ${many ? 'is-many' : ''}`}>
      <div className="rl-wf-view">
      <div className="rl-wf-track" ref={track}>
      {run.steps.slice(0, emitted).map(st => {
        const s = stepStatus(st, now)
        return <div key={st.id} className={`rl-wf-chip ${s.cls} ${shown.id === st.id ? 'is-sel' : ''}`}>
          <button type="button" className="rl-wf-main fx-in" aria-pressed={shown.id === st.id} onClick={() => dispatch({ type: 'SET_STEP', step: st.id })}>
            <span className="rl-wf-head"><b>{st.id}</b><span className="rl-wf-title" title={st.title}>{st.title}</span></span>
            <span key={s.text} className="rl-wf-status">{s.text}</span>
          </button>
        </div>
      })}
      </div>
      {more.l && <i className="rl-more-fade is-l" aria-hidden="true" />}
      {more.r && <i className="rl-more-fade is-r" aria-hidden="true" />}
      </div>
      {planning ? <span className="rl-wf-plan"><span className="rl-spin" aria-hidden="true" />Planning</span>
        : <span className={`rl-wf-end ${now >= run.end ? (run.official ? 'is-ok' : 'is-bad') : ''}`} title="Task checker (offline, after the task)">{now >= run.end ? (run.official ? '✓' : '✗') : '⚑'}</span>}
    </div>}
  </Panel>
}

export function RelayPipeline() {
  const { shown, state, sc, status, now, lnow, run, autoStop, setAutoStop } = useRelay()
  const planned = status !== 'idle' && now >= run.plan[1]
  const label = MODES.find(m => m.id === state.mode)!.label
  // the legend names only what the race chart can show for this task
  const steps = sc.runs.replay.steps, redo = steps.some(st => st.replay?.rollback)
  const pauseControl = <button type="button" className={`rl-stopctl ${autoStop ? 'is-on' : ''}`} aria-pressed={autoStop}
    onClick={() => setAutoStop(!autoStop)} title="Pause playback when a check fails">Pause on ✗</button>
  // what is happening now, in plain words (follows the clock, also when dragged)
  const note = status === 'idle' ? null : !planned ? { short: 'Planning', text: 'Planning: the task is split into steps', tone: 'work' as const } : narrate(shown, lnow, sc.sp)
  return <Panel icon="bolt" title="Speculative Execution Pipeline" expandable={false} className="rl-pipeline" bodyClassName="rl-pipeline-body" actions={pauseControl}>
    <RaceChart />
    <div className="rl-race-legend">
      <span><i className="k run" />student executes</span>
      <span><i className="k wait" />waits for V</span>
      <span><i className="k frag" />replay into V</span>
      <span><i className="k gate" /><i className="k gate bad" />validated ✓ / ✗</span>
      {redo && <span><i className="k back" />rolled back</span>}
      {redo && <span><i className="k redo" />redo on V</span>}
    </div>
    <div className="rl-zoom-head" title="C checkpoint · A1 first attempt · A2 redo after a rollback · V reference view">
      <span className="rl-zoom-tag">Step</span>
      {planned && <><b>{shown.id}</b><span className="rl-zoom-title">{shown.title}</span></>}
      {/* what is happening now: a short status; (i) opens the full sentence */}
      {note && <span key={note.short} className={`rl-status is-${note.tone} fx-in`} aria-live="polite">{note.short}</span>}
      {note && <Peek key={`i${shown.id}`} inline text={note.text} label="What is happening" />}
      <span className="rl-zoom-mode">{label}</span>
    </div>
    <PipelineLanes />
  </Panel>
}
