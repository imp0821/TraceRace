import React, { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Panel } from '../../components/common/Panel'
import { Card } from './RelayLayout'
import { GRAPHS, MODEL_PASS, TEACHERS, type CaseData, type DagEdge } from './cases'
import { useRelay } from './RelayContext'
import { useWorkbench } from '../../app/WorkbenchContext'
import { UNDO_DELAY, liveCards, missedSources } from './narration'
import { attemptSpans, callAt } from './spans'
import { asmIdsOf, asmOf, attemptAt, dec, utilText, invOf, pathsOf, progress, type AttemptId, type CodeLine, type InvTable, type StepRun } from './scenario'

/* Reveal the chosen fragments, student attempts and validation results
   as the playback clock reaches each event in the selected step. */

const TONE: Record<NonNullable<CodeLine['tone']>, string> = { read: 'g', view: 'p', risk: 'r', note: 'c', write: 'w' }

/** lines appear one by one inside [from, to]; nothing before `from` */
function CodeBlock({ lines, window, now }: { lines: CodeLine[]; window: [number, number]; now: number }) {
  const shown = Math.ceil(progress(now, window) * lines.length)
  if (now < window[0]) return <div className="rl-code is-empty"><div className="ln c">{'# waiting to start'}</div></div>
  return <div className="rl-code">{lines.map((l, i) => i < shown && <div key={i} title={l.text} className={`ln ${l.tone ? TONE[l.tone] : ''}`}>{l.text || ' '}</div>)}</div>
}

/** card number; the same as the band of the step timeline */
const No = ({ n }: { n: number }) => <span className="rl-no">{n}</span>

/* ---------- 1 · path assembly: the teacher paths the step can replay ---------- */

const stateName = (caseId: keyof typeof GRAPHS, id: string) => GRAPHS[caseId].states.find(x => x.id === id)?.label.replace(/\n/g, ' ') ?? id
/** a read with its teacher's dot; a read that stands for several transitions names them */
const Read = ({ e }: { e: DagEdge }) => <span className="rd" title={`${TEACHERS[e.by].name}${e.graph ? ` · ${e.graph.join(' ∪ ')}` : ''}`}><i style={{ background: TEACHERS[e.by].color }} />{e.label}</span>

/** rows a path puts into V: the sizes of the sources its first hop lists (later hops add attributes,
    not rows); else, for the chosen path, V itself */
function rowsOfPath(st: StepRun, first: DagEdge[], chosen: boolean): number | null {
  const sup = new Set(first.flatMap(e => e.supplies ?? []))
  const n = st.groups.filter(g => sup.has(g.lib)).reduce((x, g) => x + g.n, 0)
  return n > 0 ? n : chosen ? st.v?.rows ?? null : null
}

