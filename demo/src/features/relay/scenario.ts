/* The task and ranking determine all three runs on the same clock.
   The selected mode and step determine which details are visible.

   Per-step timing (seconds from the step's checkpoint). Sequential Retrieval and
   TraceRace build the same reference view V: retrieve, assemble, replay the
   reads on the checkpoint, ready at p.
     No Trace       student e, nothing validates it
     Sequential Retrieval  waits for V (p), then the student executes on V for eG;
                    nothing checks V or the step
     TraceRace      student e at once, in parallel with V. Lightweight filtering
                    (a small decision model) decides at e + T_FILTER: a routine step
                    commits T_COMMIT later and its replay is canceled; a doubtful
                    step escalates and is validated on V at max(e + T_FILTER, p) +
                    T_CHECK. If the boundary let an old decision into the replay, a
                    guard (its invariance test on V) drops the decision's rows during
                    [p, p + 1]. A rejected step is rolled back T_UNDO after the
                    verdict and redone on A1's rows ∪ V from T_REDO after it, with no
                    new reads; the redo is checked on V for T_RECHECK, then commits. */

import { ASSEMBLIES, CASES, CASE_IDS, ETA, MODEL_PASS, TEACHERS, type Assembly, type CaseData, type CaseId, type DagEdge, type Mode, type RowGroup, type SpotifyCase, type StepSpec, type Tone, type TraceData, type TraceLine } from './cases'

export type AttemptId = 'A1' | 'A2'

export interface RelayState {
  caseId: CaseId
  /** run shown in the detail panels (all three modes always run) */
  mode: Mode
  /** step shown in the detail panels when not following a running replay */
  step: string
  /** How the focus step ranks candidate reads. */
  asm: Assembly
  attempt: AttemptId
}

const focusId = (caseId: CaseId) => CASES[caseId].steps.find(s => s.focus)!.id
export const initialRelayState: RelayState = { caseId: 'spotify', mode: 'replay', step: 'S2', asm: 'utility', attempt: 'A1' }

export interface CodeLine { text: string; tone?: Tone }
export interface Check { text: string; ok: boolean | null; read?: number; of?: number }
export interface Invariance { text: string; ok: boolean; test: string; target: 'view' | 'answer' }
/** phase 1 of cascaded validation: DAG reads the student invoked, and the decision model's score */
export interface Filter { hit: number; of: number; model: number; pass: boolean }
/** utility of a read edge before the step and after its feedback (none: not updated) */
export interface EdgeU { before: number; after?: number }
/** V: the rows the reads above the boundary return on the checkpoint.
    ok = false: an old decision ran inside the replay (only Sequential Retrieval keeps such a V) */
export interface View { rows: number; ok: boolean; calls: number; attrs: boolean }

export interface ReplayResult {
  view: View
  suffix: TraceLine
  filter: Filter
  /** lightweight filtering committed the step at once; V was canceled */
  early: boolean
  /** the boundary let an old decision into the replay: its test changed these rows of V, which were dropped */
  guard?: { test: string; rows: number; line: TraceLine }
  coverage: Check
  invariance: Invariance | null
  rollback: boolean
  /** the redo on A1's rows ∪ V: rows, re-reads (always 0), writes */
  a2?: { rows: number; calls: number; writes: number; attrs: boolean; code: CodeLine[] }
  /** one per DAG edge (null for decision and write edges) */
  util: (EdgeU | null)[]
}

/** Simulated durations in seconds, relative to the step's checkpoint. */
export const T_FILTER = 0.4, T_CHECK = 0.8, T_UNDO = 0.4, T_REDO = 0.8, T_RECHECK = 0.6, T_COMMIT = 0.2
/** a rejected attempt is rolled back this long after the verdict (the RESTORE event) */
export const UNDO_DELAY = T_UNDO

export interface StepClock {
  a1: [number, number]
  /** retrieve fragments */
  retrieve?: number
  /** assemble the DAG */
  distill?: number
  /** the planned replay (V is ready at its end) */
  replay?: [number, number]
  /** the guard drops a replayed decision from V */
  guard?: [number, number]
  /** lightweight filtering decides */
  filter?: number
  /** the replay is canceled by an early commit */
  cancel?: number
  /** reference view validation decides */
  check?: number
  a2?: [number, number]
  /** the redo is checked on V (its verdict) */
  recheck?: number
  end: number
}

