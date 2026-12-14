/* Each demo skill combines a template with evidence from its simulated run.
   The exported files link reusable checks to the committed steps and teacher reads. */
import { CASES, GRAPHS, STUDENT, TEACHERS, type CaseId, type DagEdge, type GraphTrace, type TeacherId, type TraceLine } from './cases'
import { buildScenario, dec, initialRelayState, type CodeLine, type ModeRun, type StepRun } from './scenario'

/** a slot of the skill and the value it had in the run (struck on the page) */
export interface Param { slot: string; was: string }
/** kind: the teacher's own decision (kept only as a test), its write, its answer, or a literal of its task (relaxed) */
export type LeftKind = 'decision' | 'write' | 'answer' | 'relaxed'
export interface SkillStep {
  title: string
  expr: string
  md: string
  /** the step of the run it comes from */
  step: string
  /** it replays these read transitions (teacher fragments) ... */
  reads?: string[]
  /** ... or it is these lines of the code the step committed */
  code?: [number, number]
  /** what of the fragments is not carried over, shown with this line */
  left?: LeftKind[]
  /** the script that does it */
  file?: string
}
export type CheckKind = 'coverage' | 'invariance' | 'refs'
export interface SkillCheck { id: string; kind: CheckKind; name: string; expr: string; step: string; md: string; file?: string }
export interface Skill {
  id: string
  caseId: CaseId
  /** what it does (shown on the page) and when to use it: together the SKILL.md description */
  desc: string
  when: string
  /** SKILL.md `compatibility` */
  env: string
  params: Param[]
  /** values of the run as they appear in its code, and the slot (or derived value) each one became */
  subs: [string, string][]
  /** steps of the run the skill keeps, and the ones it leaves out (with why) */
  kept: string[]
  keptWhy: string
  out: string[]
  outWhy: string
  steps: SkillStep[]
  /** the line open when the page opens */
  open: number
  checks: SkillCheck[]
  /** scripts/: path → code (no literals of the run either) */
  scripts: Record<string, string>
}

const COLLECT = `"""Every song of the user's song, album and playlist libraries, with its attributes.

The reads replayed into V: the three libraries from GPT-6-luna (AppWorld 27e1026_3) and
show_song from DeepSeek V4.1 Flash (AppWorld 82e2fac_3), without the sort of their own task.
"""

def get_all_pages(api, token, **kwargs):
    results, page_index = [], 0
    while page := api(access_token=token, page_index=page_index, page_limit=20, **kwargs):
        results.extend(page)
        page_index += 1
    return results

def collect_rows(spotify, token):
    songs = get_all_pages(spotify.show_song_library, token)
    albums = get_all_pages(spotify.show_album_library, token)
    playlists = get_all_pages(spotify.show_playlist_library, token)
    song_ids = {song["song_id"] for song in songs}
    for album in albums:
        song_ids.update(album.get("song_ids", []))
    for playlist in playlists:
        song_ids.update(playlist.get("song_ids", []))
    return [spotify.show_song(song_id=song_id) for song_id in sorted(song_ids)]
`

const CHECK = `"""The checks of the step, from its validation on V (the reads replayed on the checkpoint)."""
import random

def read_coverage(rows_read, view):
    """every song of V was read, from all three libraries; returns the ones missed"""
    missed = {row["song_id"] for row in view} - {row["song_id"] for row in rows_read}
    return not missed, missed

def invariance(rank, rows, attr="release_date"):
    """an attribute the task never names must not change the answer"""
    values = [row[attr] for row in rows]
    random.shuffle(values)
    shuffled = [{**row, attr: value} for row, value in zip(rows, values)]
    return rank(rows) == rank(shuffled)
`

const FIND_REFS = `-- Rows that reference the employee :target (run it before the hand-over and again before DELETE).
-- The reads replayed into V, relaxed: Employee from Qwen3.5-122B update_employee_info,
-- Customer from Qwen3.5-122B customer_data_migration_basic.
SELECT 'Employee' AS tbl, "EmployeeId" AS id, 'ReportsTo' AS col FROM "Employee" WHERE "ReportsTo" = :target
UNION ALL
SELECT 'Customer', "CustomerId", 'SupportRepId' FROM "Customer" WHERE "SupportRepId" = :target;
`

