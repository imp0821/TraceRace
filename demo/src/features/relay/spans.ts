/* Divide each simulated phase into timeline spans by weighting its call groups. */

import type { CodeLine, StepRun } from './scenario'

export type SpanKind = 'read' | 'compute' | 'write' | 'view'
export interface Span {
  kind: SpanKind
  from: number
  to: number
  /** API name as drawn (e.g. `album library`, `show_song`, `UPDATE Customer`) and a shorter form */
  label: string
  short: string
  tip: string
  /** replay: rows V holds once this read is done, and the calls the read makes */
  rows?: number
  calls?: number
}

const SHORT: Record<string, string> = {
  search_contacts: 'search', show_playlist: 'playlist', create_playlist: 'create', add_song_to_playlist: 'add songs',
  send_text_message: 'text', create_note: 'note', show_song: 'show_song',
}
/** helpers that are not API calls */
const LOCAL = new Set(['pages', 'sql', 'filter', 'sorted', 'titles', 'len', 'list'])

function nameOf(code: string, kind: SpanKind): { label: string; short: string } {
  if (kind === 'compute') return { label: 'compute', short: '' }
  if (kind === 'view') return { label: 'rows from V', short: 'V' }
  const lib = code.match(/pages\(show_(\w+?)_library\)/)
  if (lib) return { label: `${lib[1]} library`, short: lib[1] }
  const table = code.match(/(?:FROM|INTO|UPDATE)\s+"?(\w+)"?/i)?.[1] ?? code.match(/sql\(\s*"?(\w+)"?\s*,/)?.[1] ?? code.match(/get_object_details\("(\w+)"\)/)?.[1]
  // SQL: the statement and its table; the short form is the table
  if (/get_object_details/.test(code)) return { label: `schema ${table ?? ''}`.trim(), short: 'schema' }
  const verb = code.match(/\b(UPDATE|INSERT|DELETE)\b/)?.[1]
  if (verb) return { label: `${verb} ${table ?? ''}`.trim(), short: table ?? verb }
  if (/\bsql\(/.test(code)) return { label: `SELECT ${table ?? ''}`.trim(), short: table ?? 'SELECT' }
  const fn = [...code.matchAll(/(\w+)\(/g)].map(m => m[1]).find(f => !LOCAL.has(f))
  return fn ? { label: fn, short: SHORT[fn] ?? fn } : { label: kind, short: '' }
}

const loop = (code: string) => /\bfor\b|\[/.test(code)
const WEIGHT: Record<SpanKind, (code: string) => number> = {
  read: c => (loop(c) ? 2.4 : 1.5), write: c => (loop(c) ? 1.6 : 1.2), compute: () => 0.5, view: () => 0.6,
}
const VERB: Record<SpanKind, string> = { read: 'read', write: 'write', compute: 'compute', view: 'read from V' }

/** an attempt's calls, from its code: continuation lines and consecutive computations form one span,
    and so do consecutive writes (labelled `7 writes` from the attempt's note when there are several) */
export function attemptSpans(lines: CodeLine[], [a, b]: [number, number], privateWrites = false): Span[] {
  const groups: { kind: SpanKind; code: string[]; statements: number }[] = []
  for (const l of lines) {
    if (l.tone === 'note') continue
    const kind: SpanKind = l.tone === 'read' ? 'read' : l.tone === 'write' ? 'write' : l.tone === 'view' ? 'view' : 'compute'
    const prev = groups[groups.length - 1], cont = /^\s/.test(l.text)
    if (prev && prev.kind === kind && (cont || kind === 'compute' || kind === 'write')) { prev.code.push(l.text); if (!cont) prev.statements++ }
    else groups.push({ kind, code: [l.text], statements: 1 })
  }
  const nWrites = Number(lines.find(l => l.tone === 'note')?.text.match(/(\d+) (?:private |buffered )?writes?/)?.[1] ?? 0)
  const ws = groups.map(g => WEIGHT[g.kind](g.code.join(' '))), total = ws.reduce((x, y) => x + y, 0) || 1
  let t = a
  return groups.map((g, i) => {
    const d = (b - a) * ws[i] / total, code = g.code.join('\n')
    const tip = `${VERB[g.kind]}${g.kind === 'write' && privateWrites ? ' · buffered until the step commits' : ''}\n${code}`
    const name = g.kind === 'write' && g.statements > 1 && nWrites > 1 ? { label: `${nWrites} writes`, short: 'writes' } : nameOf(code, g.kind)
    const s: Span = { kind: g.kind, from: t, to: t + d, ...name, tip }
    t += d
    return s
  })
}

/** the reads the replay runs on the checkpoint (lines above the boundary that make calls), each with the rows of V after it */
export function replaySpans(st: StepRun): Span[] {
  const r = st.clock.replay
  if (!r) return []
  let prev = 0
  const reads = st.tr.lines.slice(0, st.k).flatMap(l => {
    const n = (l.calls ?? 0) - prev
    prev = l.calls ?? prev
    return n > 0 ? [{ l, n }] : []
  })
  const ws = reads.map(({ l }) => (loop(l.code) ? 1.3 : 1)), total = ws.reduce((x, y) => x + y, 0) || 1
  let t = r[0]
  return reads.map(({ l, n }, i) => {
    const d = (r[1] - r[0]) * ws[i] / total
    const s: Span = { kind: 'read', from: t, to: t + d, ...nameOf(l.code, 'read'), rows: l.view, calls: n,
      tip: `replayed read · ${n} call${n > 1 ? 's' : ''} · V ${l.view} row${l.view === 1 ? '' : 's'}\n${l.code}` }
    t += d
    return s
  })
}

/** the call running at time t (null between calls); computations read as `computing` */
export function callAt(spans: Span[], t: number): string | null {
  const s = spans.find(x => t >= x.from && t < x.to)
  return !s ? null : s.kind === 'compute' ? 'computing' : s.label
}