export interface StepRun {
  id: string
  title: string
  index: number
  focus: boolean
  mode: Mode
  /** global start time (seconds) */
  t0: number
  clock: StepClock
  ckptId: string
  checkpoint: [string, string][]
  a1Code: CodeLine[]
  asm: Assembly
  /** Available ranking strategies. */
  asmIds: Assembly[]
  tr: TraceData
  k: number
  /** V (Sequential Retrieval and TraceRace; null for No Trace) */
  v: View | null
  /** TraceRace only: validation, rollback, redo, feedback */
  replay: ReplayResult | null
  groups: RowGroup[]
  /** rows of each group read by A1 · held by V */
  a1Reads: Record<string, number>
  inView: Record<string, boolean>
  /** Task checker result of the task answer (focus step only) */
  official: boolean | null
  /** Spotify focus step: sample rows put in the playlist by each attempt, and the right ones */
  top6?: { a1: number[]; a2?: number[]; truth: number[] }
  /** the first attempt's answer is right (focus step only) */
  a1Right: boolean | null
  /** seconds spent waiting for V */
  waited: number
  undo?: string
  attempts: AttemptId[]
  writes: number
  /** speculation policy: first-attempt pass rate at the step's start state */
  pass: number
}

export type Verdict = 'ACCEPT' | 'EARLY' | 'ESCALATE' | 'REJECT' | 'GUARD' | 'REPLAY' | 'RESTORE' | 'UTIL' | 'DONE' | 'END'
export interface LogEvent { at: number; step: string; title: string; detail?: string; attempt?: AttemptId; verdict: Verdict; ok?: boolean }

export interface ModeRun {
  mode: Mode
  plan: [number, number]
  steps: StepRun[]
  end: number
  official: boolean
  outcome: string
  waited: number
  misses: number
  events: LogEvent[]
}

export interface Scenario { c: CaseData; sp: boolean; runs: Record<Mode, ModeRun>; end: number }

const code = (rows: [string, Tone?][]): CodeLine[] => rows.map(([text, tone]) => ({ text, tone }))
const r1 = (x: number) => Math.round(x * 10) / 10
const r2 = (x: number) => Math.round(x * 100) / 100
/** .62 (two decimals, no leading zero) */
export const dec = (x: number) => (x < 0 ? '−' : '') + (Math.round(Math.abs(x) * 100 + 1e-9) / 100).toFixed(2).replace(/^0/, '')
const nRows = (n: number) => `${n} row${n === 1 ? '' : 's'}`

export function asmOf(s: Pick<RelayState, 'caseId' | 'asm'>): Assembly {
  return CASES[s.caseId].traces[s.asm] ? s.asm : 'utility'
}
export function traceOf(s: Pick<RelayState, 'caseId' | 'asm'>): TraceData {
  const c = CASES[s.caseId]
  return c.traces[asmOf(s)] ?? c.traces.utility
}
export function asmIdsOf(caseId: CaseId): Assembly[] {
  return ASSEMBLIES.filter(a => CASES[caseId].traces[a])
}

function filterOf(tr: TraceData, spec: StepSpec): Filter {
  const of = tr.edges.filter(e => e.type === 'read').length
  return { hit: tr.callsHit, of, model: spec.model, pass: tr.callsHit >= of && spec.model >= MODEL_PASS }
}

/** U ← (1 − η) U + η r for every read edge whose lines were replayed; r(e): rows of V only e supplies and A1 missed */
function feedback(tr: TraceData, k: number, reward: (supplies: string[]) => number | null): (EdgeU | null)[] {
  return tr.edges.map(e => {
    if (e.type !== 'read' || e.u === undefined) return null
    const r = (e.line ?? 0) < k ? reward(e.supplies ?? []) : null
    return r === null ? { before: e.u } : { before: e.u, after: r2((1 - ETA) * e.u + ETA * r) }
  })
}

/** short name of an old decision, e.g. sorted(rows, release_date)[:10] → sort release_date */
export function decisionLabel(code: string): string {
  return code.replace(/^sorted\(rows, (\w+)\)\[:\d+\]$/, 'sort $1').replace(/^max\(rows, key=(\w+)\)$/, 'max $1')
}

type StepCore = Pick<StepRun, 'clock' | 'a1Code' | 'asm' | 'asmIds' | 'tr' | 'k' | 'v' | 'replay' | 'groups' | 'a1Reads' | 'inView' | 'official' | 'top6' | 'a1Right' | 'waited' | 'writes'>

/* ---------- the Spotify answer: the six most played EDM songs among the rows an attempt has ---------- */

function top6(c: SpotifyCase, ids: number[]): number[] {
  return ids.filter(i => c.rows[i][1] === 'EDM').sort((a, b) => c.rows[b][2] - c.rows[a][2]).slice(0, 6)
}
function rowsOfLibs(c: SpotifyCase, has: (lib: string) => boolean): number[] {
  return c.rows.map((_, i) => i).filter(i => has(c.rows[i][3]))
}

/* ---------- the focus step: assembly, boundary, guard, two-phase validation ---------- */

