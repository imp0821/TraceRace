import { useState } from 'react'
import { Panel } from '../../components/common/Panel'
import { Icon } from '../../components/common/Icon'
import { CASES, CASE_IDS, MODES, STUDENT, type CaseId, type Mode } from './cases'
import { useRelay } from './RelayContext'
import { useWorkbench } from '../../app/WorkbenchContext'
import { stepStatus } from './RelayCenter'
import { Peek } from './Peek'
import { isPristine, traceOf, type ModeRun, type Scenario, type StepRun } from './scenario'

/* User Console
     thread    the student's reply. All three modes run the task on one clock, so the reply has one
               tab per mode (like best-of-N versions); a tab selects the run every panel shows.
               The run's work is one row per step: it grows while the run works and its header
               becomes "Worked for Xs" when it is done (click to fold), then the reply and the
               Task checker's verdict.
               Before a run the thread is a start view: the two tasks and the three ways they run.
     composer  compact in every state: the task (a preset), the student, and
               Run / Pause / Skip. Run sends the task: its prompt appears in the thread as the user's message. */

/** the student's last message. It reports success whether or not the result is right:
    on Spotify a wrong playlist is a silent error; on Chinook the blocked DELETE is visible */
const REPLY: Record<CaseId, { ok: string; bad: string }> = {
  spotify: {
    ok: 'Created the playlist "EDM Top 6" with 6 songs, texted its link to Dana Reyes, and saved the titles in a note.',
    bad: 'Created the playlist "EDM Top 6" with 6 songs, texted its link to Dana Reyes, and saved the titles in a note.',
  },
  chinook: {
    ok: "Added Sarah Johnson and Mike Chen, updated titles, customers and managers, recorded their performance, and deleted Robert King after moving his customers.",
    bad: 'Added Sarah Johnson and Mike Chen, updated titles, customers and managers, and recorded their performance. Deleting Robert King failed: a foreign key still points to him.',
  },
}

/** where each task comes from, and one line per mode for the start view */
const SOURCE: Record<CaseId, string> = { spotify: 'AppWorld', chinook: 'MCPMark · PostgreSQL' }
const MODE_LINE: Record<Mode, string> = { off: 'student alone · no validation', prompt: 'waits for V before each step', replay: 'runs at once · validates on V' }

/** Derive the final checks from the selected simulation. */
function checksOf(sc: Scenario, run: ModeRun): { name: string; detail: string; ok: boolean }[] {
  const focus = run.steps.find(st => st.focus)!, t = focus.top6
  if (sc.sp && t) {
    const hits = (t.a2 ?? t.a1).filter(i => t.truth.includes(i)).length
    return [
      { name: 'playlist "EDM Top 6"', detail: `${hits}/6 songs`, ok: hits === 6 },
      { name: 'text to Dana Reyes', detail: 'playlist link', ok: true },
      { name: 'note "EDM Top 6"', detail: `${hits}/6 titles`, ok: hits === 6 },
    ]
  }
  const ok = run.official
  return [
    { name: 'Sarah Johnson, Mike Chen added', detail: '2 rows', ok: true },
    { name: 'titles, phone, managers updated', detail: '6 rows', ok: true },
    { name: 'customers 1–6 reassigned', detail: '6 rows', ok: true },
    { name: 'employee_performance', detail: '2 rows', ok: true },
    { name: "Robert King's customers moved", detail: ok ? '3 rows' : '3 left', ok },
    { name: 'Robert King deleted', detail: ok ? '1 row' : 'FK blocked', ok },
  ]
}

/** how the run worked, next to "Worked for" */
function howOf(run: ModeRun): string {
  if (run.mode === 'off') return 'not validated'
  const redo = run.misses ? ` · ${run.misses} redo` : ''
  return `waited ${run.waited.toFixed(1)}s${run.mode === 'replay' ? redo : ''}`
}

