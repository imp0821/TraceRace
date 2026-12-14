/* The state transition graph of an environment, merged from the imported
   traces (Trace Graph page). Pure functions: the page draws what they return. */

import { isGroup, type DagEdge, type EnvGraph, type GraphTrace, type TeacherId, type Transition } from './cases'
import type { Scenario } from './scenario'

/** a transition placed in the graph, with the trace it came from */
export interface GEdge extends Transition { id: string; trace: string; by: TeacherId }

export interface BuiltGraph {
  /** states reached by the imported traces */
  states: Set<string>
  reads: GEdge[]
  /** decisions and writes, hanging on their state */
  sides: GEdge[]
  /** states that reads of two or more teachers lead into */
  shared: Set<string>
}

export const transId = (trace: string, t: Transition) => `${trace}:${t.kind}:${t.label}`
export const groupsOf = (tr: GraphTrace) => tr.items.filter(isGroup)
/** transitions a trace yields (its answer is not one) */
export const transOf = (tr: GraphTrace) => groupsOf(tr).flatMap(g => g.out).filter(t => t.kind !== 'answer')

export function buildGraph(env: EnvGraph, ids: string[]): BuiltGraph {
  const reads: GEdge[] = [], sides: GEdge[] = [], states = new Set<string>()
  for (const tr of env.traces) {
    if (!ids.includes(tr.id)) continue
    for (const t of transOf(tr)) {
      const e: GEdge = { ...t, id: transId(tr.id, t), trace: tr.id, by: tr.by }
      if (t.kind === 'read') { reads.push(e); states.add(t.from!); states.add(t.to!) }
      else { sides.push(e); states.add(t.at!) }
    }
  }
  const into = new Map<string, Set<TeacherId>>()
  for (const e of reads) into.set(e.to!, (into.get(e.to!) ?? new Set()).add(e.by))
  const shared = new Set([...into].filter(([, by]) => by.size > 1).map(([id]) => id))
  return { states, reads, sides, shared }
}

/** the edges as drawn: reads between the same two states with the same name form one bundle (each run's
    strand keeps its own U); decisions and writes of the same name on a state form one pill */
export interface Bundle { key: string; from: string; to: string; label: string; strands: GEdge[] }
export interface PillBundle { key: string; at: string; kind: Transition['kind']; label: string; strands: GEdge[] }
export function bundlesOf(g: BuiltGraph): { reads: Bundle[]; pills: PillBundle[] } {
  const reads = new Map<string, Bundle>(), pills = new Map<string, PillBundle>()
  for (const e of g.reads) {
    const key = `${e.from}>${e.to}:${e.label}`
    if (!reads.has(key)) reads.set(key, { key, from: e.from!, to: e.to!, label: e.label, strands: [] })
    reads.get(key)!.strands.push(e)
  }
  for (const e of g.sides) {
    const key = `${e.at}:${e.kind}:${e.label}`
    if (!pills.has(key)) pills.set(key, { key, at: e.at!, kind: e.kind, label: e.label, strands: [] })
    pills.get(key)!.strands.push(e)
  }
  return { reads: [...reads.values()], pills: [...pills.values()] }
}

/** `5 traces · 156 calls → 8 states · 11 reads · 2 shared states` as numbers */
export function statsOf(env: EnvGraph, g: BuiltGraph, ids: string[]) {
  const calls = env.traces.filter(t => ids.includes(t.id)).reduce((a, t) => a + t.calls, 0)
  return { traces: ids.length, calls, states: g.states.size, reads: g.reads.length, shared: g.shared.size }
}

export const traceById = (env: EnvGraph, id: string | null): GraphTrace | undefined => env.traces.find(t => t.id === id)

/** the actions whose reads land on a state, one per run (hover card of a node) */
export function landings(env: EnvGraph, ids: string[], state: string): { by: TeacherId; code: string }[] {
  const out: { by: TeacherId; code: string }[] = []
  for (const tr of env.traces) {
    if (!ids.includes(tr.id)) continue
    const g = groupsOf(tr).find(x => x.out.some(t => t.kind === 'read' && t.to === state))
    if (g) out.push({ by: tr.by, code: g.lines[g.lines.length - 1].code })
  }
  return out
}

/** the path a step of the task picked, laid over the graph (from the Execution page) */
export interface PathView {
  step: string
  from: string
  to: string[]
  /** read edges on the picked path, the other candidates of the step, and the states the path touches */
  chosen: Set<string>
  rivals: Set<string>
  nodes: Set<string>
  /** the trace of the first read on the path (selected in the Trace Store) */
  pick: string
  /** the ranking used, e.g. Relevance + Utility */
  ranking: string
}

export function pathOf(env: EnvGraph, g: BuiltGraph, sc: Scenario, step: string): PathView | null {
  const r = env.steps[step], st = sc.runs.replay.steps.find(s => s.id === step)
  if (!r || !st) return null
  const find = (by: TeacherId, label: string, src?: string) => g.reads.find(e => e.by === by && e.label === label && (!src || e.trace === src))
  const strandsOf = (e: DagEdge) => (e.graph ?? [e.label]).map(l => find(e.by, l, e.src)).filter((x): x is GEdge => !!x)
  const chosen = st.tr.edges.filter(e => e.type === 'read').flatMap(strandsOf)
  // a fragment's path starts at the step's start state: add the reads of the same trace that lead to it (e.g. a table's schema)
  for (let i = 0; i < chosen.length; i++) {
    const e = chosen[i]
    if (e.from === r.from || chosen.some(x => x.to === e.from)) continue
    const lead = g.reads.find(x => x.trace === e.trace && x.to === e.from)
    if (lead && !chosen.includes(lead)) chosen.push(lead)
  }
  const nodes = new Set([r.from, ...r.to, ...chosen.flatMap(e => [e.from!, e.to!])])
  // the other candidates of the step: reads of the same name that lead into a state of the path
  const rivals = g.reads.filter(e => r.cands.some(c => c.label === e.label) && nodes.has(e.to!) && !chosen.includes(e))
  return {
    step, from: r.from, to: r.to, chosen: new Set(chosen.map(e => e.id)), rivals: new Set(rivals.map(e => e.id)), nodes,
    pick: chosen[0]?.trace ?? env.pick,
    ranking: st.focus ? st.tr.label : 'Relevance + Utility',
  }
}

/** utility of the read edges after the run on the Execution page (only once it has run to the end) */
export function updatedU(g: BuiltGraph, sc: Scenario): Map<string, number> {
  const out = new Map<string, number>()
  for (const st of sc.runs.replay.steps) {
    if (st.tr.alpha >= 1) continue
    st.tr.edges.forEach((e, i) => {
      const after = st.replay?.util[i]?.after
      if (e.type !== 'read' || after === undefined) return
      for (const label of e.graph ?? [e.label]) {
        const ge = g.reads.find(x => x.by === e.by && x.label === label && (!e.src || x.trace === e.src))
        if (ge) out.set(ge.id, after)
      }
    })
  }
  return out
}