function focusStep(c: CaseData, spec: StepSpec, s: RelayState, mode: Mode): StepCore {
  const asm = asmOf(s), tr = traceOf(s), k = tr.best, line = tr.lines[k - 1]
  const none = Object.fromEntries(c.groups.map(g => [g.lib, false]))
  const base = { asm, asmIds: asmIdsOf(c.kind), tr, k, groups: c.groups, writes: c.writes }
  const sp = c.kind === 'spotify' ? c : null
  const truth = sp ? top6(sp, sp.rows.map((_, i) => i)) : []
  const own = sp ? rowsOfLibs(sp, lib => (c.a1Reads[lib] ?? 0) > 0) : []

  if (mode === 'off') {
    return { ...base, clock: { a1: [0, spec.e], end: spec.e + 0.2 }, a1Code: code(c.a1Code), v: null, replay: null, a1Reads: c.a1Reads, inView: none,
      official: c.a1Ok, a1Right: c.a1Ok, top6: sp ? { a1: top6(sp, own), truth } : undefined, waited: 0 }
  }

  // V: what the lines above the boundary return; below an old decision it holds that decision's rows
  const polluted = !!line.suffix
  const p = 4 + Math.max(3, line.calls / 19)
  const groupsOf = (l: TraceLine): Record<string, boolean> => Object.fromEntries(c.groups.map(g => [g.lib, l.groups.includes(g.lib)]))

  if (mode === 'prompt') {
    // Sequential Retrieval: the same V, but the student waits for it, and nothing checks V or the step
    const v: View = { rows: line.view, ok: !polluted, calls: line.calls, attrs: line.attrs }
    const inView = groupsOf(line)
    const usable = v.ok && v.attrs
    const a1Reads = usable ? Object.fromEntries(c.groups.map(g => [g.lib, inView[g.lib] ? g.n : 0])) : polluted ? {} : c.a1Reads
    const official = usable && c.groups.every(g => inView[g.lib])
    const a1: [number, number] = [p, p + spec.eG]
    const w = c.a2Writes ? ` · ${c.a2Writes} writes` : ''
    const a1Code = polluted ? code([[`rows = V  # ${nRows(v.rows)} · ${decisionLabel(line.code)}`, 'risk'], ...c.a2Code, [`# ${nRows(v.rows)} from V · 0 reads${w}`, 'note']])
      : !v.attrs ? code([[`ids  = V  # ${v.rows} ids · no attributes`, 'view'], ...c.a1Code])
      : code([[`rows = V  # ${nRows(v.rows)}`, 'view'], ...c.a2Code, [`# ${nRows(v.rows)} from V · 0 reads${w}`, 'note']])
    let answer = own
    if (sp && polluted) answer = decide(sp, line.code, rowsOfLibs(sp, lib => inView[lib]), (i, j) => sp.rows[i][j])
    else if (sp && usable) answer = rowsOfLibs(sp, lib => inView[lib])
    return { ...base, v, clock: { retrieve: 0, distill: 2, replay: [4, p], a1, end: a1[1] + 0.2 }, a1Code, replay: null, a1Reads, inView,
      official, a1Right: official, top6: sp ? { a1: top6(sp, answer), truth } : undefined, waited: r1(p) }
  }

  // TraceRace: below an old decision, the guard drops the rows it produced and V falls back to the reads before it
  const vLine = polluted ? [...tr.lines.slice(0, k)].reverse().find(l => !l.suffix)! : line
  const view: View = { rows: vLine.view, ok: true, calls: line.calls, attrs: vLine.attrs }
  const inView = groupsOf(vLine)
  const a1Reads = c.a1Reads
  const sv = { tr, k, a1Reads, inView, attrs: view.attrs }
  const guard = polluted && line.test ? { test: line.test, rows: invTable(c, sv, 'A1', line.test, 'view')?.delta ?? line.view, line } : undefined
  const ready = p + (guard ? 1 : 0)
  const gate = Math.max(spec.e + T_FILTER, ready) + T_CHECK
  const filter = filterOf(tr, spec)
  const clock: StepClock = { retrieve: 0, distill: 2, replay: [4, p], guard: guard ? [p, p + 1] : undefined, a1: [0, spec.e], filter: spec.e + T_FILTER, check: gate, end: gate + T_COMMIT }
  const waited = r1(Math.max(0, ready - spec.e))
  // rows of V the student read
  const read = c.groups.reduce((a, g) => a + (inView[g.lib] ? Math.min(a1Reads[g.lib] ?? 0, g.n) : 0), 0)
  const rows = view.rows
  const ok = rows === 0 ? null : read >= rows
  const coverage: Check = { text: rows === 0 ? 'skipped' : `${read}/${rows}`, ok, read, of: rows }
  // the old decision becomes a test of the answer (also when the guard took it out of V)
  const tested = guard ? line : tr.lines.slice(k).find(l => l.suffix && l.test)
  const suffix = tested ?? tr.lines.slice(k).find(l => l.suffix) ?? tr.lines.find(l => l.suffix) as TraceLine
  const t = tested?.test ? invTable(c, sv, 'A1', tested.test, 'answer') : null
  const invariance: Invariance | null = tested?.test ? { text: `Δ ${t?.delta ?? 0}`, ok: (t?.delta ?? 0) === 0, test: tested.test, target: 'answer' } : null
  const missed = (sup: string[]) => rows ? c.groups.filter(g => sup.includes(g.lib) && inView[g.lib]).reduce((a, g) => a + Math.max(0, g.n - (a1Reads[g.lib] ?? 0)), 0) / rows : 0
  const replay: ReplayResult = { view, suffix, filter, early: false, guard, coverage, invariance, rollback: ok === false,
    util: feedback(tr, k, sup => (ok === false ? missed(sup) : 0)) }
  const top = { a1: sp ? top6(sp, own) : [], truth }
  if (ok !== false) return { ...base, clock, a1Code: code(c.a1Code), v: view, replay, a1Reads, inView, official: c.a1Ok, a1Right: c.a1Ok, top6: sp ? top : undefined, waited }
  // A2 works on A1's rows ∪ V and issues no new reads; with ids only it cannot rank what it never read
  const union = c.groups.reduce((a, g) => a + Math.max(a1Reads[g.lib] ?? 0, inView[g.lib] ? g.n : 0), 0)
  replay.a2 = {
    rows: union, calls: 0, writes: c.a2Writes, attrs: view.attrs,
    code: code([[view.attrs ? 'rows = a1_rows ∪ V' : 'rows = a1_rows ∪ V  # ids only', 'view'], ...c.a2Code,
      [`# ${union} rows · 0 re-reads${c.a2Writes ? ` · ${c.a2Writes} writes` : ''}`, 'note']]),
  }
  const redo = 3 + (c.a2Writes ? 1 : 0)
  clock.a2 = [gate + T_REDO, gate + T_REDO + redo]
  clock.recheck = clock.a2[1] + T_RECHECK
  clock.end = clock.recheck + T_COMMIT
  const official = c.groups.every(g => (a1Reads[g.lib] ?? 0) >= g.n || (inView[g.lib] && view.attrs))
  const a2Rows = sp ? [...new Set([...own, ...(view.attrs ? rowsOfLibs(sp, lib => inView[lib]) : [])])] : []
  return { ...base, clock, a1Code: code(c.a1Code), v: view, replay, a1Reads, inView, official, a1Right: c.a1Ok,
    top6: sp ? { ...top, a2: top6(sp, a2Rows) } : undefined, waited }
}