function PathCard({ st, now }: { st: StepRun; now: number }) {
  const { state, dispatch, showPath } = useRelay()
  const { setPage } = useWorkbench()
  const r = GRAPHS[state.caseId].steps[st.id]
  const query = r ? `${stateName(state.caseId, r.from)} → ${r.to.map(id => stateName(state.caseId, id)).join(', ')}` : ''
  if (st.mode === 'off') return <Card tone="purple" className="rl-path is-off" title={<><No n={1} />Fragment Composition</>}><div className="rl-path-none">no teacher traces in this mode</div></Card>
  const paths = pathsOf(st.tr)
  // the ranking is a setting of the whole run: its switch is on every step of a task that offers two
  // (where both pick the same path, both ticks fall on one row; they part on the focus step)
  const a: '1' | '0.5' = asmOf(state) === 'relevance' ? '1' : '0.5'
  const pick = asmIdsOf(state.caseId).length > 1
  // both rankings side by side: relevance is the score of Relevance Only, rel + util the
  // score of Relevance + Utility; each marks its own pick with ✓, the ranking in use is highlighted. The rows
  // keep one order (by relevance) so that switching moves the highlight from one path to the other.
  const top1 = (k: '1' | '0.5') => paths.reduce((b, p) => p.byAlpha[k] > b.byAlpha[k] + 1e-9 ? p : b, paths[0])
  const pickR = top1('1'), pickU = top1('0.5'), used = a === '1' ? pickR : pickU
  const shown = (pick && pickR !== pickU ? [pickR, pickU] : [...paths].sort((x, y) => y.byAlpha[a] - x.byAlpha[a]).slice(0, 2))
    .sort((x, y) => y.rel - x.rel)
  const planned = now >= (st.clock.distill ?? 0)
  // the teacher's own decisions on the path are not replayed (each becomes a shuffle test), nor are
  // the literals that bound its reads to the teacher's task
  const decisions = st.tr.edges.filter(e => e.type === 'decision' && e.test)
  const relaxed = st.tr.lines.filter(l => l.relaxed && !l.suffix).map(l => l.relaxed!.replace(/^,\s*/, ''))
  const EQ = 'score = α · relevance + (1 − α) · utility; relevance only: α = 1, with utility: α = 0.5'
  return <Card tone="purple" className="rl-path" title={<><No n={1} />Fragment Composition</>}
    tag={<button type="button" className="rl-graph" title={`this step's path on the trace graph${query ? `: ${query}` : ''}`} onClick={() => { showPath(st.id); setPage('traces') }}>Graph ↗</button>}>
    {pick && <div className="rl-rankby" title={EQ}><span>Rank by</span>
      <div className="rl-seg is-purple" role="radiogroup" aria-label="Rank paths by">
        <button type="button" role="radio" aria-checked={a === '1'} className={a === '1' ? 'is-on' : ''} onClick={() => dispatch({ type: 'SET_ASM', asm: 'relevance' })}>Relevance Only</button>
        <button type="button" role="radio" aria-checked={a === '0.5'} className={a === '0.5' ? 'is-on' : ''} onClick={() => dispatch({ type: 'SET_ASM', asm: 'utility' })}>Relevance + Utility</button>
      </div>
    </div>}
    {planned && <>
      <table className={`rl-ptable is-plain ${pick ? `is-both use-${a === '1' ? 'r' : 'u'}` : ''}`}>
        <thead><tr><th className="p" title={paths.length > 2 ? `${shown.length} of ${paths.length} teacher paths` : undefined}>teacher path</th>
          <th className="n r" title={pick ? 'how close the teacher\'s trace is to this step: the score of Relevance Only (✓ its pick)' : 'how close the teacher\'s trace is to this step'}>relevance</th>
          <th className="n u" title="how much the reads have helped before (learned from earlier runs)">utility</th>
          {pick && <th className="n s" title="½ relevance + ½ utility: the score of Relevance + Utility (✓ its pick)">rel + util</th>}
          <th className="n v" title="rows the path's reads return on the checkpoint: the reference view V">V rows</th></tr></thead>
        <tbody>{shown.map(p => { const on = p === used, rows = rowsOfPath(st, p.hops[0] ?? [], on)
          const teachers = new Set(p.hops.flat().map(e => e.by)).size
          const tick = (k: '1' | '0.5', mine: boolean) => <>{mine && <span className={`pick ${(k === a) ? '' : 'is-other'}`} aria-label={`picked by ${k === '1' ? 'Relevance Only' : 'Relevance + Utility'}`}>✓</span>}{dec(p.byAlpha[k])}</>
          return <tr key={p.hops.flat().map(e => e.label + e.by).join('|')} className={on ? 'is-best' : ''} title={`reads from ${teachers} teacher${teachers > 1 ? 's' : ''}`}>
            <td className="p">{p.hops.map((hop, h) => <React.Fragment key={h}>{h > 0 && <span className="ar">→</span>}
              {hop.map((e, k) => <React.Fragment key={k}>{k > 0 && <span className="ar">∪</span>}<Read e={e} /></React.Fragment>)}</React.Fragment>)}</td>
            <td className="n r">{pick ? tick('1', p === pickR) : dec(p.rel)}</td><td className="n u">{dec(p.u)}</td>
            {pick && <td className="n s">{tick('0.5', p === pickU)}</td>}
            <td className="n v">{rows ?? '—'}</td>
          </tr> })}</tbody>
      </table>
      {/* the validation outcome fed back into the graph: shown once the step has committed */}
      {now >= st.clock.end && utilText(st) && <div className="rl-uupd" title="U ← (1 − η) U + η r: the reads that supplied rows the student missed gain utility">
        <span className="k">utility updated</span><span className="v">{utilText(st)}</span></div>}
      {(decisions.length > 0 || relaxed.length > 0) && <div className="rl-pfoot">
        {decisions.map(d => <span key={d.label} className="test" title={`kept as a test instead: ${d.test}`}>not replayed: <b>{d.label}</b><span className="pre"> → invariance test</span></span>)}
        {relaxed.length > 0 && <span className="test" title="the literal that tied the teacher's read to its own task is dropped">teacher filter dropped: <b>{relaxed.join(', ')}</b></span>}
      </div>}
    </>}
  </Card>
}

/* ---------- 2 · the student: what each attempt did ---------- */

/** a row of an attempt: a type badge, the calls, and what came back */
interface Act { kind: 'read' | 'miss' | 'reuse' | 'write'; run?: boolean; label: ReactNode; detail: ReactNode | null }
const BADGE: Record<Act['kind'], string> = { read: 'READ', miss: 'MISS', reuse: 'REUSE', write: 'WRITE' }
/** the API a call group makes, as code: pages(show_song_library) → show_song_library */
const apiOf = (label: string, tip: string) => tip.match(/pages\((\w+)\)/)?.[1] ?? label