const HAND_OVER = `-- Move every reference to the employee :target to its manager.
UPDATE "Employee" SET "ReportsTo" = (SELECT "ReportsTo" FROM "Employee" WHERE "EmployeeId" = :target)
  WHERE "ReportsTo" = :target;
UPDATE "Customer" SET "SupportRepId" = (SELECT "ReportsTo" FROM "Employee" WHERE "EmployeeId" = :target)
  WHERE "SupportRepId" = :target;
`

export const SKILLS: Skill[] = [
  {
    id: 'rank-across-libraries',
    caseId: 'spotify',
    desc: "Rank the songs of all of a user's Spotify libraries by a metric and save the top k as a playlist.",
    when: 'Use when a task asks for the most or least played or liked songs across the song, album and playlist libraries.',
    env: 'AppWorld · Spotify API',
    params: [{ slot: 'genre', was: '"EDM"' }, { slot: 'k', was: '6' }, { slot: 'metric', was: 'plays' }, { slot: 'name', was: '"EDM Top 6"' }],
    subs: [['"EDM Top 6"', 'name'], ["'EDM'", 'genre'], ['plays', 'metric'], ['6', 'k']],
    kept: ['S2'], keptWhy: 'caught, redone on V', out: ['S1', 'S3', 'S4'], outWhy: 'single calls', open: 2,
    steps: [
      { step: 'S2', title: 'List every library', expr: 'song ∪ album ∪ playlist library', reads: ['3 libraries'], file: 'scripts/collect_rows.py',
        md: 'Run `scripts/collect_rows.py`: it pages through `show_song_library`, `show_album_library` and `show_playlist_library` and unions the song ids.' },
      { step: 'S2', title: 'Read every song', expr: 'show_song(id) for id in ids', reads: ['show_song'], file: 'scripts/collect_rows.py',
        md: 'The same script reads every id with `show_song`.' },
      { step: 'S2', title: 'Filter and rank', expr: 'genre = <genre> → top <k> by <metric>', code: [0, 3], left: ['decision'],
        md: 'Keep genre <genre>, rank by <metric> and take the top <k>.' },
      { step: 'S2', title: 'Save as a playlist', expr: 'create_playlist(<name>) → add_song_to_playlist', code: [3, 5],
        md: 'Create the playlist <name> with `create_playlist` and add the songs with `add_song_to_playlist`.' },
    ],
    checks: [
      { id: 'coverage', kind: 'coverage', name: 'Read coverage', expr: 'song ∪ album ∪ playlist read before ranking', step: 'S2', file: 'scripts/check.py',
        md: 'Before ranking, rows of all three libraries were read (`read_coverage` in `scripts/check.py`).' },
      { id: 'invariance', kind: 'invariance', name: 'Invariance', expr: 'permute(release_date) → same top <k>', step: 'S2', file: 'scripts/check.py',
        md: 'Shuffling release_date leaves the top <k> unchanged (`invariance` in `scripts/check.py`).' },
    ],
    scripts: { 'scripts/collect_rows.py': COLLECT, 'scripts/check.py': CHECK },
  },
  {
    id: 'reassign-fk-before-delete',
    caseId: 'chinook',
    desc: 'Delete an employee that other rows reference: move every reference to it to its manager first.',
    when: 'Use when deleting a row with incoming foreign keys, here Employee.ReportsTo and Customer.SupportRepId.',
    env: 'PostgreSQL · Chinook schema',
    params: [{ slot: 'target', was: '7 · Robert King' }],
    subs: [['7', 'target'], ['6', 'mgr']],
    kept: ['S6', 'S7'], keptWhy: 'caught, redone + its delete', out: ['S1', 'S2', 'S3', 'S4', 'S5'], outWhy: 'other subtasks of this task', open: 2,
    steps: [
      { step: 'S6', title: 'Find the manager', expr: 'mgr = ReportsTo(<target>)', code: [1, 2],
        md: 'Read the manager mgr of <target>: its `ReportsTo`.' },
      { step: 'S6', title: 'Find every reference', expr: 'Employee.ReportsTo ∪ Customer.SupportRepId = <target>', reads: ['Employee', 'Customer'], left: ['write'],
        file: 'scripts/find_refs.sql', md: 'Run `scripts/find_refs.sql`: the rows of Employee and Customer that reference <target>.' },
      { step: 'S6', title: 'Move them to mgr', expr: 'UPDATE … SET ref = mgr WHERE ref = <target>', code: [2, 6], file: 'scripts/hand_over.sql',
        md: 'Run `scripts/hand_over.sql`: both columns move from <target> to mgr.' },
      { step: 'S7', title: 'Delete the employee', expr: 'DELETE FROM Employee WHERE id = <target>', code: [0, 3],
        md: 'Once `scripts/find_refs.sql` returns no row, delete <target> from Employee.' },
    ],
    checks: [
      { id: 'coverage', kind: 'coverage', name: 'Read coverage', expr: 'Employee ∪ Customer read before the hand-over', step: 'S6',
        md: 'Before the hand-over, rows of both Employee and Customer were read.' },
      { id: 'refs', kind: 'refs', name: 'No references left', expr: 'refs(<target>) = 0 before DELETE', step: 'S6', file: 'scripts/find_refs.sql',
        md: '`scripts/find_refs.sql` returns no row before DELETE.' },
    ],
    scripts: { 'scripts/find_refs.sql': FIND_REFS, 'scripts/hand_over.sql': HAND_OVER },
  },
]