/* ---------- invariance: perturb one attribute, compare the outputs ---------- */

type Cell = string | number
type World = (i: number, col: number) => Cell
interface StepView { tr: TraceData; k: number; a1Reads: Record<string, number>; inView: Record<string, boolean>; attrs: boolean }

export interface InvRow {
  key: string
  /** the perturbed attribute before and after */
  before: Cell
  after: Cell
  cells: Cell[]
  /** one per mark column: [original, perturbed]; a string is a rank, a boolean a dot */
  marks: [string | boolean, string | boolean][]
}
export interface InvSum { label: string; orig?: string; pert?: string; delta: number | null; note?: string }
export interface InvTable {
  target: 'answer' | 'view'
  test: string
  keyHead: string
  attrHead: string
  cols: string[]
  marks: string[]
  rows: InvRow[]
  sums: InvSum[]
  /** Δ of the tested output: the answer, or V itself (the guard) */
  delta: number
  total: number
}

const COLS: Record<CaseData['kind'], string[]> = { spotify: ['song', 'genre', 'plays', 'library', 'release_date'], chinook: ['table', 'id', 'name', 'ref'] }
const INV_ROWS = 3

/** the column a test perturbs and its values after the perturbation, row by row */
function perturbation(c: CaseData, test: string): { col: number; after: Cell[] } | null {
  const p = /^permute\((\w+)\)$/.exec(test)
  if (!p) return null
  const col = c.attrs[p[1]], after = c.permuted[p[1]]
  return col !== undefined && after ? { col, after } : null
}

/** one old decision of the demo fragments, run on rows `ids` of world `v` */
function decide(c: CaseData, src: string, ids: number[], v: World): number[] {
  const at = (name: string) => c.attrs[name]
  let m = /^sorted\(rows, (\w+)\)\[:(\d+)\]$/.exec(src)
  if (m) { const col = at(m[1]); return [...ids].sort((a, b) => (v(a, col) < v(b, col) ? -1 : v(a, col) > v(b, col) ? 1 : 0)).slice(0, +m[2]) }
  m = /^max\(rows, key=(\w+)\)$/.exec(src)
  if (m) { const col = at(m[1]); return ids.length ? [ids.reduce((a, b) => (v(b, col) > v(a, col) ? b : a))] : [] }
  return ids
}