/** what an attempt became, at local time t */
function fateOf(st: StepRun, which: AttemptId, t: number): { text: string; cls: string } | null {
  const ck = st.clock, rp = st.replay
  const win = which === 'A2' && ck.a2 ? ck.a2 : ck.a1
  if (t < win[0]) return st.mode === 'prompt' && which === 'A1' && t >= 0 ? { text: 'waiting for V', cls: 'muted' } : null
  if (t < win[1]) return { text: 'running…', cls: 'run' }
  if (!rp) return t >= ck.end ? { text: 'committed · no check', cls: 'plain' } : { text: 'committing…', cls: 'muted' }
  if (which === 'A2') return t >= (ck.recheck ?? ck.end) ? { text: 'committed', cls: 'ok' } : { text: 'checking…', cls: 'muted' }
  if (rp.early) return t >= (ck.filter ?? ck.end) ? { text: 'committed early', cls: 'ok' } : { text: 'checking…', cls: 'muted' }
  const check = ck.check ?? ck.end
  if (t < check) return { text: 'checking…', cls: 'muted' }
  if (!rp.rollback) return { text: 'committed', cls: 'ok' }
  return t < check + UNDO_DELAY ? { text: '✗ caught', cls: 'bad' } : { text: 'rolled back', cls: 'bad' }
}

