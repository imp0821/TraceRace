import { useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import { MODES } from './cases'
import { useRelay } from './RelayContext'
import { dec, utilText, type StepRun } from './scenario'
import { attemptSpans, callAt, replaySpans, type Span } from './spans'
import { UNDO_DELAY } from './narration'

/* The step shown (picked in the race chart or the workflow, or the running one), as a
   trace / span view on the step's own clock (the axis in global seconds). Three bands,
   numbered and coloured like the three cards of Run Details:
     1 Fragment Composition   retrieve · assemble, then one span per replayed read (song library,
                        album library, …); the V tag counts the rows as each read returns and
                        stays available until V's last use. An early commit cancels the replay
     2 Student attempt   one span per call of the attempt (reads, compute, writes; rows taken
                        from V in purple), captioned with the attempt and, once done, its counts.
                        TraceRace's writes are hatched while private. A rejected A1 is rolled
                        back to the checkpoint (the one arrow) and A2 redoes the step on V
     3 Validation   one row per attempt: the evidence and the verdict as chips, left of
                        the attempt's validation line
   Spans (spans.ts), the V tag, validation lines, chips and checkpoint tags; everything is
   horizontal or vertical. Nothing is drawn before it happens: a span appears when its call
   starts and grows until it returns; new elements fade in (relay.css). Before the plan
   exists the timeline is empty. The axis can be clicked and dragged to move the clock. */

const K = { g: '#19a96e', gd: '#0b6b4b', p: '#7e4ef2', pd: '#4c1d95', pl: '#b79cf9', pm: '#8b5cf6', pdd: '#6d28d9', o: '#e07f0c', od: '#8a5206', r: '#e5484d', rd: '#b91c1c', ink: '#132248', soft: '#64748b', grey: '#94a3b8', line: '#cbd5e1' }
/** the axis row; the three bands share the rest 32 : 38 : 30 (keep in sync with .rl-lanes) */
export const LANE_AX = 30
const SHARE = [0.32, 0.38, 0.30]

let measureCtx: CanvasRenderingContext2D | null = null
function textW(text: string, size: number, weight = 700): number {
  if (!measureCtx && typeof document !== 'undefined') measureCtx = document.createElement('canvas').getContext('2d')
  if (!measureCtx) return text.length * size * 0.6
  measureCtx.font = `${weight} ${size}px ${getComputedStyle(document.body).fontFamily}`
  return measureCtx.measureText(text).width
}

/** the attempt's own summary (the code's last comment), e.g. "20 rows · 22 reads" without its writes */
function summary(st: StepRun, lines = st.a1Code): string {
  const note = [...lines].reverse().find(l => l.tone === 'note')
  return note ? note.text.replace(/^#\s*/, '') : ''
}

type ChipTone = 'ok' | 'bad' | 'warn' | 'none' | 'commit' | 'grey'
/** `wait`: from then until `at` the chip holds a breathing placeholder (`quick check…`, `checking on V…`) */
interface Chip { text: string; short?: string; tone: ChipTone; at: number; wait?: number; waitText?: string }
interface Row { name: string; at: number; ok: boolean | null; chips: Chip[]; top: 'v' | 'cut' | 'bar' }

export function PipelineLanes() {
  const { shown: st, lnow: now, now: gnow, run, status, seek, dispatch } = useRelay()
  const box = useRef<HTMLDivElement>(null)
  const [{ W, H }, setSize] = useState({ W: 600, H: 360 })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => { if (el.clientWidth > 0) setSize({ W: el.clientWidth, H: el.clientHeight }) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const ck = st.clock, rp = st.replay, mode = st.mode, idle = status === 'idle'
  // the steps exist once the planner is done
  const planned = !idle && gnow >= run.plan[1]
  // the canceled part of a replay stays in view
  const t0 = -0.6, tEnd = Math.max(ck.end, ck.cancel !== undefined ? ck.replay?.[1] ?? 0 : 0) + 0.35
  const pL = 14, pR = W - 24
  const X = (t: number) => pL + (t - t0) * (pR - pL) / (tEnd - t0)
  const T = (x: number) => t0 + (x - pL) * (tEnd - t0) / (pR - pL)
  // bands: 1 and 2 share what the axis and band 3 leave, 42 : 58; bars shrink when the room is short
  const rest = Math.max(180, H - LANE_AX), h1 = rest * SHARE[0], h2 = rest * SHARE[1], h3 = rest - h1 - h2
  const top1 = LANE_AX, top2 = top1 + h1, top3 = top2 + h2
  // spans are slim like a trace viewer's; band 1 keeps room above for labels of narrow spans,
  // band 2 for the attempt's caption and the rollback arrow
  const bh1 = Math.round(Math.max(30, Math.min(40, h1 * 0.3))), bh2 = Math.round(Math.max(32, Math.min(42, h2 * 0.27)))
  const fs = bh2 >= 36 ? 12.5 : 12
  const y1 = top1 + (h1 - bh1) / 2 + 5, cy1 = y1 + bh1 / 2
  const y2 = top2 + (h2 - bh2) / 2 + 14
  const compact = W < 560

  const parts: ReactNode[] = []
  let seq = 0
  /** an element that appears at local time t (nothing before it happens) */
  const at = (t: number, node: ReactNode) => {
    const key = seq++
    if (idle || t > now) return
    parts.push(<g key={key} className="fx-in">{node}</g>)
  }
  /** a bar that grows with the clock from its start to its end */
  const right = (from: number, to: number) => X(Math.max(from, Math.min(now, to)))

  /** a bar with one or two lines inside; lines that do not fit are left out (the tooltip stays) */
  const bar = (from: number, to: number, y: number, h: number, look: { fill: string; stroke?: string; dash?: string; ink?: string; sub?: string },
    title: string, sub: string | null, tip: string) => {
    const x0 = X(from), x1 = right(from, to), w = Math.max(3, x1 - x0)
    // a narrow bar keeps the part of its title before ' · ' (e.g. A2), or nothing
    const brief = title.split(' · ')[0], name = textW(title, 13.5) + 20 <= w ? title : textW(brief, 13.5) + 20 <= w ? brief : ''
    const t1 = !!name, t2 = !!sub && h >= 40 && textW(sub, 12.5, 500) + 20 <= w && name === title
    return <g><title>{tip}</title>
      <rect x={x0} y={y} width={w} height={h} rx={7} fill={look.fill} stroke={look.stroke ?? 'none'} strokeWidth={look.stroke ? 1.6 : 0} strokeDasharray={look.dash} />
      {t1 && <text x={x0 + 11} y={y + (t2 ? h / 2 - 3 : h / 2 + 5)} fontSize={13.5} fontWeight={700} fill={look.ink ?? '#fff'}>{name}</text>}
      {t2 && <text x={x0 + 11} y={y + h / 2 + 13} fontSize={12.5} fontWeight={500} fill={look.sub ?? look.ink ?? '#fff'} opacity={look.sub ? 1 : 0.9}>{sub}</text>}
    </g>
  }

  // ---- spans: one per call, the label inside when it fits (the tooltip always names the call).
  // Fill and stroke are styles, so a rolled-back attempt fades to its dashed outline (relay.css)
  type Look = { fill: string; stroke?: string; dash?: string; ink: string }
  const LOOK: Record<string, Look> = {
    retrieve: { fill: K.pl, ink: '#fff' }, assemble: { fill: K.pm, ink: '#fff' }, replay: { fill: K.pdd, ink: '#fff' },
    read: { fill: K.g, ink: '#fff' }, compute: { fill: '#c9efdc', ink: K.gd }, view: { fill: '#e4dafd', ink: K.pd },
    write: { fill: K.gd, ink: '#fff' }, priv: { fill: 'url(#pl-priv)', stroke: K.gd, ink: K.gd },
    gone: { fill: '#fff', stroke: K.grey, dash: '4 3', ink: K.grey },
  }
  const call = (sp: Pick<Span, 'from' | 'to' | 'label' | 'short' | 'tip'>, y: number, h: number, look: Look) => {
    const x0 = X(sp.from), w = Math.max(2, right(sp.from, sp.to) - x0 - 2)
    // the full name, then the full name a little smaller, then the short form
    const fit = (t: string, size: number) => !!t && textW(t, size, 600) + 10 <= w
    const [name, size] = fit(sp.label, fs) ? [sp.label, fs] : fit(sp.label, fs - 1.5) ? [sp.label, fs - 1.5] : fit(sp.short, fs) ? [sp.short, fs] : ['', fs]
    // a call in flight breathes and its name trails off (…) until it returns
    const running = now < sp.to
    return <g className={`pl-span ${running ? 'is-run' : ''}`}><title>{sp.tip}</title>
      <rect x={x0} y={y} width={w} height={h} rx={5} style={{ fill: look.fill, stroke: look.stroke ?? 'transparent' }} strokeWidth={1.3} strokeDasharray={look.dash} />
      {name && <text x={x0 + 5} y={y + h / 2 + size / 3} fontSize={size} fontWeight={600} style={{ fill: look.ink }}>{name}{running && fit(`${name}…`, size) ? '…' : ''}</text>}</g>
  }
  /** a caption over a group of spans: its name from the start; while the group runs, the call in
      flight (`reading album library…`); its counts once the group is done. Counts: the first option
      that fits before `limit` (the next caption, else the plot's edge) */
  let capEnd = -Infinity
  const caption = (from: number, to: number, y: number, name: string, stats: string[], tone: string, muted: string, limit = W - 6, live: string | null = null) => {
    const nw = textW(name, 13, 800), x = Math.max(X(from) + 1, capEnd + 12)
    let st = ''
    // the first counts that fit in place; none when nothing fits (a caption never moves onto a line)
    st = stats.filter(Boolean).find(c => x + nw + 8 + textW(c, 12.5, 500) <= limit) ?? ''
    capEnd = x + nw + (st ? 8 + textW(st, 12.5, 500) : 0)
    at(from, <text x={x} y={y} fontSize={13} fontWeight={800} fill={tone}>{name}</text>)
    if (st) at(to, <text x={x + nw + 8} y={y} fontSize={12.5} fontWeight={500} fill={muted}>{st}</text>)
    if (live && !idle && now >= from && now < to && x + nw + 8 + textW(live, 12.5, 500) <= limit)
      parts.push(<text key={`live:${from}`} x={x + nw + 8} y={y} fontSize={12.5} fontWeight={500} fontStyle="italic" fill={muted}>{live}</text>)
  }

  // ---- band 1 · Path Assembly: retrieve · assemble · the replayed reads → V
  const v = st.v, hasV = mode !== 'off' && !!v && !!ck.replay && ck.retrieve !== undefined && ck.distill !== undefined
  const ready = ck.guard?.[1] ?? ck.replay?.[1] ?? 0
  /** the last moment V is used: the redo, the validation, or the attempt on V */
  const vEnd = mode === 'prompt' ? ck.a1[1] : rp?.rollback && ck.a2 ? ck.recheck ?? ck.a2[1] : ck.check ?? ck.end
  // the V tag keeps clear of the validation line that starts on V: `V · 79 rows`, else `V · 79`
  const vLong = v ? `V · ${v.rows} ${v.rows === 1 ? 'row' : 'rows'}${v.ok ? '' : ' ✗'}` : '', vShort = v ? `V · ${v.rows}${v.ok ? '' : ' ✗'}` : ''
  const lineX = rp && !rp.early && ck.check !== undefined ? X(ck.check) : Infinity
  const vRoom = lineX - 9 - (X(ready) + 5)
  // when even the short tag does not fit before the line, it goes just after the line
  const vAfter = textW(vShort, 13.5, 800) + 22 > vRoom
  const vx = vAfter ? lineX + 9 : X(ready) + 5
  const vText = vAfter || textW(vLong, 13.5, 800) + 22 <= vRoom ? vLong : vShort
  const vw = textW(vText, 13.5, 800) + 22
  if (hasV && v && ck.replay) {
    const [r0, r1] = ck.replay, cut = ck.cancel ?? Infinity, reads = replaySpans(st)
    at(ck.retrieve!, call({ from: ck.retrieve!, to: ck.distill!, label: 'retrieve', short: 'find', tip: `retrieve ${st.tr.frags.length} fragment${st.tr.frags.length > 1 ? 's' : ''} from the trace graph` }, y1, bh1, LOOK.retrieve))
    at(ck.distill!, call({ from: ck.distill!, to: r0, label: 'assemble', short: 'build', tip: 'assemble the execution DAG from the candidate paths' }, y1, bh1, LOOK.assemble))
    // the replay: one bar, a tick where each read returns; the caption names the read in flight
    const rEnd = Math.min(r1, cut), n = reads.reduce((a, sp) => a + (sp.calls ?? 0), 0)
    at(r0, <g>{call({ from: r0, to: rEnd, label: 'replay reads', short: 'replay', tip: reads.map(sp => sp.tip).join('\n\n') }, y1, bh1, LOOK.replay)}
      {reads.slice(0, -1).filter(sp => sp.to < rEnd && now >= sp.to).map(sp => <line key={sp.label} x1={X(sp.to) - 1} y1={y1 + bh1 - 8} x2={X(sp.to) - 1} y2={y1 + bh1 - 2} stroke="#fff" strokeWidth={1.5} opacity={0.85} />)}</g>)
    const flight = callAt(reads, now)
    caption(r0, ck.cancel === undefined ? r1 : Infinity, y1 - 8, 'replay', [`${reads.length} read${reads.length === 1 ? '' : 's'} · ${n} call${n === 1 ? '' : 's'}`, `${n} call${n === 1 ? '' : 's'}`], K.pd, K.soft, W - 6, flight && now < cut ? `reading ${flight}…` : null)
    capEnd = -Infinity
    if (ck.cancel !== undefined) at(ck.cancel, <g><title>lightweight filtering committed the step; the replay is canceled</title>
      <rect x={X(ck.cancel)} y={y1} width={Math.max(0, X(r1) - X(ck.cancel))} height={bh1} rx={5} fill="none" stroke={K.grey} strokeDasharray="4 3" />
      {X(r1) - X(ck.cancel) > 80 && <text x={X(ck.cancel) + 10} y={y1 + bh1 / 2 + 4.5} fontSize={13} fontWeight={700} fill={K.grey}>canceled</text>}</g>)
    if (rp?.guard && ck.guard) {
      const [g0, g1] = ck.guard, chip = `${rp.guard.rows} rows dropped`, cw = textW(chip, 12.5) + 18
      at(g0, bar(g0, g1, y1, bh1, { fill: '#fff4db', stroke: K.o, ink: K.od }, 'guard', null, `guard: ${rp.guard.test} changes ${rp.guard.rows} rows of V; a replayed decision made them, they are dropped`))
      at(g1, <g><rect x={X(g0)} y={y1 - 27} width={cw} height={22} rx={6} fill="#fff4db" stroke="#f3bd6c" />
        <text x={X(g0) + 9} y={y1 - 11.5} fontSize={12.5} fontWeight={700} fill={K.od}>{chip}</text></g>)
    }
    if (!rp?.early) {
      // while the replay runs the tag rides its front and counts the rows returned so far
      const back = reads.filter(sp => now >= sp.to), building = now < ready
      if (building && back.length) {
        const t = `V · ${back[back.length - 1].rows}`, tw = textW(t, 13.5, 800) + 22, x = X(Math.min(now, ready)) + 5
        parts.push(<g key="vlive"><title>rows the replayed reads have returned so far</title>
          <rect x={x} y={cy1 - 13} width={tw} height={26} rx={13} fill="#fff" stroke={K.p} strokeWidth={2} strokeDasharray="3 2" />
          <text x={x + tw / 2} y={cy1 + 5} textAnchor="middle" fontSize={13.5} fontWeight={800} fill={K.pd}>{t}</text></g>)
      }
      at(ready, <g><title>{v.ok ? "V: the rows the DAG's reads return on the checkpoint" : 'V holds the rows of an old decision'}</title>
        <rect x={vx} y={cy1 - 13} width={vw} height={26} rx={13} fill="#fff" stroke={v.ok ? K.p : K.r} strokeWidth={2} />
        <text x={vx + vw / 2} y={cy1 + 5} textAnchor="middle" fontSize={13.5} fontWeight={800} fill={v.ok ? K.pd : K.rd}>{vText}</text></g>)
      // V stays available until its last use
      at(ready + 0.01, <line x1={vx + vw} y1={cy1} x2={Math.max(vx + vw, right(ready, vEnd))} y2={cy1} stroke="#c4b5fd" strokeWidth={1.6} />)
    }
  } else if (!idle && mode === 'off' && planned) {
    parts.push(<text key="none" x={(pL + pR) / 2} y={cy1 + 4.5} textAnchor="middle" fontSize={14} fontWeight={700} fill={K.grey}>no trace</text>)
  }

  // ---- band 2 · Student attempt: the attempt's calls under its caption
  // a rejected A1 is rolled back a moment after the verdict (the order the system acts in)
  const undoAt = (ck.check ?? Infinity) + UNDO_DELAY
  const rejected = !!rp?.rollback && now >= undoAt
  const committedAt = (attempt: 'A1' | 'A2') => attempt === 'A2' || !rp?.rollback ? ck.end : Infinity
  // captions stop before what crosses band 2 to their right: A2's caption, or a validation line that
  // starts on V (TraceRace; a baseline's line starts under its bar)
  const lineAt = (t: number | undefined) => (t === undefined ? W - 6 : X(t) - 8)
  const a1Line = mode !== 'replay' || !rp ? undefined : rp.early ? ck.end : ck.check
  const a2x = Math.min(rp?.rollback && ck.a2 ? X(ck.a2[0]) - 26 : W - 6, lineAt(a1Line))
  const spansOf = (lines: StepRun['a1Code'], span: [number, number]) => attemptSpans(lines, span, mode === 'replay')
  const flightOf = (lines: StepRun['a1Code'], span: [number, number]) => { const c = callAt(spansOf(lines, span), now); return c ? (c === 'computing' ? 'computing…' : `calling ${c}…`) : null }
  const cap2 = (from: number, to: number, name: string, stats: string[], tone: string, limit = W - 6, live: string | null = null) => caption(from, to, y2 - 9, name, stats, tone, tone === K.gd ? K.soft : tone, limit, live)
  const rowsOnly = (t: string) => t.split(' · ')[0]
  // computations between calls are left as gaps: only calls are drawn
  const attempt = (lines: StepRun['a1Code'], span: [number, number], id: 'A1' | 'A2', gone: boolean) =>
    spansOf(lines, span).filter(sp => sp.kind !== 'compute').forEach(sp => {
      const look = gone ? LOOK.gone : sp.kind === 'write' ? (mode === 'replay' && now < committedAt(id) ? LOOK.priv : LOOK.write) : LOOK[sp.kind]
      // clicking an attempt's calls shows that attempt in Run Details
      at(sp.from, <g className="pl-pick" onClick={() => { dispatch({ type: 'SET_STEP', step: st.id }); dispatch({ type: 'SET_ATTEMPT', attempt: id }) }}>{call(sp, y2, bh2, look)}</g>)
    })
  const sum = summary(st)
  if (mode === 'prompt') {
    // Prepare First: the student waits for V, then runs on it
    at(0, bar(0, ck.a1[0], y2, bh2, { fill: 'url(#pl-hatch)', stroke: K.line, ink: K.soft }, `waits for V · ${st.waited}s`, null, 'the student cannot start until V is ready'))
    cap2(ck.a1[0], ck.a1[1], 'A1 · on V', [sum, sum.replace(/ · \d+ writes?$/, '')], K.gd, W - 6, flightOf(st.a1Code, ck.a1))
  } else {
    cap2(ck.a1[0], ck.a1[1], mode === 'replay' ? 'A1 · speculative' : 'A1', [mode === 'replay' ? sum.replace(/(\d+) (writes?)$/, '$1 buffered $2') : sum, sum.replace(/ · \d+ writes?$/, ''), rowsOnly(sum)], rejected ? K.grey : K.gd, a2x, flightOf(st.a1Code, ck.a1))
  }
  attempt(st.a1Code, ck.a1, 'A1', rejected)
  if (rp?.rollback && rp.a2 && ck.a2) {
    cap2(ck.a2[0], ck.a2[1], 'A2 · redo on V', [summary(st, rp.a2.code), '0 re-reads'], K.gd, lineAt(ck.end), flightOf(rp.a2.code, ck.a2))
    attempt(rp.a2.code, ck.a2, 'A2', false)
  }
  // the rollback: the one arrow, back to the checkpoint above A1's caption
  if (rejected && ck.check !== undefined) {
    const xr = X(ck.check), yr = y2 - 29, lab = `rollback to ${st.ckptId}`
    at(undoAt, <g className="pl-draw"><title>{`the write set of A1 is discarded and the state is restored to ${st.ckptId}`}</title>
      <line x1={xr} y1={yr} x2={X(0) + 4} y2={yr} stroke={K.r} strokeWidth={1.5} strokeDasharray="5 4" markerEnd="url(#pl-back)" />
      <text x={xr - 6} y={yr - 6} textAnchor="end" fontSize={12.5} fontWeight={800} fill={K.rd}>{lab}</text></g>)
  }

  // ---- band 3 · Validation: one row per attempt, chips left of its validation line
  const rows: Row[] = []
  if (mode === 'replay' && rp) {
    const f = rp.filter, inv = rp.invariance, cov = rp.coverage
    const fText = `filter ${f.hit}/${f.of} · ${dec(f.model)}`
    if (rp.early) {
      rows.push({ name: 'A1', at: ck.end, ok: true, top: 'cut', chips: [{ text: `${fText} ✓`, short: `filter ${dec(f.model)} ✓`, tone: 'ok', at: ck.filter ?? ck.end, wait: ck.a1[1], waitText: 'filtering…' }, { text: 'early commit', tone: 'commit', at: ck.end }] })
    } else if (ck.check !== undefined) {
      const pass = !rp.rollback
      rows.push({ name: 'A1', at: ck.check, ok: cov.ok, top: 'v', chips: [
        { text: `${fText} → escalate`, short: `filter ${dec(f.model)} → escalate`, tone: 'warn', at: ck.filter ?? ck.check, wait: ck.a1[1], waitText: 'filtering…' },
        { text: cov.ok === null ? 'coverage —' : `coverage ${cov.text} ${cov.ok ? '✓' : '✗'}`, tone: cov.ok === false ? 'bad' : 'ok', at: ck.check, wait: ck.filter ?? ck.a1[1], waitText: 'checking on V…' },
        ...(pass && inv ? [{ text: `invariance ${inv.text} ${inv.ok ? '✓' : '✗'}`, short: `${inv.text} ${inv.ok ? '✓' : '✗'}`, tone: (inv.ok ? 'ok' : 'bad') as ChipTone, at: ck.check }] : []),
        ...(pass ? [{ text: 'commit', tone: 'commit' as ChipTone, at: ck.end }] : []),
        ...(pass && utilText(st) ? [{ text: 'U ↑', tone: 'ok' as ChipTone, at: ck.end }] : [])] })
      if (rp.rollback && rp.a2 && ck.a2) {
        const a = ck.recheck ?? ck.a2[1]
        rows.push({ name: 'A2', at: ck.end, ok: true, top: 'v', chips: [
          { text: `coverage ${rp.view.rows}/${rp.view.rows} ✓`, tone: 'ok', at: a, wait: ck.a2[1], waitText: 'checking on V…' },
          ...(inv ? [{ text: `invariance ${inv.text} ${inv.ok ? '✓' : '✗'}`, short: `${inv.text} ${inv.ok ? '✓' : '✗'}`, tone: (inv.ok ? 'ok' : 'bad') as ChipTone, at: a }] : []),
          { text: 'commit', tone: 'commit', at: ck.end },
          ...(utilText(st) ? [{ text: 'U ↑', tone: 'ok' as ChipTone, at: ck.end }] : [])] })
      }
    }
  } else {
    rows.push({ name: 'A1', at: ck.a1[1], ok: null, top: 'bar', chips: [{ text: 'no validation', tone: 'none', at: ck.end }, { text: 'commit', tone: 'grey', at: ck.end }] })
  }
  const rowY = (i: number) => rows.length > 1 ? top3 + h3 / 2 + (i - 0.5) * 38 : top3 + h3 / 2
  rows.forEach((row, i) => {
    const xl = X(row.at), yr = rowY(i)
    // the validation line: from V (or the cut replay, or the attempt's bar) down to its row
    const yTop = row.top === 'v' ? cy1 : row.top === 'cut' ? cy1 : y2 + bh2
    const col = row.ok === null ? K.grey : row.ok ? K.g : K.r
    at(row.at, <g><title>{`${row.name} is decided here`}</title>
      <line x1={xl} y1={yTop} x2={xl} y2={yr - 9} stroke={col} strokeWidth={1.6} />
      {row.top === 'v' && <circle cx={xl} cy={cy1} r={4} fill={K.p} stroke="#fff" strokeWidth={1.4} />}
      <rect x={xl - 8} y={yr - 8} width={16} height={16} rx={2} transform={`rotate(45 ${xl} ${yr})`} fill={col} stroke="#fff" strokeWidth={1.2} />
      <text x={xl} y={yr + 4} textAnchor="middle" fontSize={11} fontWeight={800} fill="#fff">{row.ok === null ? '–' : row.ok ? '✓' : '✗'}</text></g>)
    // chips, right-aligned to the line; shortened, then without the row name, when the room is short
    const room = xl - 14 - pL
    const widths = (short: boolean) => row.chips.map(c => textW(short && c.short ? c.short : c.text, 12.5) + 20)
    const total = (ws: number[]) => ws.reduce((a, b) => a + b, 0) + 6 * (ws.length - 1)
    const short = total(widths(false)) + 26 > room
    const ws = widths(short), showName = total(ws) + 26 <= room
    let x = xl - 14 - total(ws)
    // chips that appear together slide in one after another
    const order = new Map<number, number>()
    row.chips.forEach((c, k) => {
      const w = ws[k], cx = x, n = order.get(c.at) ?? 0
      order.set(c.at, n + 1)
      if (c.wait !== undefined && !idle && now >= c.wait && now < c.at) parts.push(<g key={`wait${row.name}${k}`} className="rl-chip-g is-wait">
        <rect x={cx} y={yr - 12} width={w} height={24} rx={7} />
        <text x={cx + w / 2} y={yr + 4.5} textAnchor="middle" fontSize={12.5} fontWeight={700}>{c.waitText ?? 'checking…'}</text></g>)
      at(c.at, <g className={`rl-chip-g is-${c.tone} pl-chip`} style={{ animationDelay: `${n * 90}ms` }}>
        <rect x={cx} y={yr - 12} width={w} height={24} rx={7} />
        <text x={cx + w / 2} y={yr + 4.5} textAnchor="middle" fontSize={12.5} fontWeight={700}>{short && c.short ? c.short : c.text}</text></g>)
      x += w + 6
    })
    if (showName && !compact) at(row.chips[0].at, <text x={xl - 14 - total(ws) - 10} y={yr + 4} textAnchor="end" fontSize={12} fontWeight={700} fill={K.grey}>{row.name}</text>)
  })

  // ---- checkpoints: the step's start and, once committed, its end
  const next = `C${st.index + 1}`
  const ckTag = (x: number, label: string, solid: boolean) => <g>
    <line x1={x} y1={LANE_AX} x2={x} y2={H} stroke={K.ink} strokeWidth={1} strokeDasharray="3 4" opacity={0.3} />
    <rect x={x - 19} y={5} width={38} height={21} rx={10.5} fill={solid ? K.ink : '#fff'} stroke={K.ink} strokeWidth={1.4} />
    <text x={x} y={20} textAnchor="middle" fontSize={12} fontWeight={800} fill={solid ? '#fff' : K.ink}>{label}</text></g>
  at(0, <g><title>{`checkpoint ${st.ckptId}: committed state before ${st.id}; a rollback returns here`}</title>{ckTag(X(0), st.ckptId, true)}</g>)
  at(ck.end, <g><title>{`checkpoint ${next}: ${st.id} committed`}</title>{ckTag(X(ck.end), next, false)}</g>)

  // ---- the axis: global seconds; no tick label next to a checkpoint tag
  const ticks: number[] = []
  const tick = [1, 2, 5, 10].find(d => X(d) - X(0) >= 52) ?? 10
  for (let g = Math.ceil((st.t0 + t0) / tick) * tick; g <= st.t0 + tEnd; g += tick) ticks.push(g - st.t0)
  const clear = (t: number) => Math.abs(X(t) - X(0)) >= 34 && Math.abs(X(t) - X(ck.end)) >= 34
  const head = planned && Number.isFinite(now) && now >= t0 && now <= tEnd ? X(now) : null
  const clearHead = (t: number) => head === null || Math.abs(X(t) - head) >= 44
  const label = MODES.find(m => m.id === mode)!.label

  // drag on the axis to move the clock (the step stays shown)
  const drag = useRef(false)
  const toTime = (e: RPointerEvent<SVGRectElement>) => {
    const r = (e.currentTarget.ownerSVGElement ?? e.currentTarget).getBoundingClientRect()
    return st.t0 + Math.max(t0, Math.min(tEnd, T(e.clientX - r.left)))
  }
  const down = (e: RPointerEvent<SVGRectElement>) => {
    if (idle) return
    drag.current = true
    e.currentTarget.setPointerCapture(e.pointerId)
    dispatch({ type: 'SET_STEP', step: st.id })
    seek(toTime(e))
  }
  const move = (e: RPointerEvent<SVGRectElement>) => { if (drag.current) seek(toTime(e)) }
  const up = () => { drag.current = false }

  // the band at work is lit (bands 1 and 2 at once in TraceRace)
  const lit = (spans: [number, number][]) => !(status === 'playing') ? null : spans.some(([a, b]) => now >= a && now < b)
  const live1 = hasV ? lit([[ck.retrieve ?? 0, ck.cancel ?? ready]]) : lit([])
  const live2 = lit([ck.a1, ...(ck.a2 ? [ck.a2] : [])] as [number, number][])
  const live3 = lit(rows.map(r => [Math.min(...r.chips.map(c => c.at)) - 0.05, r.at + 0.35] as [number, number]))

  return <div className="rl-lanes">
    <div className="rl-lane-head is-axis" />
    <LaneLabel n={1} tone="p" name="Fragment Composition" live={live1} />
    <LaneLabel n={2} tone="g" name="Student attempt" live={live2} />
    <LaneLabel n={3} tone="o" name="Validation" live={live3} />
    <div className="rl-lanes-plot" ref={box}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${st.id} · ${st.title} · ${label}`}>
        <defs>
          <marker id="pl-back" viewBox="0 0 10 10" refX={9} refY={5} markerWidth={7} markerHeight={7} orient="auto"><path d="M0,0 L10,5 L0,10 z" fill={K.r} /></marker>
 <pattern id="pl-priv" width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width={6} height={6} fill="#e3f6ec" /><rect width={2.2} height={6} fill="#9ad9bb" /></pattern>
          <pattern id="pl-hatch" width={7} height={7} patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width={7} height={7} fill="#f8fafc" /><rect width={3} height={7} fill="#dbe2ea" /></pattern>
        </defs>
        {/* a white plot like a trace viewer's; the bands are told apart by thin rules and their labels */}
        <rect x={0} y={top1} width={W} height={H - top1} fill="#fff" />
        <line x1={0} y1={top2 + 0.5} x2={W} y2={top2 + 0.5} stroke="#e6ebf2" />
        <line x1={0} y1={top3 + 0.5} x2={W} y2={top3 + 0.5} stroke="#e6ebf2" />
        <line x1={0} y1={LANE_AX - 0.5} x2={W} y2={LANE_AX - 0.5} stroke="#e4ecf7" />
        {planned && ticks.filter(t => clear(t) && clearHead(t)).map(t => <text key={t} x={X(t)} y={20} textAnchor="middle" fontSize={12.5} fill={K.soft} className="rl-tick">{Math.round(st.t0 + t)}s</text>)}
        <g key={`${mode}:${st.id}`} className="rl-xfade">{parts}</g>
        {head !== null && <g pointerEvents="none">
          <line x1={head} y1={LANE_AX} x2={head} y2={H} stroke={K.ink} strokeWidth={1.5} />
          <rect x={head - 28} y={5} width={56} height={21} rx={10.5} fill={K.ink} />
          <text x={head} y={20} textAnchor="middle" fontSize={12} fontWeight={800} fill="#fff">{(st.t0 + now).toFixed(1)}s</text>
        </g>}
        <rect className={`rl-scrub ${idle ? '' : 'is-on'}`} x={0} y={0} width={W} height={LANE_AX} fill="transparent"
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}><title>{idle ? '' : 'drag to move the clock'}</title></rect>
      </svg>
    </div>
  </div>
}

/** live: null when not playing (the number is plain), else whether the band is at work */
function LaneLabel({ n, tone, name, live }: { n: number; tone: 'p' | 'g' | 'o'; name: string; live: boolean | null }) {
  return <div className={`rl-lane-head is-${tone} ${live ? 'is-live' : live === false ? 'is-rest' : ''}`}>
    <span className="no">{n}</span>
    <span className="nm"><b>{name}</b></span>
  </div>
}