/** positions by which two outputs differ */
const dList = (a: number[], b: number[]) => Array.from({ length: Math.max(a.length, b.length) }, (_, i) => a[i] !== b[i]).filter(Boolean).length

/** Run `test` on the original and the perturbed rows: the answer of `attempt` and the
    old decision below the boundary (target answer), or the decision replayed into V (target view, the guard). */
export function invTable(c: CaseData, st: StepView, attempt: AttemptId, test: string, target: 'answer' | 'view'): InvTable | null {
  if (c.kind !== 'spotify') return null
  const rows = c.rows as Cell[][]
  const decisions = st.tr.lines.filter(l => l.suffix && !l.write)
  const pt = perturbation(c, test)
  if (!pt) return null
  const { col, after } = pt
  const orig: World = (i, j) => rows[i][j]
  const pert: World = (i, j) => (j === col ? after[i] : rows[i][j])
  const all = rows.map((_, i) => i)
  // what the replayed reads return: the groups V holds
  const base = all.filter(i => st.inView[String(rows[i][3])] || !Object.values(st.inView).some(Boolean))
  const run = (lines: TraceLine[], v: World) => lines.reduce((ids, l) => decide(c, l.code, ids, v), base)
  const changed = all.filter(i => after[i] !== rows[i][col])
  const pick = (first: number[]) => [...new Set([...first, ...changed, ...all])].slice(0, INV_ROWS)
  const rank = (list: number[], i: number) => (list.includes(i) ? `#${list.indexOf(i) + 1}` : '')
  const extra = [2].filter(j => j !== col)
  const head = COLS[c.kind]
  const row = (i: number, marks: InvRow['marks']): InvRow => ({ key: String(rows[i][0]), before: rows[i][col], after: after[i], cells: extra.map(j => rows[i][j]), marks })
  const common = { test, keyHead: head[0], attrHead: head[col], cols: extra.map(j => head[j]), total: c.total }

  if (target === 'view') {
    const replayed = st.tr.lines.slice(0, st.k).filter(l => l.suffix)
    const vO = run(replayed, orig), vP = run(replayed, pert), delta = dList(vO, vP)
    const kept = c.groups.filter(g => st.inView[g.lib]).reduce((a, g) => a + g.n, 0)
    return { ...common, target, marks: ['V'], delta,
      rows: pick([...vO, ...vP]).map(i => row(i, [[rank(vO, i), rank(vP, i)]])),
      sums: [{ label: `${replayed.map(l => decisionLabel(l.code)).join(', ')} · in V`, orig: nRows(vO.length), pert: nRows(vP.length), delta },
        { label: 'V after the guard', delta: null, note: nRows(kept) }] }
  }
  const oldO = run(decisions, orig), oldP = run(decisions, pert)
  // the attempt's top 6 EDM songs by plays, over the rows it has attributes for
  const mine = all.filter(i => (st.a1Reads[String(rows[i][3])] ?? 0) > 0 || (attempt === 'A2' && st.attrs && st.inView[String(rows[i][3])]))
  const top = (v: World) => mine.filter(i => v(i, 1) === 'EDM').sort((a, b) => Number(v(b, 2)) - Number(v(a, 2))).slice(0, 6)
  const ansO = top(orig), ansP = top(pert)
  const delta = dList(ansO, ansP)
  return { ...common, target, marks: [attempt, 'old'], delta,
    rows: pick(ansO).map(i => row(i, [[rank(ansO, i), rank(ansP, i)], [rank(oldO, i), rank(oldP, i)]])),
    sums: [{ label: `answer · ${attempt}`, orig: 'top-6', pert: 'top-6', delta },
      { label: 'old decision · not copied', orig: nRows(oldO.length), pert: nRows(oldP.length), delta: dList(oldO, oldP) }] }
}

/** the invariance table of the step shown: its answer test, or the guard on V (null: no test on this step) */
export function invOf(st: StepRun, c: CaseData, attempt: AttemptId, target: 'answer' | 'view' = 'answer'): InvTable | null {
  const rp = st.replay
  if (!st.focus || !rp) return null
  const test = target === 'view' ? rp.guard?.test : rp.invariance?.test
  return test ? invTable(c, { ...st, attrs: rp.view.attrs }, target === 'view' ? 'A1' : attempt, test, target) : null
}

/* ---------- routine steps: one short fragment; lightweight filtering commits them ---------- */

