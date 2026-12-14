import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import { MODES } from './cases'
import { useRelay } from './RelayContext'
import { UNDO_DELAY } from './narration'
import { stepAt, type ModeRun, type StepRun } from './scenario'
import { revealX, useSideScroll } from './sideScroll'

/* The whole task under all three modes on one clock (the main chart):
     No Trace       each step runs at once; nothing validates it
     Sequential Retrieval  each step waits for V (hatched, p seconds), then runs on V
     TraceRace      each step runs at once while its fragments are replayed (thin
                    purple line); lightweight filtering commits a routine step at
                    once and cancels its replay (small diamond); a doubtful one is
                    validated on V (large diamond, green or red), and a miss is
                    rolled back (dashed box) and redone on V.
   Only what has happened by `now` is drawn. Click a step to inspect it below; click or
   drag the time axis to move the clock (the step under it is shown below). */

const K = { g: '#19a96e', gd: '#065f46', p: '#b79cf9', o: '#e07f0c', r: '#e5484d', rd: '#b91c1c', ink: '#132248', soft: '#64748b', grey: '#94a3b8', line: '#cbd5e1', sel: '#dbeafe' }
const MONO = 'ui-monospace, "SF Mono", Menlo, monospace'
/** keep in sync with .rl-race in relay.css */
const AX = 24, RM = 184
/** seconds the visible width holds (Spotify's longest run, 51.4 s, fits; longer runs scroll) */
const FIT = 56
/** advance of the 11px mono outcome text */
const OW = 7.25

/** the outcome under the time: one line, or split at ' · ' when it does not fit */
function outcomeLines(text: string, room: number): string[] {
  if (text.length * OW <= room) return [text]
  const parts = text.split(' · ')
  const lines: string[] = []
  for (const p of parts) {
    const last = lines.length ? lines[lines.length - 1] : null
    if (last !== null && (last + ' · ' + p).length * OW <= room) lines[lines.length - 1] = last + ' · ' + p
    else lines.push(p)
  }
  return lines.slice(0, 2)
}