export const skillOf = (caseId: CaseId): Skill => SKILLS.find(s => s.caseId === caseId)!

/* ---------- the run a skill comes from: TraceRace on the default setup ---------- */

const runs: Partial<Record<CaseId, ModeRun>> = {}
export function sourceRun(caseId: CaseId): ModeRun {
  return runs[caseId] ??= buildScenario({ ...initialRelayState, caseId, step: CASES[caseId].steps.find(s => s.focus)!.id }).runs.replay
}
export function stepRun(caseId: CaseId, step: string): StepRun {
  return sourceRun(caseId).steps.find(s => s.id === step)!
}

/* ---------- no literals: none of the run's values is in the instructions, checks or scripts ---------- */

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** the run's values (params, unquoted too) found in the description, steps, checks and scripts; 0 on the page */
export function literalsIn(sk: Skill): string[] {
  const text = [sk.desc, sk.when, ...sk.steps.flatMap(s => [s.title, s.expr, s.md]), ...sk.checks.flatMap(c => [c.name, c.expr, c.md]), ...Object.values(sk.scripts)].join('\n')
  const values = new Set(sk.subs.map(([v]) => v).concat(sk.params.flatMap(p => p.was.split(/\s*(?:,|·|→)\s*/))).map(v => v.replace(/^["']|["']$/g, '').trim()).filter(Boolean))
  // a value counts only on its own: not inside a number (.65) or a hyphenated name (GPT-6-luna)
  return [...values].filter(v => new RegExp(`(?<![\\w.-])${esc(v)}(?![\\w-])`).test(text))
}

/* ---------- code with the run's values struck and their slots ---------- */

export type Piece = string | { was: string; slot: string }
/** split a line of the run's code at the values the skill replaced by slots */
export function strike(sk: Skill, text: string): Piece[] {
  const subs = [...sk.subs].sort((a, b) => b[0].length - a[0].length)
  const re = new RegExp(`(?<![\\w])(?:${subs.map(([v]) => esc(v)).join('|')})(?![\\w])`, 'g')
  const out: Piece[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    if (m.index! > at) out.push(text.slice(at, m.index))
    out.push({ was: m[0], slot: subs.find(([v]) => v === m[0])![1] })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

/* ---------- where a line of the skill comes from ---------- */

export interface Frag {
  trace: GraphTrace | undefined
  by: TeacherId
  /** the read transition the fragment gave V, its utility before the step and after the run's feedback */
  read: string
  u: number | undefined
  after: number | undefined
  /** the fragment's code that was replayed; the source task's literals in it are relaxed (struck) */
  lines: TraceLine[]
}
export interface Left { code: string; kind: LeftKind; by: TeacherId }

/** the teacher fragments behind V: one per read transition, with the code lines it replayed */
export function fragsOf(caseId: CaseId, st: StepRun): Frag[] {
  const reads = st.tr.edges.map((e, i) => ({ e, i })).filter(x => x.e.type === 'read')
  const owner = (l: TraceLine, i: number): DagEdge | undefined => reads.map(x => x.e).filter(e => e.by === l.by && (e.line ?? 0) >= i).sort((a, b) => (a.line ?? 0) - (b.line ?? 0))[0]
  return reads.map(({ e, i }) => ({
    trace: GRAPHS[caseId].traces.find(t => t.id === e.src), by: e.by, read: e.label, u: e.u, after: st.replay?.util[i]?.after,
    lines: st.tr.lines.filter((l, j) => !l.suffix && owner(l, j) === e),
  }))
}

/** what of the teacher fragments the skill does not carry: their own decisions, writes and answers,
    and the literals of their tasks (relaxed) */
export function leftOf(st: StepRun): Left[] {
  const out: Left[] = st.tr.lines.filter(l => l.suffix).map(l => ({ code: l.code, by: l.by, kind: l.test ? 'decision' : l.write ? 'write' : 'answer' }))
  for (const l of st.tr.lines) if (l.relaxed && !l.suffix) out.push({ code: l.relaxed.replace(/^,\s*/, ''), by: l.by, kind: 'relaxed' })
  return out
}

/** the code the step committed: A1 (early commit) or the redo A2, without comments */
export function committedCode(st: StepRun): CodeLine[] {
  const lines = st.replay?.a2?.code ?? st.a1Code
  return lines.filter(l => l.tone !== 'note').map(l => ({ ...l, text: l.text.replace(/\s+#.*$/, '') }))
}

/** rows of V that still reference the employee to delete (Chinook): what the refs check counts */
export function refRows(caseId: CaseId): { table: string; id: number; ref: string }[] {
  const c = CASES[caseId]
  if (c.kind !== 'chinook') return []
  return c.rows.filter(([, , , ref]) => /\b7$/.test(ref)).map(([table, id, , ref]) => ({ table, id, ref }))
}

export const uText = (f: Frag) => f.u === undefined ? '' : f.after !== undefined ? `U ${dec(f.u)} → ${dec(f.after)}` : `U ${dec(f.u)}`

/* ---------- the skill directory ---------- */

export interface SkillFile { path: string; text: string }

function skillMd(sk: Skill): string {
  const run = sourceRun(sk.caseId)
  const steps = sk.steps.map((s, i) => `${i + 1}. **${s.title}.** ${s.md}`).join('\n')
  const checks = sk.checks.map(c => `- **${c.name}.** ${c.md}`).join('\n')
  return `---
name: ${sk.id}
description: ${sk.desc} ${sk.when}
compatibility: ${sk.env}
metadata:
  params: "${sk.params.map(p => p.slot).join(', ')}"
  source: "TraceRace run, ${sk.kept.join(' and ')} · ${run.end.toFixed(1)} s · Task checker ${run.official ? 'passed' : 'failed'}"
---

## Steps
${steps}

## Checks
${checks}

Where each line comes from: \`references/provenance.md\`. The run it was distilled from, step by step:
\`references/trajectory.jsonl\`.
`
}

function provenanceMd(sk: Skill): string {
  const run = sourceRun(sk.caseId)
  const rows = sk.steps.map((s, i) => {
    const st = stepRun(sk.caseId, s.step), r = st.replay
    const from = s.reads ? fragsOf(sk.caseId, st).filter(f => s.reads!.includes(f.read))
      .map(f => `${TEACHERS[f.by].name} · ${f.trace?.task ?? ''} · read ${f.read} · ${uText(f)}`).join('; ')
      : r?.rollback ? `${st.id} · redo A2 on V, committed (A1 read ${r.coverage.read} / ${r.coverage.of} rows, rolled back)` : `${st.id} · A1, committed early`
    return `| ${i + 1} ${s.title} | ${from} |`
  }).join('\n')
  const left = [...new Set(sk.steps.flatMap(s => {
    const st = stepRun(sk.caseId, s.step)
    return leftOf(st).filter(l => s.left?.includes(l.kind)).map(l => `- \`${l.code}\`: ${TEACHERS[l.by].name}'s ${l.kind === 'decision' ? 'own decision, kept only as a test' : l.kind === 'write' ? 'write, never replayed' : l.kind === 'relaxed' ? 'literal, relaxed' : 'answer, not copied'}`)
  }))].join('\n')
  return `# Provenance of ${sk.id}

Distilled from the TraceRace run (${run.end.toFixed(1)} s, ${run.misses} redo, Task checker ${run.official ? 'passed' : 'failed'}):
${sk.kept.join(' and ')} (${sk.keptWhy}). Left out: ${sk.out.join(', ')} (${sk.outWhy}).

| Step | From |
|---|---|
${rows}

Not carried over:
${left}
`
}

/* ---------- the run as one trajectory: what the student did, what the teachers' reads gave V ---------- */

/** the calls of an attempt, one per statement: an indented line continues the one above it */
const calls = (lines: CodeLine[]) => lines.filter(l => l.tone !== 'note').reduce<string[]>((out, l) => {
  const t = l.text.replace(/\s+#.*$/, '')
  if (/^\s/.test(t) && out.length) out[out.length - 1] += ' ' + t.trim()
  else if (t.trim()) out.push(t.trim())
  return out
}, [])
const noteOf = (lines: CodeLine[]) => lines.find(l => l.tone === 'note')?.text.replace(/^#\s*/, '')

/** one record per attempt (and one for the reads replayed into V) of every step of the run, in order;
    a caught step gives the rejected attempt, the reads, and the redo, all at the same checkpoint */
export function trajectoryOf(caseId: CaseId): Record<string, unknown>[] {
  const run = sourceRun(caseId), out: Record<string, unknown>[] = []
  for (const st of run.steps) {
    const r = st.replay, at = { step: st.id, title: st.title, state: `C${st.index}` }
    if (r?.rollback && r.a2) {
      out.push({ ...at, attempt: 'A1', actor: STUDENT.name, tool_calls: calls(st.a1Code), observation: noteOf(st.a1Code),
        verdict: `rejected: read coverage ${r.coverage.read}/${r.coverage.of} on V; rolled back to ${st.ckptId}` })
      out.push({ ...at, replay: 'V', reads: fragsOf(caseId, st).flatMap(f => f.lines.map(l => ({ teacher: TEACHERS[f.by].name, trace: f.trace?.task ?? '',
        call: l.relaxed ? l.code.replace(l.relaxed, '') : l.code }))), observation: `V: ${r.view.rows} rows` })
      out.push({ ...at, attempt: 'A2', actor: STUDENT.name, tool_calls: calls(r.a2.code), observation: noteOf(r.a2.code),
        verdict: `committed: read coverage ${r.view.rows}/${r.view.rows}${r.invariance?.ok ? `, ${r.invariance.test} unchanged` : ''}` })
    } else {
      out.push({ ...at, attempt: 'A1', actor: STUDENT.name, tool_calls: calls(st.a1Code), observation: noteOf(st.a1Code),
        verdict: r?.early ? `committed early: lightweight filtering ${r.filter.hit}/${r.filter.of} calls, confidence ${dec(r.filter.model)}` : `committed: read coverage ${r?.coverage.text}` })
    }
  }
  out.push({ task: CASES[caseId].task, seconds: run.end, task_checker: run.official ? 'passed' : 'failed' })
  return out
}

export function filesOf(sk: Skill): SkillFile[] {
  return [{ path: 'SKILL.md', text: skillMd(sk) }, ...Object.entries(sk.scripts).map(([path, text]) => ({ path, text })),
    { path: 'references/provenance.md', text: provenanceMd(sk) },
    { path: 'references/trajectory.jsonl', text: trajectoryOf(sk.caseId).map(o => JSON.stringify(o)).join('\n') + '\n' }]
}

/* ---------- Download: the directory as a .zip (stored, no compression) ---------- */

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

export function zipOf(sk: Skill): Blob {
  const enc = new TextEncoder(), parts: Uint8Array<ArrayBuffer>[] = [], dir: Uint8Array<ArrayBuffer>[] = []
  let off = 0
  for (const f of filesOf(sk)) {
    const name = enc.encode(`${sk.id}/${f.path}`) as Uint8Array<ArrayBuffer>, data = enc.encode(f.text) as Uint8Array<ArrayBuffer>, crc = crc32(data)
    const head = new Uint8Array(30 + name.length), h = new DataView(head.buffer)
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true)
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true)
    head.set(name, 30)
    const cen = new Uint8Array(46 + name.length), c = new DataView(cen.buffer)
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true)
    c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true)
    cen.set(name, 46)
    parts.push(head, data); dir.push(cen)
    off += head.length + data.length
  }
  const size = dir.reduce((a, d) => a + d.length, 0), end = new Uint8Array(22), e = new DataView(end.buffer)
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, dir.length, true); e.setUint16(10, dir.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true)
  return new Blob([...parts, ...dir, end], { type: 'application/zip' })
}