/** a step's final state in the folded work list */
function stepResult(st: StepRun): { glyph: string; tone: string; text: string } {
  const rp = st.replay
  // the baselines validate nothing: say what the student read (No Trace) or how long it waited for V
  if (st.mode === 'off') {
    const note = st.a1Code.find(l => l.tone === 'note')?.text.replace(/^#\s*/, '').replace(/\s·\s\d+ writes?$/, '')
    return { glyph: '–', tone: 'plain', text: note || 'done' }
  }
  if (st.mode === 'prompt' || !rp) return { glyph: '–', tone: 'plain', text: `waited ${st.waited.toFixed(1)}s` }
  if (rp.early) return { glyph: '✓', tone: 'ok', text: 'early commit' }
  if (rp.rollback) return { glyph: '↺', tone: 'redo', text: 'redo on V' }
  return { glyph: '✓', tone: 'ok', text: rp.guard ? 'guard · validated' : 'validated on V' }
}

/** the work of the run: one row per step started so far. It grows while the run works (the running
    step shows its phase) and folds under "Worked for Xs" once it is done; open by default */
function Work() {
  const { run, now, status, dispatch } = useRelay()
  const [open, setOpen] = useState(true)
  const live = now < run.end, planning = now < run.steps[0].t0
  const steps = run.steps.filter(st => now >= st.t0)
  return <>
    <button type="button" className={`rl-fold ${live ? 'is-live' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
      <svg className={`chev ${open ? 'is-open' : ''}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2 L6.5 5 L3.5 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      {live ? <>{status === 'playing' ? <span className="rl-spin" aria-label="running" /> : <span className="rl-pz" aria-label="paused">❚❚</span>}
        {planning ? 'Planning' : status === 'playing' ? 'Working' : 'Paused'}<span className="sum">{now.toFixed(1)}s</span></>
        : <>Worked for {run.end.toFixed(1)}s<span className="sum">{howOf(run)}</span></>}
    </button>
    {open && steps.length > 0 && <div className={`rl-worklist ${steps.length > 5 ? 'is-many' : ''}`}>{steps.map(st => {
      const done = now >= st.t0 + st.clock.end, r = stepResult(st)
      const phase = stepStatus(st, now).text
      const text = done ? r.text : phase.startsWith('↺') ? `rolled back to ${st.ckptId}` : phase.startsWith('✗') ? 'caught' : phase.replace(/^\S+\s/, '')
      return <button key={st.id} type="button" className={`fx-in ${done ? '' : 'is-cur'}`} onClick={() => dispatch({ type: 'SET_STEP', step: st.id })} title={`Inspect ${st.id}`}>
        <i className={done ? r.tone : 'cur'}>{done ? r.glyph : '●'}</i><em>{st.id}</em><span>{st.title}</span><small key={text} className="fx-in">{text}</small>
      </button>
    })}</div>}
  </>
}

/** before a run: the tasks ((i) shows the prompt) and the three ways each one runs */
function Starter() {
  const { state, dispatch } = useRelay()
  return <div className="rl-starter">
    <span className="rl-label">Task</span>
    {CASE_IDS.map(id => {
      const c = CASES[id], on = id === state.caseId
      return <div key={id} className="rl-scard-wrap"><button type="button" className={`rl-scard ${on ? 'is-on' : ''}`} aria-pressed={on}
        onClick={() => dispatch({ type: 'SELECT_CELL', caseId: id, mode: state.mode })}>
        <span className="rl-scard-ico">{c.kind === 'chinook' ? <Icon name="database" size={16} />
          : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>}</span>
        <span className="rl-scard-txt"><b>{c.label}</b><q>{c.task}</q><small>{SOURCE[id]} · {c.steps.length} steps</small></span>
      </button><Peek text={c.task} /></div>
    })}
    <span className="rl-label">Three runs · one clock</span>
    <dl className="rl-modes">{MODES.map(m => <div key={m.id} className={m.id === 'replay' ? 'is-ours' : ''}><dt>{m.label}</dt><dd>{MODE_LINE[m.id]}</dd></div>)}</dl>
  </div>
}

function Reply() {
  const { sc, run, now, status, state } = useRelay()
  const { setPage } = useWorkbench()
  if (status === 'idle') return null
  const ok = run.official, done = now >= run.end
  return <div className="rl-done">
    <Work />
    {done && <p className="rl-answer fx-in">{ok ? REPLY[sc.c.kind].ok : REPLY[sc.c.kind].bad}</p>}
    {done && <div className={`rl-verdict fx-in ${ok ? 'is-ok' : 'is-bad'}`} title="Task checker: offline, after the task">
      <b>{ok ? '✓ Task checker passed' : '✗ Task checker failed'}</b>
      {/* a successful TraceRace run is distilled into a skill: the way to the Skill page */}
      {ok && state.mode === 'replay' && <button type="button" className="rl-skill-go" title="the skill distilled from this run" onClick={() => setPage('library')}>Skill ↗</button>}
      <ul>{checksOf(sc, run).map(c => <li key={c.name} className={c.ok ? '' : 'is-bad'}><span>{c.name}</span><small>{c.detail}</small><i>{c.ok ? '✓' : '✗'}</i></li>)}</ul>
    </div>}
  </div>
}

export function RelayConsole() {
  const { state, sc, dispatch, now, status, play, pause, resume, stop, stopped } = useRelay()
  const { studentCatalog, openLiveExecution } = useWorkbench()
  const edited = !isPristine(state)
  return <Panel icon="chat" title="User Console" expandable={false} bodyClassName="console-body rl-console">
    {status === 'idle' ? <div className="rl-thread is-empty"><Starter /></div> : <div className="rl-thread">
      {/* Run sends the task: its prompt becomes the user's message */}
      <div className="rl-user"><p>{sc.c.task}</p><Peek text={sc.c.task} /></div>
      <div className="rl-runs" role="tablist" aria-label="Runs of the task">
        {MODES.map(m => {
          const r = sc.runs[m.id], sel = state.mode === m.id, done = now >= r.end
          return <button key={m.id} type="button" role="tab" aria-selected={sel} title={m.hint}
            className={`rl-runtab ${sel ? 'is-sel' : ''} ${m.id === 'replay' ? 'is-ours' : ''}`} onClick={() => dispatch({ type: 'SET_MODE', mode: m.id })}>
            <b>{m.label}</b>
            <span>{done ? <><i className={r.official ? 'y' : 'x'}>{r.official ? '✓' : '✗'}</i>{r.end.toFixed(1)}s</>
              : <span className="rl-spin" aria-label="running" />}</span>
          </button>
        })}
      </div>
      <div key={state.mode} className="rl-reply rl-xfade" role="tabpanel"><Reply /></div>
    </div>}
    <div className="rl-composer">
      {/* before a run the start view picks the task; the composer only names it once the task is sent */}
      {(status !== 'idle' || edited) && <div className="rl-ctx">
        {status !== 'idle' && <select className="rl-preset" aria-label="Task" value={state.caseId}
            onChange={e => dispatch({ type: 'SELECT_CELL', caseId: e.target.value as CaseId, mode: state.mode })}>
            {CASE_IDS.map(id => <option key={id} value={id}>{CASES[id].label} · {CASES[id].steps.length} steps</option>)}
          </select>}
        {edited && <span className="rl-ctxchip" title="Set in card 1 of Run Details">{traceOf(state).label}
          <button type="button" aria-label="Reset to the default setup" onClick={() => dispatch({ type: 'RESET' })}>✕</button></span>}
      </div>}
      <div className="rl-task-btns">
        <select className="rl-model" aria-label="Student model" value="" onChange={event => {
          if (event.target.value) openLiveExecution(event.target.value, sc.sp ? sc.c.task : undefined)
        }}>
          <option value="">{STUDENT.name} · Demo</option>
          <optgroup label="Live models">
            {studentCatalog.models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
            {!studentCatalog.models.length && <option disabled value="unavailable">
              {studentCatalog.failed ? 'Live models unavailable' : 'Loading models…'}
            </option>}
          </optgroup>
        </select>
        <span className="sp" />
        {status === 'playing' && <button type="button" className="rl-btn" onClick={pause}>❚❚ Pause</button>}
        {status === 'paused' && <button type="button" className={`rl-btn ${stopped ? 'is-attn' : ''}`} onClick={resume}><Icon name="play" size={12} /> Resume</button>}
        {status === 'playing' || status === 'paused'
          ? <button type="button" className="rl-btn is-solid" onClick={stop}>Skip</button>
          : <button type="button" className="rl-btn is-solid" onClick={play}><Icon name="play" size={12} /> {status === 'done' ? 'Run again' : 'Run'}</button>}
      </div>
      {studentCatalog.failed && <button type="button" className="link-btn" onClick={studentCatalog.retry}>Retry loading live models</button>}
    </div>
  </Panel>
}