function simpleStep(spec: StepSpec, mode: Mode): StepCore {
  const sm = spec.simple!, g = sm.group, tr = sm.trace
  const writes = sm.writes ?? sm.student.filter(([, t]) => t === 'write').length
  const base = { asm: 'utility' as Assembly, asmIds: ['utility'] as Assembly[], tr, k: tr.best, groups: [g], writes, official: null, a1Right: null }
  const reads = { [g.lib]: g.n }, none = { [g.lib]: false }
  if (mode === 'off') return { ...base, clock: { a1: [0, spec.e], end: spec.e + 0.2 }, a1Code: code(sm.student), v: null, replay: null, a1Reads: reads, inView: none, waited: 0 }
  const line = tr.lines[tr.best - 1]
  const view: View = { rows: g.n, ok: true, calls: line.calls, attrs: true }
  if (mode === 'prompt') {
    // the student waits for V, then takes its rows from V instead of reading them
    const a1: [number, number] = [sm.p, sm.p + spec.eG]
    const w = writes ? ` · ${writes} write${writes > 1 ? 's' : ''}` : ''
    const onV = code(sm.student.map(([t, tone]): [string, Tone?] => tone === 'read' ? [t, 'view'] : tone === 'note' ? [`# ${nRows(g.n)} from V · 0 reads${w}`, 'note'] : [t, tone]))
    return { ...base, clock: { retrieve: 0, distill: 2, replay: [3, sm.p], a1, end: a1[1] + 0.2 }, a1Code: onV, v: view, replay: null, a1Reads: reads, inView: { [g.lib]: true }, waited: sm.p }
  }
  const a1Code = code(sm.student)
  const filter = filterOf(tr, spec)
  const suffix = tr.lines[tr.best] ?? line
  if (filter.pass) {
    // committed at once; the replay is canceled (V is never used)
    const end = spec.e + T_FILTER + T_COMMIT
    const clock: StepClock = { retrieve: 0, distill: 2, replay: [3, sm.p], a1: [0, spec.e], filter: spec.e + T_FILTER, cancel: sm.p > end ? end : undefined, end }
    const replay: ReplayResult = { view, suffix, filter, early: true, coverage: { text: '—', ok: null }, invariance: null, rollback: false, util: feedback(tr, 0, () => null) }
    return { ...base, clock, a1Code, v: view, replay, a1Reads: reads, inView: none, waited: 0 }
  }
  const gate = Math.max(spec.e + T_FILTER, sm.p) + T_CHECK
  const clock: StepClock = { retrieve: 0, distill: 2, replay: [3, sm.p], a1: [0, spec.e], filter: spec.e + T_FILTER, check: gate, end: gate + T_COMMIT }
  const replay: ReplayResult = { view, suffix, filter, early: false, coverage: { text: `${g.n}/${g.n}`, ok: true, read: g.n, of: g.n }, invariance: null, rollback: false,
    util: feedback(tr, tr.best, () => 0) }
  return { ...base, clock, a1Code, v: view, replay, a1Reads: reads, inView: { [g.lib]: true }, waited: r1(Math.max(0, sm.p - spec.e)) }
}

/* ---------- a whole run: steps back to back on one clock ---------- */

const PLAN: [number, number] = [0, 2]

/** `GPT 3 libraries .62→.65 · DeepSeek show_song .70→.71` */
export function utilText(st: StepRun): string {
  const u = st.replay?.util ?? []
  return st.tr.edges.map((e, i) => {
    const x = u[i]
    return x?.after !== undefined ? `${TEACHERS[e.by].short} ${e.label} ${dec(x.before)}→${dec(x.after)}` : null
  }).filter(Boolean).join(' · ')
}

/** why an attempt on V went wrong, from V alone */
function wrongOnV(v: View | null, fail = 'wrong'): string {
  return !v ? fail : !v.ok ? `old decision replayed · ${fail}` : !v.attrs ? `V ids only · ${fail}` : `V incomplete · ${fail}`
}