export function RaceChart() {
  const { sc, state, now, status, dispatch, shown, seek, run } = useRelay()
  const box = useRef<HTMLDivElement>(null)
  const [{ W, HB }, setSize] = useState({ W: 560, HB: 160 })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => { if (el.clientWidth > 0) setSize({ W: el.clientWidth, HB: el.clientHeight }) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const pL = 8
  // one scale for every task: the view holds FIT seconds; a longer task (Chinook's Sequential Retrieval) keeps the
  // same widths and scrolls sideways (WC: the width of the whole chart)
  const scale = (W - pL - RM) / Math.min(sc.end, FIT)
  const X = (t: number) => pL + t * scale
  const WC = Math.max(W, Math.ceil(X(sc.end) + RM))
  const scroller = useRef<HTMLDivElement>(null)
  const more = useSideScroll(scroller)
  // three rows fill the chart's height (.rl-race); bars scale with them
  const ROW = Math.max(40, (HB - AX - 4) / 3), BH = Math.round(Math.max(22, Math.min(34, ROW * 0.46)))
  const H = AX + ROW * 3 + 4
  const upto = (t: number) => Math.min(t, now)

  const rowNodes = MODES.map((m, i) => {
    const run: ModeRun = sc.runs[m.id], y = AX + i * ROW + ROW / 2, sel = m.id === state.mode
    const parts: ReactNode[] = []
    /** draw [from, to] (global) clipped to now */
    const span = (key: string, from: number, to: number, el: (x0: number, w: number) => ReactNode) => {
      if (now <= from) return
      parts.push(<g key={key}>{el(X(from), Math.max(1.5, X(upto(to)) - X(from)))}</g>)
    }
    span('plan', run.plan[0], run.plan[1], (x, w) => <rect x={x} y={y - 4} width={w} height={8} rx={3} fill="#e2e8f0" />)
    for (const st of run.steps) {
      const T = st.t0, ck = st.clock, isShown = st.id === shown.id
      if (isShown && now > T) parts.push(<rect key={`hl${st.id}`} x={X(T) - 2} y={y - ROW / 2 + 2} width={X(upto(T + ck.end)) - X(T) + 4} height={ROW - 4} rx={5}
        fill={sel ? K.sel : '#eef4ff'} stroke={sel ? '#1b69e6' : 'none'} strokeWidth={1.2} />)
      // the trace side: Sequential Retrieval waits for V; TraceRace replays it alongside the student
      if (m.id === 'prompt') span(`w${st.id}`, T, T + ck.a1[0], (x, w) => <g><title>{`${st.id} waits ${st.waited}s for V`}</title>
        <rect x={x} y={y - BH / 2} width={w} height={BH} rx={3} fill="url(#rc-hatch)" stroke={K.line} /></g>)
      if (m.id === 'replay' && ck.replay) span(`t${st.id}`, T, T + (ck.cancel ?? ck.guard?.[1] ?? ck.replay[1]), (x, w) => <rect x={x} y={y + BH / 2 + 2} width={w} height={3} rx={1.5} fill={K.p} />)
      const rolled = !!st.replay?.rollback && now >= T + (ck.check ?? Infinity) + UNDO_DELAY
      span(`a${st.id}`, T + ck.a1[0], T + ck.a1[1], (x, w) => <g>
        <title>{`${st.id} · ${st.title} · first attempt`}</title>
        <rect x={x} y={y - BH / 2} width={w} height={BH} rx={3} fill={rolled ? '#fff' : K.g} stroke={rolled ? K.grey : 'none'} strokeWidth={1.3} strokeDasharray={rolled ? '3 2' : undefined} />
        {w > 21 && <text x={x + (w > 28 ? 6 : 3)} y={y + 5} fontSize={13} fontWeight={800} fill={rolled ? K.soft : '#fff'}>{st.id}</text>}
      </g>)
      // phase 1 (filter): a routine step commits at its gate; a doubtful one is decided at its gate on V
      const early = !!st.replay?.early, gate = early ? ck.filter : ck.check
      if (gate !== undefined && now >= T + gate) {
        const ok = !st.replay?.rollback, gx = X(T + gate), s = early ? 4.5 : 5.5
        parts.push(<g key={`g${st.id}`} className="fx-in"><title>{early ? `${st.id} · early commit` : `${st.id} · validated on V`}</title>
          <rect x={gx - s} y={y - s} width={2 * s} height={2 * s} transform={`rotate(45 ${gx} ${y})`} fill={ok ? K.g : K.r} stroke="#fff" strokeWidth={1} /></g>)
      }
      if (ck.a2) {
        span(`b${st.id}`, T + ck.a2[0], T + ck.a2[1], (x, w) => <g><title>{`${st.id} · redo on V`}</title>
          <rect x={x} y={y - BH / 2} width={w} height={BH} rx={3} fill={K.gd} /></g>)
      }
    }
    const done = now >= run.end
    const out = outcomeLines(run.outcome, WC - X(run.end) - 30)
    return <g key={m.id} opacity={sel ? 1 : 0.72}>
      <rect x={0} y={y - ROW / 2} width={WC} height={ROW} fill="transparent" />
      {parts}
      {run.steps.map((st: StepRun) => now > st.t0 && <rect key={`hit${st.id}`} x={X(st.t0)} y={y - ROW / 2} width={Math.max(4, X(st.t0 + st.clock.end) - X(st.t0))} height={ROW}
        fill="transparent" style={{ cursor: 'pointer' }} onClick={() => dispatch({ type: 'SET_STEP', step: st.id, mode: m.id })}><title>{`Inspect ${st.id} · ${m.label}`}</title></rect>)}
      {done && <g className="fx-in">
        <circle cx={X(run.end) + 12} cy={y} r={9.5} fill={run.official ? K.g : K.r} />
        <text x={X(run.end) + 12} y={y + 5} textAnchor="middle" fontSize={13} fontWeight={800} fill="#fff">{run.official ? '✓' : '✗'}</text>
        <text x={X(run.end) + 28} y={y - (out.length > 1 ? 8 : 2)} fontSize={15} fontWeight={800} fill={K.ink} fontFamily={MONO} stroke="#fff" strokeWidth={4} paintOrder="stroke">{run.end.toFixed(1)}s</text>
        {out.map((l, k) => <text key={k} x={X(run.end) + 28} y={y + (out.length > 1 ? 7 : 14) + k * 13} fontSize={12} fontWeight={600} fill={K.soft} fontFamily={MONO} stroke="#fff" strokeWidth={4} paintOrder="stroke">{l}</text>)}
      </g>}
    </g>
  })

  const ticks: number[] = []
  // every 5 s, or 10 / 20 s on a long task (labels at least ~46px apart)
  const tickStep = [5, 10, 20].find(d => X(d) - X(0) >= 46) ?? 20
  for (let t = 0; t <= sc.end + 0.01; t += tickStep) ticks.push(t)
  const head = status !== 'idle' && Number.isFinite(now) ? X(Math.min(now, sc.end)) : null
  useEffect(() => { scroller.current?.scrollTo({ left: 0 }) }, [sc])
  useEffect(() => { if (status === 'playing' && head !== null) revealX(scroller.current, head - 40, head + 120, 24, false) }, [status, head])
  const shownRun = run.steps.find(s => s.id === shown.id)
  const shownX = shownRun ? [X(shownRun.t0), X(shownRun.t0 + shownRun.clock.end)] : null
  useEffect(() => { if (status !== 'playing' && shownX) revealX(scroller.current, shownX[0] - 16, shownX[1] + 16) }, [shown.id, state.mode]) // eslint-disable-line react-hooks/exhaustive-deps
  // click or drag the axis: the clock moves there, and the step running then is shown below
  const drag = useRef(false)
  const toTime = (e: RPointerEvent<SVGRectElement>) => {
    const r = (e.currentTarget.ownerSVGElement ?? e.currentTarget).getBoundingClientRect()
    return Math.max(0, Math.min(sc.end, (e.clientX - r.left - pL) / scale))
  }
  const go = (t: number) => {
    seek(t)
    if (t < sc.end) dispatch({ type: 'SET_STEP', step: stepAt(run, t).id })
  }
  const down = (e: RPointerEvent<SVGRectElement>) => {
    if (status === 'idle') return
    drag.current = true
    e.currentTarget.setPointerCapture(e.pointerId)
    go(toTime(e))
  }
  const move = (e: RPointerEvent<SVGRectElement>) => { if (drag.current) go(toTime(e)) }

  return <div className="rl-race">
    <div className="rl-race-labels">
      <span className="rl-race-cap" title="the whole task under each mode, on one clock">Whole task</span>
      {MODES.map(m => <button key={m.id} type="button" className={m.id === state.mode ? 'is-on' : ''} aria-pressed={m.id === state.mode}
        title={m.hint} onClick={() => dispatch({ type: 'SET_MODE', mode: m.id })}>{m.label}</button>)}
    </div>
    <div className="rl-race-plot" ref={box}>
      <div className={`rl-race-scroll ${more.l || more.r ? 'is-wide' : ''}`} ref={scroller}>
      <svg width={WC} height={H} viewBox={`0 0 ${WC} ${H}`} role="img" aria-label={`Whole task under three modes · ${sc.c.label}`}>
        <defs><pattern id="rc-hatch" width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width={6} height={6} fill="#f8fafc" /><rect width={2.6} height={6} fill="#cbd5e1" /></pattern></defs>
        {ticks.map(t => <g key={t}>
          <line x1={X(t)} y1={AX - 4} x2={X(t)} y2={H} stroke="#eef2f7" />
          {(head === null || Math.abs(X(t) + 12 - head) > 40) && <text x={X(t) + 3} y={16} fontSize={12.5} fill={K.soft} fontFamily={MONO}>{t}s</text>}
        </g>)}
        {[1, 2].map(i => <line key={i} x1={0} y1={AX + i * ROW} x2={WC} y2={AX + i * ROW} stroke="#f1f5f9" />)}
        {head !== null && <line x1={head} y1={AX - 4} x2={head} y2={H} stroke={K.ink} strokeWidth={1.6} pointerEvents="none" />}
        {rowNodes}
        {head !== null && <g pointerEvents="none">
          <rect x={head - 26} y={1} width={52} height={18} rx={9} fill={K.ink} />
          <text x={head} y={14.5} textAnchor="middle" fontSize={12} fontWeight={800} fill="#fff" fontFamily={MONO}>{now.toFixed(1)}s</text>
        </g>}
        <rect className={`rl-scrub ${status === 'idle' ? '' : 'is-on'}`} data-noscroll="" x={0} y={0} width={WC} height={AX - 2} fill="transparent"
          onPointerDown={down} onPointerMove={move} onPointerUp={() => { drag.current = false }} onPointerCancel={() => { drag.current = false }} />
      </svg>
      </div>
      {more.l && <i className="rl-more-fade is-l" aria-hidden="true" />}
      {more.r && <i className="rl-more-fade is-r" aria-hidden="true" />}
    </div>
  </div>
}
