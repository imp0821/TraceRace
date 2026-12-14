import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Panel } from '../../components/common/Panel'
import { useWorkbench } from '../../app/WorkbenchContext'
import { CASE_IDS, GRAPHS, TEACHERS, isGroup, type ActionLine, type CaseId, type EnvGraph, type GraphTrace, type TeacherId, type Transition } from './cases'
import { useRelay } from './RelayContext'
import { dec } from './scenario'
import { buildGraph, bundlesOf, landings, pathOf, statsOf, traceById, transId, transOf, updatedU, type Bundle, type BuiltGraph, type GEdge, type PathView, type PillBundle } from './traceGraph'

/* Convert imported teacher runs into typed transitions and group reads between
   the same states. Each trace retains its own utility score within a group. */

/** one import, in ms: panel 1 at once, panel 2 line by line, the graph lands at `land`; after
    the first SLOW_N runs of a batch the rest stream in quickly (panel 2 keeps the last slow one) */
const SLOW = { land: 700, step: 1200, glow: 1100 }, FAST = { land: 140, step: 300, glow: 700 }, SLOW_N = 3
/** bundles drawn between two states before the rest fold into +k; pills per state likewise */
const MAX_ARCS = 3, MAX_PILLS = 3

const tc = (by: TeacherId) => ({ ['--tc' as string]: TEACHERS[by].color }) as CSSProperties
const nameOf = (env: EnvGraph, id: string) => env.states.find(s => s.id === id)?.label.replace(/\n/g, ' ') ?? id
const plural = (n: number, w: string) => `${w}${n === 1 ? '' : 's'}`
const reduceMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
const fmt = (n: number) => n.toLocaleString('en-US')
const shortId = (task: string) => task.replace(/^(AppWorld|MCPMark) /, '')

/* ---------- 1 · trace store ---------- */

/** one run as a bar: consecutive actions of the same fate are one segment (kept read / decision / write · failed · none) */
function Composition({ strip }: { strip: string }) {
  const segs: [string, number][] = []
  for (const f of strip) {
    if (segs.length && segs[segs.length - 1][0] === f) segs[segs.length - 1][1]++
    else segs.push([f, 1])
  }
  return <span className="strip" aria-hidden>{segs.map(([f, n], i) => <i key={i} className={`f-${f === '-' ? 'n' : f}`} style={{ flexGrow: n, ['--k' as string]: i } as CSSProperties} />)}</span>
}

/** height of a row of the list with its gap (rows a page = the column's height / this) */
const ROW_H = 82