/** what one attempt did, as its calls happen: what it read, what it missed (once V shows it), what it wrote */
function actsOf(st: StepRun, which: AttemptId, now: number, spotify: boolean): Act[] {
  const ck = st.clock, rp = st.replay, a2 = which === 'A2' && rp?.a2 ? rp.a2 : null
  const win: [number, number] = a2 && ck.a2 ? ck.a2 : ck.a1
  const lines = a2 ? a2.code : st.a1Code
  const spans = attemptSpans(lines, win, st.mode === 'replay')
  // the attempt's own summary line, cut to the rows it read (reads and re-reads are on the timeline)
  const note = (lines.find(l => l.tone === 'note')?.text.replace(/^#\s*/, '') ?? '').replace(/ · \d+ (private |buffered )?writes?$/, '').replace(/ · \d+ (re-)?reads?$/, '')
  const acts: Act[] = []
  const reads = spans.filter(x => x.kind === 'read' || x.kind === 'view'), writes = spans.filter(x => x.kind === 'write')
  if (reads.length && now >= reads[0].from) {
    const last = reads[reads.length - 1], flight = callAt(reads, now), reuse = reads[0].kind === 'view'
    const v = st.v?.rows ?? 0, own = Object.values(st.a1Reads).reduce((x, y) => x + y, 0)
    acts.push(reuse
      ? { kind: 'reuse', run: now < last.to, label: a2 ? <>A1's <b>{own}</b> rows + V's <b>{v}</b> rows</> : <>V's <b>{v}</b> rows</>, detail: now >= last.to ? null : '…' }
      : { kind: 'read', run: now < last.to, label: <code>{reads.map(x => apiOf(x.label, x.tip)).join(', ')}</code>, detail: now >= last.to ? note : flight ? `${flight}…` : '…' })
  }
  if (!a2 && rp?.rollback && now >= (ck.check ?? Infinity))
    acts.push({ kind: 'miss', label: <>{missedSources(st, spotify)}</>, detail: null })
  if (writes.length && now >= writes[0].from) {
    const n = (a2 ? a2.writes : st.writes) || 1, done = now >= writes[writes.length - 1].to
    const f = fateOf(st, which, now), fate = f && (f.text.startsWith('committed') ? 'committed' : f.text === 'rolled back' ? 'discarded' : null)
    const calls = [...new Set(writes.flatMap(x => x.tip.split('\n').slice(1).map(l => l.match(/\b(create_\w+|add_\w+|send_\w+|CREATE TABLE "?\w+"?|UPDATE "?\w+"?|INSERT INTO "?\w+"?|DELETE FROM "?\w+"?)/)?.[1]?.replace(/"/g, '')).filter(Boolean) as string[]))]
    // short names: add_song_to_playlist → add_song; UPDATE Employee, UPDATE Customer → UPDATE Employee, Customer
    const shortCalls = calls.map(x => x.replace(/^(add_\w+?)_to_\w+$/, '$1')).map((x, i, all) => { const v = x.split(' ')[0]; return i > 0 && all[i - 1].startsWith(v + ' ') ? x.slice(v.length + 1) : x })
    const text = shortCalls.join(', ') || writes.map(x => x.label).join(', ')
    acts.push({ kind: 'write', run: !done, label: <code title={calls.join(', ')}>{text}</code>,
      detail: !done ? 'writing…' : <span title={st.mode === 'replay' ? 'the writes stay buffered until validation passes' : undefined}>{n} write{n > 1 ? 's' : ''} · {fate
        ? <span className={fate === 'committed' ? 'ok' : 'bad'}>{fate}</span> : st.mode === 'replay' ? 'buffered' : '…'}</span> })
  }
  return acts
}

function StudentCard({ st, now, attempt, status }: { st: StepRun; now: number; attempt: AttemptId; status: string }) {
  const ck = st.clock, rp = st.replay, { sc } = useRelay()
  const [open, setOpen] = useState(false)
  // the attempts so far: A1, and A2 once the rollback has happened
  const which: AttemptId[] = rp?.a2 && now >= (ck.check ?? Infinity) + UNDO_DELAY ? ['A1', 'A2'] : ['A1']
  const sub = (a: AttemptId) => a === 'A2' ? 'redo on V' : st.mode === 'replay' ? 'speculative' : st.mode === 'prompt' ? 'on V' : 'alone'
  const shownCode = attempt === 'A2' && rp?.a2 ? rp.a2.code : st.a1Code
  const codeWin: [number, number] = attempt === 'A2' && ck.a2 ? ck.a2 : ck.a1
  return <Card tone="green" className="rl-student" title={<><No n={2} />Student attempt</>}
    extra={<button type="button" className="rl-more" aria-expanded={open} title={`the code ${attempt} ran`} onClick={() => setOpen(o => !o)}>code {open ? '▾' : '▸'}</button>}>
    {which.map(a => { const acts = actsOf(st, a, now, sc.sp), f = status === 'idle' ? null : fateOf(st, a, now)
      // on short screens only the attempt picked in the header is listed
      return <div key={a} className={`rl-att ${which.length > 1 && a !== attempt ? 'is-other' : ''}`}>
        <div className="rl-att-h"><b>{a}</b><span className="sub" title={a === 'A1' && st.mode === 'replay' ? `started at once (first-attempt pass rate ${dec(st.pass)})` : undefined}>{sub(a)}</span>
          {f && <span key={f.text} className={`fate ${f.cls}`}>{f.cls === 'ok' ? '✓ ' : f.text === 'rolled back' ? '↺ ' : ''}{f.text}</span>}</div>
        <ul className="rl-acts is-trace">{acts.length ? acts.map((x, i) => <li key={i} className={`is-${x.kind} ${x.run ? 'is-run' : ''} ${x.kind === 'write' && a === 'A1' && fateOf(st, a, now)?.text === 'rolled back' ? 'is-gone' : ''}`}>
          <span className="bdg">{BADGE[x.kind]}</span><span className="l">{x.label}</span>{x.detail != null && <span className="d">{x.detail}</span>}</li>)
          : <li className="is-none"><span className="l">{now < 0 || status === 'idle' ? '—' : st.mode === 'prompt' && now < ck.a1[0] ? 'waiting for V…' : '…'}</span></li>}</ul>
      </div> })}
    {open && <div className="rl-code-pop"><CodeBlock lines={shownCode} window={codeWin} now={now} /></div>}
  </Card>
}

/* ---------- 3 · validation: lightweight filtering, then rows read and the shuffle test on V ---------- */

interface RowView { cells: (string | number)[]; read: boolean; inView: boolean; rank?: number }

/** the rows the step needs: whether A1 read each one, and whether V holds it */
function rowsOf(st: StepRun, c: CaseData): { cols: string[]; rows: RowView[]; wide?: boolean } {
  const attrs = !!st.replay?.view.attrs
  const read = (lib: string) => (st.a1Reads[lib] ?? 0) > 0
  if (c.kind === 'spotify') {
    const edm = c.rows.filter(r => r[1] === 'EDM').map(r => r[0])
    return { cols: ['top-6 EDM song', 'plays', 'library'], rows: c.rows.map(r => {
      const i = edm.indexOf(r[0])
      return { cells: [r[0], read(r[3]) || attrs ? r[2] : '—', r[3]], read: read(r[3]), inView: !!st.inView[r[3]], rank: i >= 0 && i < 6 ? i + 1 : undefined }
    }) }
  }
  return { cols: ['row', 'table', 'reference'], wide: true,
    rows: c.rows.map(r => ({ cells: [r[2] !== '—' ? `${r[2]} · ${r[1]}` : `Customer ${r[1]}`, r[0], r[3]], read: read(r[0]), inView: !!st.inView[r[0]] })) }
}

/** the first six rows: on Spotify the six most played EDM songs, two of them missed by A1 */
const SHOWN_ROWS = 6

/** one table for both attempts: A1 ✓ read / ✗ missed (once V shows it) → A2 ✓ (once the redo is checked) */
function RowsTable({ st, c, now }: { st: StepRun; c: CaseData; now: number }) {
  const ck = st.clock, rp = st.replay
  const { cols, rows, wide } = rowsOf(st, c)
  const known = now >= (ck.check ?? Infinity)
  const redo = !!rp?.rollback && now >= (ck.check ?? Infinity) + UNDO_DELAY
  const redone = redo && now >= (ck.recheck ?? ck.a2?.[1] ?? Infinity)
  const readRows = rows.filter(r => r.read).length, budget = Math.round(progress(now, ck.a1) * readRows)
  const spotify = c.kind === 'spotify'
  // the table takes the room the card leaves and shares it among its rows (no gap under it, no overflow)
  const box = useRef<HTMLDivElement>(null)
  const [rowH, setRowH] = useState(26)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const fit = () => { const head = el.querySelector('thead')?.getBoundingClientRect().height ?? 24
      setRowH(Math.max(18, Math.min(40, Math.floor((el.clientHeight - head - 2) / SHOWN_ROWS)))) }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  let j = 0
  return <div className="rl-rows is-fill" ref={box}>
    <table className={`rl-rtable is-plain ${wide ? 'is-ref' : ''}`} style={{ ['--rowh' as string]: `${rowH}px` }}>
      <thead><tr>{cols.map((h, i) => <th key={h} className={i ? 'n' : ''}>{h}</th>)}<th className="m">{redo ? 'A1 → A2' : 'A1'}</th></tr></thead>
      <tbody>{rows.slice(0, SHOWN_ROWS).map((r, i) => {
        const readNow = r.read && j++ < budget
        const missed = known && r.inView && !r.read
        return <tr key={i} className={missed ? 'is-missed' : ''}>
          {r.cells.map((v, k) => <td key={k} className={`${k ? 'n' : 't'} ${(k === 2 && spotify) || (k === 1 && wide) ? 'lib' : ''}`} title={r.rank ? `${v} · #${r.rank} by plays` : String(v)}>{v}</td>)}
          <td className="m att">{missed ? (redone ? <><b className="bad">✗</b><span className="ar">→</span><b className="ok">✓</b></> : <b className="bad">✗ missed</b>)
            : readNow ? <b className="ok">✓</b> : known && !r.inView ? <span className="notv" title="V does not hold this row: no attempt can use it">not in V</span> : null}</td>
        </tr>
      })}</tbody>
    </table>
  </div>
}

/** V split by source (song / album / playlist library, or table): A1's share in green, what it missed in
    red once V shows it; after the redo all green */
function CoverageBar({ st, attempt, now }: { st: StepRun; attempt: AttemptId; now: number }) {
  const ck = st.clock, rp = st.replay
  const groups = st.groups.filter(g => st.inView[g.lib]), total = groups.reduce((a, g) => a + g.n, 0)
  if (!rp || !total || now < (ck.guard?.[1] ?? ck.replay?.[1] ?? Infinity)) return null
  const known = now >= (ck.check ?? Infinity), a2 = attempt === 'A2' && now >= (ck.recheck ?? ck.a2?.[1] ?? Infinity)
  const a1Done = now >= ck.a1[1]
  return <div className="rl-cov" title="the rows of V by where they come from, and how many the attempt read">
    {groups.map(g => {
      const got = a2 ? g.n : Math.min(g.n, st.a1Reads[g.lib] ?? 0), share = got / g.n
      const miss = !a2 && known && got < g.n
      // a small source keeps room for its name (the numbers say the sizes)
      return <div key={g.lib} className={`seg ${miss ? 'is-miss' : ''} ${got === g.n && (a1Done || a2) ? 'is-full' : ''}`} style={{ flex: Math.max(g.n, total * 0.3) }}>
        <i style={{ width: `${(a1Done || a2 ? share : 0) * 100}%` }} />
        <span>{g.lib} <b>{g.n}</b>{miss ? ' ✗' : got === g.n && (a1Done || a2) ? ' ✓' : ''}</span>
      </div>
    })}
  </div>
}

const mark = (text: string, ok: boolean | null) => <b className={ok === false ? 'bad' : ok ? 'ok' : 'muted'}>{text}{ok === false ? ' ✗' : ok ? ' ✓' : ''}</b>
const pending = <span className="rl-pending">…</span>

/* ---------- invariance: the rows with the perturbed attribute, original ⇄ perturbed ---------- */

function InvMark({ v, kind }: { v: string | boolean; kind: 'ans' | 'old' | 'view' }) {
  if (typeof v === 'string') return v ? <span className={`rl-irk is-${kind}`}>{v}</span> : null
  return v ? <i className={`dot ${kind === 'ans' ? 'is-read' : kind === 'view' ? 'is-view' : 'is-old'}`} /> : null
}

function InvRows({ t, ready, pert }: { t: InvTable; ready: boolean; pert: boolean }) {
  const w = ready && pert ? 1 : 0
  const kinds: ('ans' | 'old' | 'view')[] = t.target === 'view' ? ['view'] : ['ans', 'old']
  const span = 2 + t.cols.length + t.marks.length
  return <div className="rl-rows">
    <table className="rl-rtable rl-itable">
      <thead><tr><th>{t.keyHead}</th><th className="a">{t.attrHead}</th>{t.cols.map(h => <th key={h} className="n">{h}</th>)}
        {t.marks.map(h => <th key={h} className="m">{h}</th>)}</tr></thead>
      <tbody>{t.rows.map((r, i) => {
        const moved = ready && r.after !== r.before
        return <tr key={i} className={moved ? 'is-pert' : ''}>
          <td className="t" title={r.key}>{r.key}</td>
          <td className="a">{moved
            ? <><span className={w ? 'was' : 'cur'}>{r.before}</span><span className="ar">→</span><span className={w ? 'cur' : 'nxt'}>{r.after}</span></>
            : r.before}</td>
          {r.cells.map((v, k) => <td key={k} className="n">{v}</td>)}
          {r.marks.map((m, k) => <td key={k} className="m">{ready ? <InvMark v={m[w]} kind={kinds[k]} /> : null}</td>)}
        </tr>
      })}</tbody>
      <tbody className="rl-isum">{t.sums.map(x => <tr key={x.label}><td colSpan={span}>
        <div className="rl-isum-row">
          <span className="l">{x.label}</span>
          {!ready ? <span className="v">{pending}</span>
            : x.note ? <span className="v muted">{x.note}</span>
            : <>
              <span className={`o ${w ? '' : 'is-cur'}`}>{x.orig}</span>
              <span className={`op ${x.delta ? 'bad' : 'ok'}`}>{x.delta ? '≠' : '='}</span>
              <span className={`o ${w ? 'is-cur' : ''}`}>{x.pert}</span>
              <span className={`d ${x.delta ? 'bad' : 'ok'}`}>Δ {x.delta}</span>
            </>}
        </div>
      </td></tr>)}</tbody>
    </table>
  </div>
}

/** original ⇄ perturbed switch of an invariance table */
function Flip({ ready, pert, set }: { ready: boolean; pert: boolean; set: (p: boolean) => void }) {
  return <button type="button" className="rl-flip" disabled={!ready} aria-pressed={pert} title="show the original or the perturbed rows" onClick={() => set(!pert)}>
    <span className={ready && !pert ? 'is-cur' : ''}>original</span>⇄<span className={ready && pert ? 'is-cur' : ''}>perturbed</span></button>
}

/** lightweight filtering: the DAG's calls the student made, and the decision model's confidence */
function QuickCheck({ st, now, past }: { st: StepRun; now: number; past?: boolean }) {
  const rp = st.replay!, f = rp.filter, ck = st.clock
  const ready = now >= (ck.filter ?? ck.a1[1])
  const callsOk = f.hit >= f.of, modelOk = f.model >= MODEL_PASS
  return <div className={`rl-filter ${ready ? (rp.early ? 'is-pass' : 'is-up') : ''} ${past ? 'is-past' : ''}`}
    title={`compares the student's calls with the execution DAG, then a lightweight decision model scores the step (it passes at ${dec(MODEL_PASS)})`}>
    <span className="rl-filter-name">Lightweight filtering{past && ' · A1'}</span>
    {now < ck.a1[1] ? <span className="muted">after the attempt</span> : ready ? <>
      <span className="m" title="the calls the teacher path expects, made by the student">calls {mark(`${f.hit}/${f.of}`, callsOk)}</span>
      <span className="m">confidence <b className={modelOk ? 'ok' : 'warn'}>{dec(f.model)}</b></span>
      <span className="v">{rp.early ? <>→ commit early<span className="rest"> · replay stopped</span></> : '→ escalate'}</span>
    </> : <span className="rl-pending">checking…</span>}
  </div>
}

type CheckTab = 'cov' | 'inv'
type Sum = { tone: 'ok' | 'bad' | 'undo' | 'plain'; text: ReactNode }

/** how the step ended, in one line (and on the way there) */
function summaryOf(st: StepRun, c: CaseData, now: number): Sum | null {
  const ck = st.clock, rp = st.replay, next = `C${st.index + 1}`
  if (!rp) return now >= ck.end ? { tone: 'plain', text: <>Committed as {next} without any check</> } : null
  if (rp.early) return now >= (ck.filter ?? ck.end) ? { tone: 'ok', text: <>✓ Committed early as {next} · the replay was stopped</> } : null
  if (!rp.rollback) {
    // V may lack rows the step needs (Relevance Only): every row of V read, and still not all the rows
    const out = rowsOf(st, c).rows.slice(0, SHOWN_ROWS).filter(r => !r.inView).length
    const lack = out > 0 ? <span className="lack"> · {out} {c.kind === 'spotify' ? `top-6 song${out === 1 ? '' : 's'}` : `row${out === 1 ? '' : 's'}`} not in V</span> : null
    return now >= ck.end ? { tone: 'ok', text: <>✓ All {rp.view.rows} rows of V read · committed as {next}{lack}</> } : null
  }
  const undo = (ck.check ?? Infinity) + UNDO_DELAY
  if (now < (ck.check ?? Infinity)) return null
  if (now < undo) return { tone: 'bad', text: <>✗ A1 caught before it was committed</> }
  if (now < ck.end) return { tone: 'undo', text: <>↺ A1 rolled back to {st.ckptId} · redo on V…</> }
  const { rows } = rowsOf(st, c), shown = rows.slice(0, SHOWN_ROWS)
  const miss = shown.filter(r => r.inView && !r.read).length, out = shown.filter(r => !r.inView).length
  const what = c.kind === 'spotify' ? `the ${miss} top-6 song${miss === 1 ? '' : 's'} A1 missed` : `Robert's ${miss} customer${miss === 1 ? '' : 's'} A1 missed`
  // a row V lacks cannot be used by any attempt (e.g. ranking by relevance only)
  const lack = out > 0 ? <span className="lack"> · {out} {c.kind === 'spotify' ? `top-6 song${out === 1 ? '' : 's'}` : `row${out === 1 ? '' : 's'}`} not in V</span> : null
  return { tone: 'ok', text: <>✓ Committed as {next}<span className="wide"> after one redo</span>: all {rp.view.rows} rows read, incl. {what}{lack}</> }
}

function ValidationCard({ st, c, attempt, now, idle }: { st: StepRun; c: CaseData; attempt: AttemptId; now: number; idle: boolean }) {
  const [picked, setPicked] = useState<CheckTab | null>(null)
  const [pert, setPert] = useState(true)
  const [guardOpen, setGuardOpen] = useState(false)
  const rp = st.replay, ck = st.clock
  const title = <><No n={3} />Validation <small>on V</small></>
  if (!rp) {
    // the baselines check nothing; on the focus step, what was committed (judged only by the Task checker, after the task)
    const sp = c.kind === 'spotify' && st.focus && st.top6 ? st.top6 : null
    return <Card tone="orange" className="is-idle rl-verify" title={<><No n={3} />Validation</>} tag={idle ? null : <span key="n" className="muted">none</span>}>
      <div className="rl-novalid">No check: the attempt is committed as it is.</div>
      {sp && c.kind === 'spotify' && now >= ck.end && <div className="rl-committed">
        <div className="h">committed playlist <small>· ✓/✗ from the Task checker, after the task</small></div>
        <ol>{sp.a1.map(i => <li key={i} className={sp.truth.includes(i) ? '' : 'is-bad'}><span>{c.rows[i][0]}</span><i>{sp.truth.includes(i) ? '✓' : '✗'}</i></li>)}</ol>
      </div>}
    </Card>
  }
  const filtered = now >= (ck.filter ?? Infinity)
  if (rp.early) {
    const tag = idle ? null : now < ck.a1[1] ? <span key="w" className="muted">waiting</span> : !filtered ? <span key="f" className="muted">checking…</span> : <span key="e" className="ok">✓ commit early</span>
    return <Card tone="orange" className="rl-verify" title={title} tag={tag}>
      {now >= ck.a1[0] && <QuickCheck st={st} now={now} />}
      {filtered && <div className="rl-novalid">A routine step: lightweight filtering is confident, so nothing waits for V. The step commits at once and the replay is stopped.</div>}
    </Card>
  }
  const a2 = attempt === 'A2', inv = rp.invariance, guard = rp.guard
  const decided = a2 ? now >= (ck.recheck ?? ck.a2?.[1] ?? 0) : now >= (ck.check ?? 0)
  const tag = idle ? null : now < ck.a1[1] ? <span key="w" className="muted">waiting</span> : !filtered ? <span key="f" className="muted">filtering…</span> : !decided ? <span key="e" className="muted">checking on V…</span>
    : a2 || !rp.rollback ? <span key={`c${attempt}`} className="ok">✓ {attempt} passed</span>
    : <span key="x" className="bad">✗ {attempt} caught</span>
  const covReady = decided
  const cov = a2 ? { text: `${rp.view.rows} / ${rp.view.rows}`, ok: true as boolean | null } : { text: rp.coverage.ok === null ? '—' : `${rp.coverage.read} / ${rp.coverage.of}`, ok: rp.coverage.ok }
  const invReady = decided
  const guardDone = !!guard && now >= (ck.guard?.[1] ?? Infinity)
  const table = inv ? invOf(st, c, attempt) : null
  const gTable = guardDone && guardOpen ? invOf(st, c, 'A1', 'view') : null
  const tab: CheckTab = !inv ? 'cov' : picked ?? 'cov'
  const attr = inv?.test.match(/permute\((\w+)\)/)?.[1]
  const noTest = `no invariance test · ${rp.suffix.note ?? `${rp.suffix.attr ?? 'its attribute'} is in the task`}`
  return <Card tone="orange" className="rl-verify" title={title} tag={tag}>
    {now >= ck.a1[0] && <QuickCheck st={st} now={now} past={a2} />}
    {guardDone && guard && <button type="button" className="rl-guard" aria-expanded={guardOpen} title="the replayed decision changed these rows of V; they are dropped"
      onClick={() => setGuardOpen(o => !o)}>
      <span className="rl-guard-name">Replayed decision</span>
      <span className="m">changed <b>{guard.rows} rows</b> of V → dropped · V keeps {rp.view.rows}</span>
      <span className="tw">{guardOpen ? '▾' : '▸'}</span>
    </button>}
    {filtered && <>
      <div className="rl-metrics" role="tablist" aria-label="Checks on V">
        <button type="button" role="tab" aria-selected={tab === 'cov' && !gTable} className={`rl-metric ${tab === 'cov' && !gTable ? 'is-on' : ''}`}
          title={`every row of V must be read by ${attempt}`} onClick={() => { setPicked('cov'); setGuardOpen(false) }}><small>coverage test</small>{covReady ? mark(cov.text, cov.ok) : pending}</button>
        <button type="button" role="tab" aria-selected={tab === 'inv' && !gTable} className={`rl-metric ${tab === 'inv' && !gTable ? 'is-on' : ''}`} aria-disabled={!inv}
          title={inv ? `perturb ${attr ?? 'an attribute'} (the task never names it): the result must not change` : noTest} onClick={() => { if (inv) { setPicked('inv'); setGuardOpen(false) } }}>
          <small>invariance test</small>{!inv ? mark('—', null) : !invReady ? pending : !a2 && rp.rollback ? <b className="muted" title="not run: A1 already failed the coverage test">not run</b> : mark(inv.ok ? 'unchanged' : 'changed', inv.ok)}</button>
      </div>
      {gTable ? <>
        <div className="rl-test"><span className="rl-test-txt">replayed decision in V</span><Flip ready pert={pert} set={setPert} /></div>
        <InvRows t={gTable} ready pert={pert} />
      </> : tab === 'inv' && table ? <>
        <div className="rl-test"><span className="rl-test-txt">perturb <code>{attr}</code>{invReady ? (inv!.ok ? ' → result unchanged' : ' → result changes') : ''}</span><Flip ready={invReady} pert={pert} set={setPert} /></div>
        <InvRows t={table} ready={invReady} pert={pert} />
      </> : st.focus ? <><CoverageBar st={st} attempt={attempt} now={now} /><RowsTable st={st} c={c} now={now} /></> : null}
    </>}
  </Card>
}

/** how the step ended, in one line under the cards (its place is kept before it is known) */
function StepOutcome({ st, c, now, idle }: { st: StepRun; c: CaseData; now: number; idle: boolean }) {
  const sum = idle ? null : summaryOf(st, c, now)
  return <div className={`rl-vsum ${sum ? `is-${sum.tone}` : 'is-empty'}`} aria-live="polite">
    <span className="k">{st.id} outcome</span>{sum ? <span key={String(sum.tone)} className="t">{sum.text}</span> : <span className="t muted">{idle ? '—' : 'not decided yet'}</span>}
  </div>
}

export function RelayRunDetails() {
  const { sc, state, dispatch, shown: st, lnow: now, now: gnow, follow, status } = useRelay()
  const ck = st.clock, rp = st.replay, attempt = attemptAt(st, now, follow, state.attempt)
  const pills = st.attempts.filter(a => a === 'A1' || now >= (ck.a2?.[0] ?? 0))
  // the chips say what became of each attempt
  const fate = (a: AttemptId) => a === 'A1' && rp?.rollback && now >= (ck.check ?? Infinity) + UNDO_DELAY ? { t: 'rolled back', c: 'bad' }
    : now >= ck.end && (a === 'A2' || !rp?.rollback) ? { t: 'committed', c: 'ok' } : null
  // the cards at work light up with the step timeline (not before a run or after it)
  const lit = status === 'playing' || status === 'paused' || (status === 'done' && Number.isFinite(gnow)) ? [...liveCards(st, now)].map(n => ` rl-lit-${n}`).join('') : ''
  return <Panel icon="document" title="Run Details" expandable={false} className="rl-details" bodyClassName={`rl-details-body rl-fixed${lit}`}
    actions={<><span className="rl-stepid">{st.id}</span><div className="rl-seg rl-attseg" role="group" aria-label="Attempt">{pills.map(a => { const f = fate(a)
      return <button key={a} type="button" className={attempt === a ? 'is-on' : ''} aria-pressed={attempt === a} title={`show ${a}${f ? ` · ${f.t}` : ''}`}
        onClick={() => dispatch({ type: 'SET_ATTEMPT', attempt: a })}>{a}{f && <i className={f.c}>{f.c === 'ok' ? '✓' : '✗'}</i>}</button> })}</div></>}>
    {/* keyed by step: a new step's cards fade in while ▶ Run plays */}
    <PathCard key={`p${st.mode}:${st.id}`} st={st} now={now} />
    <StudentCard key={`s${st.mode}:${st.id}`} st={st} now={now} attempt={attempt} status={status} />
    <ValidationCard key={`${st.mode}:${st.id}:${st.asm}:${st.k}`} st={st} c={sc.c} attempt={attempt} now={now} idle={status === 'idle'} />
    <StepOutcome st={st} c={sc.c} now={now} idle={status === 'idle'} />
  </Panel>
}