function buildRun(c: CaseData, s: RelayState, mode: Mode): ModeRun {
  let t = PLAN[1]
  const steps: StepRun[] = c.steps.map((spec, index) => {
    const core = spec.focus ? focusStep(c, spec, s, mode) : simpleStep(spec, mode)
    const attempts: AttemptId[] = core.replay?.a2 ? ['A1', 'A2'] : ['A1']
    const st: StepRun = { ...core, id: spec.id, title: spec.title, index, focus: !!spec.focus, mode, t0: t, ckptId: `C${index}`, checkpoint: spec.ckpt, undo: spec.undo, attempts, pass: spec.pass }
    t += core.clock.end
    return st
  })
  const focus = steps.find(st => st.focus)!
  const official = !!focus.official
  const misses = steps.filter(st => st.replay?.rollback).length
  const waited = r1(steps.reduce((a, st) => a + st.waited, 0))
  const rp = focus.replay
  // how a wrong focus step shows at the end: a wrong answer (Spotify) or the blocked DELETE (Chinook)
  const fail = c.kind === 'chinook' ? 'DELETE blocked' : 'wrong'
  // terse: shown at the end of each race row and in the task table tooltips
  const outcome = mode === 'off' ? c.offOutcome
    : mode === 'prompt' ? (official ? `waited ${waited}s` : wrongOnV(focus.v, fail))
    : !official ? (rp!.a2 ? (rp!.a2.attrs ? `redo on V · ${fail}` : `redo on V ids · ${fail}`) : `V incomplete · ${fail}`)
    : rp!.guard ? `guard dropped a replayed decision · ${misses} redo`
    : misses ? `${misses} redo · 0 re-reads`
    : waited ? `waited ${waited}s` : 'no redo'

  const events: LogEvent[] = []
  for (const st of steps) {
    const T = st.t0, ck = st.clock, spec = c.steps[st.index], r = st.replay
    if (mode !== 'replay') {
      const wrong = !official && st.index >= focus.index
      const detail = mode === 'prompt'
        ? (st.focus && !official ? wrongOnV(st.v, fail) : `waited ${r1(st.waited)}s for V`)
        : (wrong && spec.offNote) || 'no trace'
      events.push({ at: T + ck.end, step: st.id, title: `${st.id} · A1 committed · not validated`, detail, attempt: 'A1', verdict: 'DONE', ok: !wrong })
      continue
    }
    const f = r!.filter, fText = `call coverage ${f.hit}/${f.of} · model ${dec(f.model)}`
    if (r!.early) {
      events.push({ at: T + ck.end, step: st.id, title: `${st.id} · early commit`, detail: `${fText} · replay canceled`, attempt: 'A1', verdict: 'EARLY' })
      continue
    }
    events.push({ at: T + (ck.filter ?? ck.a1[1]), step: st.id, title: `${st.id} · escalated`, detail: `${fText} < ${dec(MODEL_PASS)}`, verdict: 'ESCALATE' })
    if (r!.guard && ck.guard) {
      events.push({ at: T + ck.guard[1], step: st.id, title: `${st.id} · guard dropped a replayed decision`, detail: `${r!.guard.test} → ${nRows(r!.guard.rows)} change · V ${r!.view.rows} rows`, verdict: 'GUARD' })
    }
    const gate = T + (ck.check ?? ck.end)
    if (r!.rollback && r!.a2 && ck.a2) {
      const w = r!.a2.writes ? ` · ${r!.a2.writes} write${r!.a2.writes > 1 ? 's' : ''}` : ''
      events.push({ at: gate, step: st.id, title: `${st.id} · A1 rejected`, detail: `read coverage ${r!.coverage.text} on V`, attempt: 'A1', verdict: 'REJECT' },
        { at: gate + T_UNDO, step: st.id, title: `${st.id} · rolled back to ${st.ckptId}`, detail: st.undo ?? 'write set discarded', verdict: 'RESTORE' },
        { at: T + ck.a2[0], step: st.id, title: `${st.id} · A2 redoes the step on V`, detail: `${r!.a2.rows} rows · 0 re-reads${w}`, attempt: 'A2', verdict: 'REPLAY' },
        { at: T + ck.end, step: st.id, title: `${st.id} · A2 committed`, detail: `read coverage ${r!.view.rows}/${r!.view.rows}${r!.invariance?.ok ? ' · invariance Δ 0' : ''}`, attempt: 'A2', verdict: 'ACCEPT' })
    } else {
      const detail = r!.coverage.ok ? `read coverage ${r!.coverage.text}${r!.invariance?.ok ? ' · invariance Δ 0' : ''}` : 'V empty'
      events.push({ at: gate, step: st.id, title: `${st.id} · A1 committed`, detail, attempt: 'A1', verdict: 'ACCEPT' })
    }
    const u = utilText(st)
    if (u) events.push({ at: T + ck.end, step: st.id, title: `${st.id} · utility updated`, detail: u, verdict: 'UTIL' })
  }
  events.push({ at: t, step: 'task', title: `Task done · Task checker ${official ? 'passed' : 'failed'}`, detail: outcome, verdict: 'END', ok: official })
  events.sort((a, b) => a.at - b.at)
  return { mode, plan: PLAN, steps, end: r1(t), official, outcome, waited, misses, events }
}

export function buildScenario(s: RelayState): Scenario {
  const c = CASES[s.caseId]
  const runs = { off: buildRun(c, s, 'off'), prompt: buildRun(c, s, 'prompt'), replay: buildRun(c, s, 'replay') }
  return { c, sp: c.kind === 'spotify', runs, end: Math.max(runs.off.end, runs.prompt.end, runs.replay.end) }
}

/** the step running at global time `now` (the first one before the run starts) */
export function stepAt(run: ModeRun, now: number): StepRun {
  let cur = run.steps[0]
  for (const st of run.steps) if (now >= st.t0) cur = st
  return cur
}