function TraceStore({ env, shown, picked, importing, busy, queued, onPick, onImport, onImportAll, onRebuild, setHover }: {
  env: EnvGraph; shown: string[]; picked: string | null; importing: string | null; busy: boolean; queued: string[]
  onPick: (id: string) => void; onImport: (id: string) => void; onImportAll: () => void; onRebuild: () => void; setHover: (id: string | null) => void
}) {
  const { state, dispatch } = useRelay()
  const runs = env.traces.filter(t => !t.excluded), out = env.traces.filter(t => t.excluded)
  const n = runs.length, k = shown.length, rest = runs.filter(t => !shown.includes(t.id) && !queued.includes(t.id)).length
  const box = useRef<HTMLDivElement>(null)
  const [per, setPer] = useState(8)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    // cards are all one height: measure one (else ROW_H) and fit as many as the list can show
    const measure = () => { if (el.clientHeight <= 0) return
      const card = el.querySelector('.tg-trace')?.getBoundingClientRect().height, row = card ? card + 6 : ROW_H
      setPer(Math.max(3, Math.floor((el.clientHeight + 6) / row))) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const pages = Math.max(1, Math.ceil(n / per))
  const [page, setPage] = useState(0)
  // the page follows the run being imported, else the selected run
  const follow = importing ?? picked
  useEffect(() => {
    const i = runs.findIndex(t => t.id === follow)
    if (i >= 0) setPage(Math.floor(i / per))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, per, env])
  const p = Math.min(page, pages - 1)
  const row = (t: GraphTrace) => {
    const inLib = shown.includes(t.id), on = inLib && t.id === picked, dead = !!t.excluded
    return <button key={t.id} type="button" disabled={dead}
      className={`tg-trace ${on ? 'is-on' : ''} ${inLib || dead ? '' : 'is-out'} ${dead ? 'is-excluded' : ''} ${t.id === importing ? 'is-landing' : ''}`}
      style={tc(t.by)} aria-pressed={on} onClick={() => { if (!dead) (inLib ? onPick : onImport)(t.id) }}
      onMouseEnter={inLib ? () => setHover(`${t.id}:`) : undefined} onMouseLeave={() => setHover(null)}>
      <span className="who"><i />{TEACHERS[t.by].name}</span>
      <span className="ttl" title={t.title}>{t.title}</span>
      {dead ? <span className="meta"><span className="why" title={t.excluded}>{t.excluded}</span><span className="id" title={t.task}>{shortId(t.task)}</span></span>
        : <span className="meta"><Composition strip={t.strip} /><span className="sc">{t.steps} steps · {t.calls} calls</span><span className="id" title={t.task}>{shortId(t.task)}</span></span>}
      {!inLib && !dead && <span className={`imp ${queued.includes(t.id) ? 'is-queued' : ''}`}>import</span>}
    </button>
  }
  return <Panel icon="database" title="Trace Store" expandable={false} className="tg-n1" bodyClassName="console-body tg-store"
    actions={<span className="tg-phase">Import</span>}>
    <div className="rl-field">
      <span className="rl-label">Data source</span>
      <div className="tg-envs" role="radiogroup" aria-label="Data source">
        {CASE_IDS.map(id => <button key={id} type="button" role="radio" aria-checked={id === state.caseId} className={id === state.caseId ? 'is-on' : ''}
          onClick={() => dispatch({ type: 'SELECT_CELL', caseId: id, mode: state.mode })}>{GRAPHS[id].label}</button>)}
      </div>
    </div>
    <div className="rl-field tg-runs">
      <div className="tg-list-head">
        <span className="rl-label" title={`${k} of ${n} traces imported`}>Traces · {k}/{n}</span>
        <span className="tg-list-btns">
          <button type="button" className="rl-btn tg-mini" disabled={k === 0 && !busy} onClick={onRebuild}>↺ Rebuild</button>
          <button type="button" className="rl-btn tg-mini is-solid" disabled={rest === 0} onClick={onImportAll}>Import all</button>
        </span>
      </div>
      <div className="tg-traces" ref={box}>
        {runs.slice(p * per, p * per + per).map(row)}
        {p === pages - 1 && out.map(row)}
      </div>
      {pages > 1 && <nav className="tg-pager" aria-label="Pages">
        <button type="button" disabled={p === 0} onClick={() => setPage(p - 1)} aria-label="Previous page">‹</button>
        {Array.from({ length: pages }, (_, i) => <button key={i} type="button" className={i === p ? 'is-on' : ''} aria-current={i === p} onClick={() => setPage(i)}>{i + 1}</button>)}
        <button type="button" disabled={p === pages - 1} onClick={() => setPage(p + 1)} aria-label="Next page">›</button>
      </nav>}
    </div>
  </Panel>
}

/* ---------- 2 · typed transitions of the selected trace ---------- */

/** the code with its relaxed parts (literals and column list of the source task) struck */
const soft = (t: string) => t.replace(/([(,.=])/g, '$1\u200b')
function code(l: ActionLine): ReactNode {
  if (!l.struck?.length) return soft(l.code)
  const parts: ReactNode[] = []
  let rest = l.code
  l.struck.forEach((x, k) => {
    const at = rest.indexOf(x)
    if (at < 0) return
    parts.push(soft(rest.slice(0, at)), <s key={k} title="of the source task: relaxed">{soft(x)}</s>)
    rest = rest.slice(at + x.length)
  })
  parts.push(soft(rest))
  return parts
}

function detailOf(env: EnvGraph, t: Transition): string {
  if (t.kind === 'read') return `${nameOf(env, t.from!)} → ${nameOf(env, t.to!)}`
  if (t.kind === 'decision') return t.relaxed ? 'relaxed' : t.test ? `test: ${t.test}` : ''
  return t.kind === 'write' ? 'never replayed' : 'not reused'
}

function Transitions({ env, caseId, tr, importing, hover, setHover }: {
  env: EnvGraph; caseId: CaseId; tr?: GraphTrace; importing: boolean; hover: string | null; setHover: (id: string | null) => void
}) {
  const [raw, setRaw] = useState(false)
  // Load the complete raw trace when the viewer opens.
  const [rawText, setRawText] = useState<string | null>(null)
  useEffect(() => { setRaw(false); setRawText(null) }, [tr?.id, caseId])
  useEffect(() => {
    if (!raw || !tr || rawText !== null) return
    let live = true
    fetch(`${import.meta.env.BASE_URL}raw/${caseId}__${tr.id}.json`)
      .then(r => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(t => { if (live) setRawText(t) })
      .catch(() => { if (live) setRawText('raw trace not available') })
    return () => { live = false }
  }, [raw, tr, caseId, rawText])
  let i = 0
  const n = tr ? transOf(tr).length : 0
  return <Panel icon="layers" title="Typed Transitions" expandable={false} className="tg-n2" bodyClassName="tg-dec-body"
    actions={<>{tr && <button type="button" className={`tg-raw ${raw ? 'is-on' : ''}`} aria-expanded={raw} onClick={() => setRaw(v => !v)}>raw json {raw ? '▾' : '▸'}</button>}
      <span className="tg-phase">Decompose</span></>}>
    {!tr ? <div className="tg-none">select a trace</div>
      : <div key={tr.id} className={`tg-dec ${importing ? 'is-import' : ''}`} style={tc(tr.by)}>
        <div className="tg-dec-head">
          <span className="who"><i />{TEACHERS[tr.by].name}<span className="id">{tr.task}</span></span>
          <span className="ttl">{tr.title}</span>
          <span className="sum">{tr.steps} steps · {tr.calls} calls → <b>{n}</b> {plural(n, 'transition')}</span>
        </div>
        {tr.items.map((x, gi) => !isGroup(x)
          ? <div key={gi} className="tg-fold" style={{ ['--i' as string]: i++ } as CSSProperties}><span className="what">{x.fold}</span><span className="why">{x.note}</span></div>
          : <div key={gi} className="tg-grp">
            {x.lines.map((l, li) => <div key={li} className={`tg-act is-${l.kind}`} style={{ ['--i' as string]: i++ } as CSSProperties}>
              <span className="k">{l.kind}</span><code>{code(l)}{l.times && <span className="x"> × {l.times}</span>}</code>
            </div>)}
            {x.out.map(t => {
              const id = transId(tr.id, t), detail = detailOf(env, t)
              return <div key={id} className={`tg-tc is-${t.kind} ${hover === id ? 'is-hot' : ''}`} style={{ ['--i' as string]: i++ } as CSSProperties}
                onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)}>
                <span className="arr" aria-hidden>↳</span>
                <div className="card"><span className="name"><span className="k">{t.kind}</span><b>{t.label}{t.times ? ` × ${t.times}` : ''}</b></span>{detail && <span className="to">{detail}</span>}</div>
              </div>
            })}
          </div>)}
      </div>}
    {tr && raw && <div className="tg-rawpop" role="dialog" aria-label="raw trace">
      <button type="button" aria-label="Close" onClick={() => setRaw(false)}>✕</button>
      <pre>{rawText ?? 'loading…'}</pre>
    </div>}
  </Panel>
}

/* ---------- 3 · the state transition graph ---------- */

let measureCtx: CanvasRenderingContext2D | null = null
/** width of a label in the page font (pills are sized to their text) */
function textW(text: string, size: number): number {
  if (!measureCtx && typeof document !== 'undefined') measureCtx = document.createElement('canvas').getContext('2d')
  if (!measureCtx) return text.length * size * 0.6
  measureCtx.font = `700 ${size}px ${getComputedStyle(document.body).fontFamily}`
  return measureCtx.measureText(text).width
}

/** a pill's text: its name and runs (amber is a decision, grey a write, as in the legend) */
const pillText = (b: { kind: string; label: string; strands?: { times?: number }[] }, n: number) =>
  `${b.label}${n > 1 ? ` · ${n}` : b.strands?.length === 1 && b.strands[0].times ? ` × ${b.strands[0].times}` : ''}`

/** Estimate a monospace glyph width as 0.61 times the font size. */
const F_NODE = 13.5, F_LAB = 13, MONO = 0.61
/** a narrow canvas (laptop) sets them half a size to a size smaller (relay.css, max-width 1600px) */
const fNode = (compact: boolean) => (compact ? 12.5 : F_NODE), fLab = (compact: boolean) => (compact ? 12 : F_LAB)

/** grid cells to pixels: columns spread over the width left of the pill lane, rows over the height */
function layoutOf(env: EnvGraph, w: number, h: number, lane: number, gap1: number, gap2: number, compact: boolean, below = 0) {
  const ncol = Math.max(...env.states.map(s => s.col)) + 1, nrow = Math.max(...env.states.map(s => s.row)) + 1
  // `below`: room kept under the bottom row for the pills stacked under its states
  const NH = 48, MX = compact ? 10 : 16, TOP = 52, BOT = 40 + below
  const hw = (id: string) => Math.max(36, (Math.max(...(env.states.find(s => s.id === id)?.label.split('\n') ?? ['']).map(t => t.length)) * fNode(compact) * MONO + (compact ? 20 : 26)) / 2)
  const colHw = (c: number) => Math.max(...env.states.filter(s => s.col === c).map(s => hw(s.id)))
  // the graph spreads over the whole width (up to a limit on very wide screens)
  const left = MX + colHw(0), right = Math.min(w - MX - lane - colHw(ncol - 1), left + 1250)
  // three columns: the first gap takes what the start state's chips need, the second what an edge label
  // and its U line need; room to spare is shared between them. `fits`: both needs are met
  const room = right - left - colHw(0) - 2 * colHw(1) - colHw(ncol - 1)
  const fits = ncol !== 3 || room >= gap1 + gap2
  const g1 = ncol === 3 ? (fits ? gap1 + (room - gap1 - gap2) * 0.45 : room * gap1 / (gap1 + gap2)) : 0
  const frac = ncol === 3 ? [0, (colHw(0) + g1 + colHw(1)) / (right - left), 1] : Array.from({ length: ncol }, (_, c) => (ncol < 2 ? 0 : c / (ncol - 1)))
  const rs = nrow < 2 ? 0 : Math.min((h - TOP - BOT - NH) / (nrow - 1), 210)
  const y0 = TOP + NH / 2 + Math.max(0, (h - TOP - BOT - NH - rs * (nrow - 1)) / 2)
  const at = Object.fromEntries(env.states.map(s => [s.id, { x: left + frac[s.col] * (right - left), y: y0 + s.row * rs, hw: hw(s.id) }]))
  return { NH, at, lastCol: ncol - 1, fits }
}

function head(cx: number, cy: number, x: number, y: number, s: number): string {
  const a = Math.atan2(y - cy, x - cx), b = 0.4
  return `M${x},${y} L${x - s * Math.cos(a - b)},${y - s * Math.sin(a - b)} L${x - s * Math.cos(a + b)},${y - s * Math.sin(a + b)} z`
}

type Tone = 'on' | 'rival' | 'dim' | 'base'
/** a bundle or pill as drawn; `more` > 0 for the +k that folds the ones that did not fit */
interface Drawn<T> { b: T; more: number }
interface Card { x: number; y: number; right: boolean; title: string; rows: { by: TeacherId; text: string; u?: string }[]; extra: number }

/** the bundles drawn between each pair of states: the largest first; the selected run's and the path's always */
function visibleReads(bs: Bundle[], keep: (b: Bundle) => boolean): Drawn<Bundle>[] {
  const pairs = new Map<string, Bundle[]>()
  for (const b of bs) { const k = `${b.from}>${b.to}`; pairs.set(k, [...(pairs.get(k) ?? []), b]) }
  const out: Drawn<Bundle>[] = []
  for (const [k, list] of pairs) {
    const order = [...list].sort((a, b) => b.strands.length - a.strands.length || a.label.localeCompare(b.label))
    if (order.length <= MAX_ARCS + 1) { out.push(...order.map(b => ({ b, more: 0 }))); continue }
    const must = order.filter(keep).slice(0, MAX_ARCS)
    const pickd = [...must, ...order.filter(b => !must.includes(b))].slice(0, MAX_ARCS)
    const shown = order.filter(b => pickd.includes(b)), rest = order.filter(b => !pickd.includes(b))
    out.push(...shown.map(b => ({ b, more: 0 })))
    out.push({ b: { key: `${k}:+`, from: list[0].from, to: list[0].to, label: `+${rest.length} reads`, strands: rest.flatMap(x => x.strands) }, more: rest.length })
  }
  return out
}

function GraphCanvas({ env, g, ids, w, h, sel, hover, fresh, path, after, onPick }: {
  env: EnvGraph; g: BuiltGraph; ids: string[]; w: number; h: number; sel: string | null; hover: string | null
  fresh: { trace: string; nodes: string[]; shared: string[] } | null; path: PathView | null; after: Map<string, number>
  onPick: (trace: string) => void
}) {
  const [over, setOver] = useState<string | null>(null)
  const [card, setCard] = useState<Card | null>(null)
  // the pill lane is sized from every run of the data source, so the layout does not move while runs import
  const all = useMemo(() => bundlesOf(buildGraph(env, env.traces.filter(t => !t.excluded).map(t => t.id))), [env])
  const colOf = (id: string) => env.states.find(s => s.id === id)?.col ?? 0
  // a narrow canvas (laptop) packs chips and pills a little tighter
  const compact = w < 820, pf = compact ? 11.5 : 12, cc = pf * 0.59
  const lane = Math.min(Math.max(200, w * 0.32), Math.max(0, ...all.pills.map(p => textW(pillText(p, p.strands.length), pf) + (compact ? 22 : 26)))) + (compact ? 18 : 22)
  // chips of the start state's fan, sized for any count (two digits)
  const chipLen = (label: string) => (label.length + 3) * cc + (compact ? 16 : 20)
  const { reads, pills } = bundlesOf(g)
  const runOf = (id: string) => env.traces.find(t => t.id === id)
  const runsOf = (strands: GEdge[]) => [...new Set(strands.map(s => s.trace))]
  const teachersOf = (strands: GEdge[]) => (Object.keys(TEACHERS) as TeacherId[]).filter(by => strands.some(s => s.by === by))
  const rowOf = (id: string) => env.states.find(s => s.id === id)?.row
  const gap1 = Math.max(0, ...all.reads.filter(b => colOf(b.from) === 0 && rowOf(b.to) === rowOf(b.from)).map(b => chipLen(b.label))) + 56
  // the second gap: the widest label (with its teacher dots) or U line of an edge between columns 1 and 2
  const uW = (n: number) => (n > 1 ? 15 : 7) * (compact ? 11 : 11.5) * MONO
  const gap2 = Math.max(110, ...all.reads.filter(b => colOf(b.from) === 1 && colOf(b.to) === 2 && rowOf(b.to) === rowOf(b.from))
    .map(b => Math.max(b.label.length * fLab(compact) * MONO + teachersOf(b.strands).length * 9 + 10, uW(b.strands.length)))) + 30
  // decisions and writes in a lane right of the last column when it fits; else under their state
  const withLane = layoutOf(env, w, h, lane, gap1, gap2, compact), useLane = withLane.fits
  // without the lane, the bottom row keeps room under it for its pills
  const nrow = Math.max(...env.states.map(s => s.row))
  const lowest = Math.max(0, ...env.states.filter(s => s.row === nrow).map(s => Math.min(MAX_PILLS + 1, all.pills.filter(p => p.at === s.id).length)))
  const { NH, at, lastCol } = useLane ? withLane : layoutOf(env, w, h, 0, gap1, gap2, compact, lowest ? lowest * 27 + 12 : 0)
  const has = (strands: GEdge[], f: (e: GEdge) => boolean) => strands.some(f)
  const hotOf = (strands: GEdge[]) => has(strands, e => hover === e.id || hover === `${e.trace}:`)
  const toneOf = (strands: GEdge[], kind: GEdge['kind']): Tone => !path ? 'base'
    : has(strands, e => path.chosen.has(e.id)) ? 'on' : has(strands, e => path.rivals.has(e.id)) ? 'rival'
    : kind === 'decision' && has(strands, e => path.nodes.has(e.at!) && [...path.chosen].some(id => id.startsWith(`${e.trace}:`))) ? 'base' : 'dim'
  // a bundle's colour: its teacher; mixed teachers slate; the path's (or the selected run's) strand decides
  const colorOf = (strands: GEdge[], tone: Tone) => {
    if (tone === 'rival') return '#c3cddb'
    const lead = path ? (tone === 'on' ? strands.find(e => path.chosen.has(e.id)) : undefined) : sel ? strands.find(e => e.trace === sel) : undefined
    if (lead) return TEACHERS[lead.by].color
    const ts = teachersOf(strands)
    return ts.length === 1 ? TEACHERS[ts[0]].color : '#5b6b84'
  }
  const cardOf = (x: number, y: number, title: string, strands: GEdge[]): Card => {
    const rs = runsOf(strands).map(id => {
      const e = strands.find(s => s.trace === id)!
      return { by: e.by, text: runOf(id)?.title ?? id, u: e.kind === 'read' ? dec(after.get(e.id) ?? e.u ?? 0) : undefined }
    }).sort((a, b) => (b.u ?? '').localeCompare(a.u ?? ''))
    return { x, y, right: x + 300 < w, title, rows: rs.slice(0, 6), extra: Math.max(0, rs.length - 6) }
  }
  // a click on a bundle selects its run with the best utility (unless the selected run is in it)
  const pickOf = (strands: GEdge[]) => () => {
    if (sel && strands.some(s => s.trace === sel)) return
    const best = [...strands].sort((a, b) => (b.u ?? 0) - (a.u ?? 0))[0]
    if (best) onPick(best.trace)
  }
  const edges: ReactNode[] = [], sides: ReactNode[] = [], nodes: ReactNode[] = []

  const drawn = visibleReads(reads, b => has(b.strands, e => !!path?.chosen.has(e.id) || (!path && e.trace === sel)))
  const chipW = (d: Drawn<Bundle>) => (d.more ? d.b.label.length : d.b.label.length + 3) * cc + (compact ? 16 : 20)
  const pairOf = (d: Drawn<Bundle>) => `${d.b.from}>${d.b.to}`
  for (const d of drawn) {
    const { b, more } = d, a = at[b.from], z = at[b.to], strands = b.strands
    const twins = drawn.filter(x => pairOf(x) === pairOf(d)), k = twins.indexOf(d), many = twins.length > 1
    const t0 = toneOf(strands, 'read'), tone: Tone = more ? (t0 === 'on' ? 'on' : path ? 'dim' : 'base') : t0
    const color = more ? '#b8c3d3' : colorOf(strands, tone)
    const n = runsOf(strands).length, width = more ? 1.4 : 1.5 + 1.1 * Math.log2(n)
    let dPath: string, arrow: string, lx: number, ly: number, anchor: 'middle' | 'end' = 'middle', onArc = false, chip: { x: number; w: number } | null = null
    if (a.y === z.y && many) {
      const x1 = a.x + a.hw, x2 = z.x - z.hw - 1, mx = (x1 + x2) / 2, yi = a.y + (k - (twins.length - 1) / 2) * 29
      const cw = Math.max(...twins.map(t => chipW(t))), cl = mx - cw / 2, cr = mx + cw / 2, dx = Math.min(26, (cl - x1) / 2)
      dPath = `M${x1},${a.y} C${x1 + dx},${a.y} ${cl - dx},${yi} ${cl},${yi} L${cr},${yi} C${cr + dx},${yi} ${x2 - dx},${a.y} ${x2},${a.y}`
      arrow = head(x2 - dx, a.y, x2, a.y, 10)
      lx = cl + (compact ? 8 : 10); ly = yi + 4.2; anchor = 'start' as 'middle'; onArc = true; chip = { x: cl, w: cw }
    } else if (a.y === z.y) {
      // bundles between the same two states fan out; with several, each label sits on its arc
      const off = many ? (k - (twins.length - 1) / 2) * 34 : 0, s = Math.sign(off)
      const x1 = a.x + a.hw, x2 = z.x - z.hw - 1, y1 = a.y + s * 5, mx = (x1 + x2) / 2
      dPath = off ? `M${x1},${y1} Q${mx},${a.y + off * 2} ${x2},${y1}` : `M${x1},${a.y} L${x2},${a.y}`
      arrow = off ? head(mx, a.y + off * 2, x2, y1, 10) : head(x1, a.y, x2, a.y, 10)
      lx = mx; ly = many ? a.y + off + 4 : a.y - 22; onArc = many
    } else if (a.x === z.x) {
      const down = z.y > a.y, x = a.x + a.hw - 7, y1 = a.y + (down ? NH / 2 : -NH / 2), y2 = z.y + (down ? -NH / 2 - 1 : NH / 2 + 1)
      dPath = `M${x},${y1} L${x},${y2}`; arrow = head(x, y1, x, y2, 10)
      lx = x - 8; ly = (y1 + y2) / 2 - 4; anchor = 'end'
    } else {
      // into another row: leave from the top (or bottom), enter from the left; the farther target on the outside
      const up = z.y < a.y, y1 = a.y + (up ? -NH / 2 : NH / 2), x2 = z.x - z.hw - 1
      const fan = [...new Set(drawn.filter(x => x.b.from === b.from && at[x.b.to].x !== a.x && at[x.b.to].y !== a.y && (at[x.b.to].y < a.y) === up)
        .sort((p, q) => Math.abs(at[p.b.to].y - a.y) - Math.abs(at[q.b.to].y - a.y)).map(x => x.b.to))]
      const sx = a.x + ((fan.length - 1) / 2 - fan.indexOf(b.to)) * 22 + (many ? (k - (twins.length - 1) / 2) * 7 : 0)
      dPath = `M${sx},${y1} Q${sx},${z.y} ${x2},${z.y}`; arrow = head(sx, z.y, x2, z.y, 10)
      lx = Math.min(sx + 0.62 * (x2 - sx), x2 - 8 - (b.label.length * fLab(compact) * MONO) / 2); ly = (up ? z.y - 26 : z.y + 19) + (many ? (up ? -1 : 1) * k * 29 : 0)
    }
    const isSel = !path && !!sel && has(strands, e => e.trace === sel)
    const isFresh = !!fresh && has(strands, e => e.trace === fresh.trace), isNew = isFresh && strands.every(e => e.trace === fresh!.trace)
    const one = n === 1 ? strands[0] : null, u1 = one ? after.get(one.id) : undefined
    const us = strands.map(e => after.get(e.id) ?? e.u ?? 0)
    const uText = one ? `U ${dec(one.u ?? 0)}${u1 !== undefined ? `→${dec(u1)}` : ''}` : `×${n} · U ${dec(Math.min(...us))}–${dec(Math.max(...us))}`
    const text = chip ? (more ? b.label : b.label) : b.label
    const ts = more ? [] : teachersOf(strands), tw = fLab(compact) * MONO * text.length
    const dotX = anchor === 'end' ? lx - tw - 6 - ts.length * 9 : lx + tw / 2 + 7
    // the teachers of a chip: a bar along its bottom, one segment per teacher, as long as its runs
    const segs = chip && !more ? ts.map(by => ({ by, n: strands.filter(e => e.by === by).length })) : []
    edges.push(<g key={b.key} className={`tg-edge ${more ? 'is-more' : ''} ${isSel ? 'is-sel' : ''} ${hotOf(strands) ? 'is-hot' : ''} ${isFresh ? 'is-fresh' : ''} ${isNew ? 'is-new' : ''} is-${tone}`}
      style={{ ['--tc' as string]: color, ['--w' as string]: `${width}px` } as CSSProperties} onClick={pickOf(strands)}
      onMouseEnter={() => setCard(cardOf(lx, ly, `${b.label} · ${n} ${plural(n, 'run')}`, strands))} onMouseLeave={() => setCard(null)}>
      <path className="halo" d={dPath} />
      <path className="hit" d={dPath} />
      <path className="ln" d={dPath} stroke={color} pathLength={1} />
      <path className="hd" d={arrow} fill={color} />
      {chip && <rect className="chip" x={chip.x} y={ly - 14.2} width={chip.w} height={20} rx={10} />}
      <text className={`lab ${onArc ? 'on-arc' : ''}`} fontSize={chip ? pf : undefined} x={lx} y={ly} textAnchor={chip ? 'start' : anchor} fill={more || tone === 'rival' ? '#94a3b8' : ts.length === 1 ? TEACHERS[ts[0]].color : '#33415c'}>
        {text}{chip && !more && <tspan className="n" dx={6}>{n}</tspan>}</text>
      {chip && segs.length > 0 && (() => {
        const total = segs.reduce((a2, x) => a2 + x.n, 0), x0 = chip.x + 8, len = chip.w - 16
        let acc = 0
        return segs.map(x => { const sx = x0 + (acc / total) * len, ex = x0 + ((acc += x.n) / total) * len
          return <line key={x.by} className="seg" x1={sx} x2={ex - 0.5} y1={ly + 5.2} y2={ly + 5.2} stroke={TEACHERS[x.by].color} /> })
      })()}
      {!chip && ts.length > 1 && ts.map((by, i) => <circle key={by} className="dot" cx={dotX + i * 9} cy={ly - 4} r={3.2} fill={TEACHERS[by].color} />)}
      {!onArc && !more && <text className="u" x={lx} y={ly + 14.5} textAnchor={anchor}>{uText}</text>}
    </g>)
  }

  // decisions and writes: pills stacked in a lane right of the last column (else under their state)
  const byState = new Map<string, PillBundle[]>()
  for (const pb of pills) byState.set(pb.at, [...(byState.get(pb.at) ?? []), pb])
  for (const [state, list] of byState) {
    const nd = at[state]
    if (!nd) continue
    const keep = (pb: PillBundle) => has(pb.strands, e => (!path && e.trace === sel) || (!!path && toneOf(pb.strands, pb.kind) === 'base'))
    const order = [...list].sort((a, b) => b.strands.length - a.strands.length || (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'decision' ? -1 : 1))
    let shown = order
    if (order.length > MAX_PILLS + 1) {
      const must = order.filter(keep).slice(0, MAX_PILLS)
      const pickd = [...must, ...order.filter(x => !must.includes(x))].slice(0, MAX_PILLS)
      shown = order.filter(x => pickd.includes(x))
    }
    const rest = order.filter(x => !shown.includes(x))
    const items: Drawn<PillBundle>[] = [...shown.map(b => ({ b, more: 0 })),
      ...(rest.length ? [{ b: { key: `${state}:+`, at: state, kind: 'more' as Transition['kind'], label: `+${rest.length} more`, strands: rest.flatMap(x => x.strands) }, more: rest.length }] : [])]
    const inLane = useLane && colOf(state) === lastCol, m = items.length, lx0 = nd.x + nd.hw + 18
    if (inLane) sides.push(<g key={`${state}:stub`} className={`tg-stub ${path && !path.nodes.has(state) ? 'is-dim' : ''}`}>
      <line x1={nd.x + nd.hw} y1={nd.y} x2={lx0 - 6} y2={nd.y} />
      {m > 1 && <line x1={lx0 - 6} y1={nd.y - ((m - 1) / 2) * 26} x2={lx0 - 6} y2={nd.y + ((m - 1) / 2) * 26} />}
    </g>)
    items.forEach(({ b, more }, i) => {
      const cnt = runsOf(b.strands).length, text = pillText(b, more ? 0 : cnt), pw = Math.ceil(textW(text, pf)) + (compact ? 16 : 20)
      const px = inLane ? lx0 : Math.max(2, Math.min(w - pw - 2, nd.x - pw / 2))
      const py = inLane ? nd.y + (i - (m - 1) / 2) * 26 - 10.5 : nd.y + NH / 2 + 26 + i * 27
      const tone: Tone = more ? (path ? 'dim' : 'base') : toneOf(b.strands, b.kind)
      const isSel = !path && !!sel && has(b.strands, e => e.trace === sel), isFresh = !!fresh && has(b.strands, e => e.trace === fresh.trace)
      sides.push(<g key={b.key} className={`tg-pill is-${b.kind} ${isSel ? 'is-sel' : ''} ${hotOf(b.strands) ? 'is-hot' : ''} ${isFresh ? 'is-fresh' : ''} is-${tone}`}
        onClick={pickOf(b.strands)} onMouseEnter={() => setCard(cardOf(px + pw / 2, py + 22, more ? b.label : `${b.kind}: ${b.label} · ${cnt} ${plural(cnt, 'run')}`, b.strands))}
        onMouseLeave={() => setCard(null)}>
        {inLane ? <line x1={lx0 - 6} y1={py + 10.5} x2={px} y2={py + 10.5} /> : i === 0 ? <line x1={nd.x} y1={nd.y + NH / 2 + 19} x2={nd.x} y2={py} /> : null}
        <rect x={px} y={py} width={pw} height={21} rx={10.5} />
        <text x={px + pw / 2} y={py + 14.6} textAnchor="middle" fontSize={pf}>{text}</text>
      </g>)
    })
  }

  for (const s of env.states) {
    if (!g.states.has(s.id)) continue
    const { x, y, hw } = at[s.id], lines = s.label.split('\n'), NW = hw * 2
    const start = path?.from === s.id, goal = !!path?.to.includes(s.id), shared = g.shared.has(s.id)
    const cap = start ? 'start' : goal ? 'goal' : shared ? 'shared state' : ''
    const dim = !!path && !path.nodes.has(s.id)
    const flash = !!fresh?.shared.includes(s.id), born = !!fresh?.nodes.includes(s.id)
    nodes.push(<g key={s.id} className={`tg-node ${goal ? 'is-goal' : ''} ${start ? 'is-start' : ''} ${dim ? 'is-dim' : ''} ${born ? 'is-fresh' : ''} ${flash ? 'is-flash' : ''} ${over === s.id ? 'is-over' : ''}`}
      onMouseEnter={() => setOver(s.id)} onMouseLeave={() => setOver(null)}>
      <rect className="ring" x={x - NW / 2} y={y - NH / 2} width={NW} height={NH} rx={9} />
      <rect className="box" x={x - NW / 2} y={y - NH / 2} width={NW} height={NH} rx={9} />
      {lines.map((t, i) => <text key={i} className="st" x={x} y={y + 5 + (i - (lines.length - 1) / 2) * 16} textAnchor="middle">{t}</text>)}
      {cap && <text key={cap} className="cap" x={x} y={start || goal ? y - NH / 2 - 8 : y + NH / 2 + 15} textAnchor="middle">{cap}</text>}
    </g>)
  }
  // hover a state: the actions of the imported runs that land on it
  const lands = over ? landings(env, ids, over) : []
  // the card (360px) opens right of the state when it fits, else left of it, inside the canvas
  const o = over ? at[over] : null, right = !!o && o.x + o.hw + 370 < w
  return <>
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className={`tg-svg ${path ? 'has-path' : ''}`} role="img" aria-label="state transition graph">
      {edges}{sides}{nodes}
    </svg>
    {o && lands.length > 0 && <div className="tg-land is-state" style={{ top: o.y - NH / 2, left: right ? o.x + o.hw + 10 : Math.max(4, o.x - o.hw - 370) }}>
      <div className="h"><b>{nameOf(env, over!)}</b><span>← {lands.length} {plural(lands.length, 'run')}</span></div>
      {lands.slice(0, 6).map((x, i) => <div key={i} className="r" style={tc(x.by)}><i /><span className="who">{TEACHERS[x.by].short}</span><code title={x.code}>{x.code}</code></div>)}
      {lands.length > 6 && <div className="more">+{lands.length - 6} more</div>}
    </div>}
    {!over && card && <div className="tg-land is-bundle" style={{ top: card.y + 8, ...(card.right ? { left: Math.max(4, card.x - 20) } : { right: Math.max(4, w - card.x - 20) }) }}>
      <div className="h"><b>{card.title}</b></div>
      {card.rows.map((r, i) => <div key={i} className="r" style={tc(r.by)}><i /><span className="who">{TEACHERS[r.by].short}</span><span className="t">{r.text}</span>{r.u && <code className="u">U {r.u}</code>}</div>)}
      {card.extra > 0 && <div className="more">+{card.extra} more</div>}
    </div>}
  </>
}

function GraphPanel({ env, g, ids, sel, hover, fresh, live, path, onPick }: {
  env: EnvGraph; g: BuiltGraph; ids: string[]; sel: string | null; hover: string | null
  fresh: { trace: string; nodes: string[]; shared: string[] } | null; live: boolean; path: PathView | null
  onPick: (trace: string) => void
}) {
  const { sc, status, ran, state, clearPath, overlayFrom } = useRelay()
  const { setPage } = useWorkbench()
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => { if (el.clientWidth > 0) setSize({ w: el.clientWidth, h: el.clientHeight }) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const after = useMemo(() => (status === 'done' && ran[state.caseId] ? updatedU(g, sc) : new Map<string, number>()), [status, ran, state.caseId, g, sc])
  const st = statsOf(env, g, ids), ntraces = ids.length
  // a number that changes is remounted, so it can bump while traces import
  const num = (n: number, k: string) => <b key={`${k}${n}`}>{fmt(n)}</b>
  const teachers = (Object.keys(TEACHERS) as TeacherId[]).filter(by => env.traces.some(t => t.by === by && !t.excluded))
  return <Panel icon="workflow" title="State Transition Graph" expandable={false} className="tg-n3 tg-graph-panel" bodyClassName="tg-graph-body"
    actions={ntraces > 0 && <span className={`tg-stats ${live ? 'is-live' : ''}`}>
      {num(st.traces, 't')} {plural(st.traces, 'trace')} · {num(st.calls, 'c')} calls → {num(st.states, 's')} {plural(st.states, 'state')} · {num(st.reads, 'r')} {plural(st.reads, 'read')}
      {st.shared > 0 && <> · {num(st.shared, 'h')} shared {plural(st.shared, 'state')}</>}
    </span>}>
    {path && <div className="tg-banner">
      <span className="from">from {overlayFrom} · {path.step} · {path.ranking}</span>
      <code>{nameOf(env, path.from)} → {path.to.map(id => nameOf(env, id)).join(', ')}</code>
      <button type="button" aria-label="Close the path" title="close" onClick={clearPath}>✕</button>
    </div>}
    <div className="tg-canvas" ref={box}>
      {g.states.size === 0 ? <div className="tg-none is-center">import traces to build the graph</div>
        : size.w > 0 && <GraphCanvas env={env} g={g} ids={ids} w={size.w} h={size.h} sel={sel} hover={hover} fresh={fresh} path={path} after={after} onPick={onPick} />}
    </div>
    <div className="tg-foot">
      <div className="tg-legend">
        <span><i className="k rd" />read · width = runs</span>
        <span><i className="k dc" />decision · kept as a test</span>
        <span><i className="k wr" />write · never replayed</span>
        {teachers.map(by => <span key={by} style={tc(by)}><i className="dot" />{TEACHERS[by].name}</span>)}
      </div>
      <button type="button" className="rl-btn tg-go" onClick={() => setPage('execution')}>Go to Execution →</button>
    </div>
  </Panel>
}

/* ---------- the page: import state machine ---------- */

export function RelayTracePage({ hidden }: { hidden: boolean }) {
  const { state, sc, lib, setLib, overlay, clearPath } = useRelay()
  const caseId = state.caseId, env = GRAPHS[caseId]
  const ids = lib[caseId] ?? env.defaults
  const [sel, setSel] = useState<Partial<Record<CaseId, string | null>>>({})
  const picked = caseId in sel ? sel[caseId] ?? null : env.pick
  const [importing, setImporting] = useState<string | null>(null)
  const [slow, setSlow] = useState(true)
  const [queued, setQueued] = useState<string[]>([])
  const [fresh, setFresh] = useState<{ trace: string; nodes: string[]; shared: string[] } | null>(null)
  const [hover, setHover] = useState<string | null>(null)

  const g = useMemo(() => buildGraph(env, ids), [env, ids])
  const path = useMemo(() => (overlay ? pathOf(env, g, sc, overlay) : null), [overlay, env, g, sc])

  // the import queue runs on timers; refs keep the latest values for them
  const queue = useRef<string[]>([]), timers = useRef<number[]>([]), busy = useRef(false), batch = useRef(0)
  const idsRef = useRef(ids); idsRef.current = ids
  const caseRef = useRef(caseId); caseRef.current = caseId
  const cancel = useCallback(() => {
    timers.current.forEach(t => window.clearTimeout(t))
    timers.current = []; queue.current = []; busy.current = false; batch.current = 0
    setQueued([]); setImporting(null); setFresh(null)
  }, [])
  const runNext = useRef<() => void>(() => {})
  runNext.current = () => {
    const id = queue.current.shift()
    setQueued([...queue.current])
    busy.current = !!id
    if (!id) { setImporting(null); batch.current = 0; return }
    const c = caseRef.current, e = GRAPHS[c], pace = batch.current++ < SLOW_N ? SLOW : FAST
    // the previous run's timers have fired except its glow
    timers.current = timers.current.slice(-2)
    setImporting(id)
    setSlow(pace === SLOW)
    if (pace === SLOW) setSel(s => ({ ...s, [c]: id }))
    timers.current.push(
      window.setTimeout(() => {
        const before = idsRef.current, next = [...before, id]
        const g0 = buildGraph(e, before), g1 = buildGraph(e, next)
        setLib(c, next)
        setFresh({ trace: id, nodes: [...g1.states].filter(x => !g0.states.has(x)), shared: [...g1.shared].filter(x => !g0.shared.has(x)) })
      }, pace.land),
      window.setTimeout(() => setFresh(f => (f?.trace === id ? null : f)), pace.land + pace.glow),
      window.setTimeout(() => runNext.current(), pace.step))
  }
  const enqueue = (list: string[]) => {
    clearPath()
    const add = list.filter(id => !idsRef.current.includes(id) && id !== importing && !queue.current.includes(id) && !traceById(env, id)?.excluded)
    if (reduceMotion()) {
      cancel()
      setLib(caseId, [...ids, ...add])
      if (add.length) setSel(s => ({ ...s, [caseId]: add[0] }))
      return
    }
    queue.current.push(...add)
    setQueued([...queue.current])
    if (!busy.current) runNext.current()
  }

  const rebuild = () => { cancel(); clearPath(); setLib(caseId, []); setSel(s => ({ ...s, [caseId]: null })) }
  const pick = (id: string) => { clearPath(); setSel(s => ({ ...s, [caseId]: id })) }

  // a new data source or a path from the Execution page stops any import
  useEffect(() => { cancel(); setHover(null) }, [caseId, cancel])
  useEffect(() => {
    if (!overlay) return
    cancel()
    const e = GRAPHS[caseRef.current]
    const p = pathOf(e, buildGraph(e, e.traces.filter(t => !t.excluded).map(t => t.id)), sc, overlay)
    if (p) setSel(s => ({ ...s, [caseRef.current]: p.pick }))
  }, [overlay, sc, cancel])
  // the overlay belongs to the jump from Execution or Skill: leaving the page or clicking its tab clears it
  useEffect(() => { if (hidden) clearPath() }, [hidden, clearPath])
  useEffect(() => {
    const onClick = (ev: MouseEvent) => { if ((ev.target as Element | null)?.closest?.('#traces-tab')) clearPath() }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [clearPath])
  useEffect(() => () => timers.current.forEach(t => window.clearTimeout(t)), [])

  const shown = importing && !ids.includes(importing) ? [...ids, importing] : ids
  const tr = picked && shown.includes(picked) ? traceById(env, picked) : undefined
  const selInGraph = picked && ids.includes(picked) ? picked : null
  return <main className={`workbench workbench-execution workbench-relay workbench-traces ${importing ? 'tg-importing' : ''} ${importing && !slow ? 'tg-fast' : ''}`}
    id="traces-page" role="tabpanel" aria-labelledby="traces-tab" hidden={hidden}>
    <div className="col"><TraceStore env={env} shown={shown} picked={picked} importing={importing} busy={!!importing} queued={queued} onPick={pick} onImport={id => enqueue([id])}
      onImportAll={() => enqueue(env.order)} onRebuild={rebuild} setHover={setHover} /></div>
    <div className="col"><Transitions env={env} caseId={caseId} tr={tr} importing={!!importing && slow && importing === tr?.id} hover={hover} setHover={setHover} /></div>
    <div className="col"><GraphPanel env={env} g={g} ids={ids} sel={selInGraph} hover={hover} fresh={fresh} live={!!importing || !!fresh} path={path} onPick={pick} /></div>
  </main>
}