/** attempt shown at step-local time `lnow` (follows the run while ▶ Run plays) */
export function attemptAt(st: StepRun, lnow: number, follow: boolean, chosen: AttemptId): AttemptId {
  if (!follow) return st.attempts.includes(chosen) ? chosen : 'A1'
  return st.clock.a2 && lnow >= st.clock.a2[0] ? 'A2' : 'A1'
}

/** 0..1 progress of [from, to] at time `now` */
export function progress(now: number, [from, to]: [number, number]): number {
  return Math.max(0, Math.min(1, (now - from) / Math.max(0.001, to - from)))
}

/* ---- state transitions ---- */

export type RelayAction =
  | { type: 'SELECT_CELL'; caseId: CaseId; mode: Mode }
  | { type: 'SET_MODE'; mode: Mode }
  | { type: 'SET_STEP'; step: string; mode?: Mode }
  | { type: 'SET_ATTEMPT'; attempt: AttemptId }
  | { type: 'SET_ASM'; asm: Assembly }
  | { type: 'RESET' }

/** actions that change what runs (the clock restarts from 0); the rest only change the view */
export function changesRun(s: RelayState, a: RelayAction): boolean {
  if (a.type === 'SELECT_CELL') return a.caseId !== s.caseId
  if (a.type === 'SET_ASM') return a.asm !== asmOf(s)
  return a.type === 'RESET'
}

export function relayReducer(s: RelayState, a: RelayAction): RelayState {
  switch (a.type) {
    case 'SELECT_CELL':
      return a.caseId === s.caseId ? { ...s, mode: a.mode }
        : { ...s, caseId: a.caseId, mode: a.mode, step: focusId(a.caseId), asm: 'utility', attempt: 'A1' }
    case 'SET_MODE': return { ...s, mode: a.mode }
    case 'SET_STEP': return { ...s, step: a.step, mode: a.mode ?? s.mode, attempt: 'A1' }
    case 'SET_ATTEMPT': return { ...s, attempt: a.attempt }
    case 'SET_ASM': return { ...s, asm: a.asm, attempt: 'A1' }
    case 'RESET': return { ...s, asm: 'utility', attempt: 'A1' }
  }
}

export function isPristine(s: RelayState): boolean {
  return asmOf(s) === 'utility'
}

/* ---- shareable task and step selections ---- */

export function stateFromHash(hash: string): RelayState {
  const p = new URLSearchParams(hash.replace(/^#/, ''))
  const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const v = p.get(key) as T | null
    return v && allowed.includes(v) ? v : fallback
  }
  const caseId = pick<CaseId>('case', CASE_IDS, initialRelayState.caseId)
  const ids = CASES[caseId].steps.map(st => st.id)
  return {
    caseId,
    mode: pick<Mode>('mode', ['off', 'prompt', 'replay'], initialRelayState.mode),
    step: pick<string>('step', ids, focusId(caseId)),
    asm: pick<Assembly>('asm', asmIdsOf(caseId), 'utility'),
    attempt: pick<AttemptId>('attempt', ['A1', 'A2'], 'A1'),
  }
}

export function hashFromState(s: RelayState): string {
  const p = new URLSearchParams({ case: s.caseId, mode: s.mode, step: s.step })
  if (asmOf(s) !== 'utility') p.set('asm', s.asm)
  if (s.attempt !== 'A1') p.set('attempt', s.attempt)
  return '#' + p.toString()
}

/* ---------- Path Assembly (card 1): the candidate paths of a step and their scores ---------- */

/** a candidate path: one group of reads per transition (several reads entering the same state are unioned) */
export interface PathCand { hops: DagEdge[][]; rel: number; u: number; byAlpha: Record<'1' | '0.5', number>; chosen: boolean }

/** the reads of the fragment form the chosen path; each rival read replaces the group of its transition */
export function pathsOf(tr: TraceData): PathCand[] {
  const reads = tr.edges.filter(e => e.type === 'read')
  const keys = [...new Set(reads.map(e => `${e.from}>${e.to}`))]
  const key = (e: DagEdge) => `${e.from}>${e.to}`
  const options = keys.map(k => [reads.filter(e => key(e) === k), ...(tr.rivals ?? []).filter(e => key(e) === k).map(e => [e]),
    ...(tr.rivalHops ?? []).filter(h => key(h[0]) === k)])
  const combos = options.reduce<DagEdge[][][]>((acc, opts) => acc.flatMap(p => opts.map(o => [...p, o])), [[]])
  return combos.map((hops, i) => {
    const all = hops.flat(), mean = (f: (e: DagEdge) => number) => all.reduce((a, e) => a + f(e), 0) / all.length
    const rel = mean(e => e.rel ?? 0), u = mean(e => e.u ?? 0)
    return { hops, rel, u, byAlpha: { '1': rel, '0.5': 0.5 * rel + 0.5 * u }, chosen: i === 0 }
  })
}
