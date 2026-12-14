/* The Spotify example expands AppWorld ranking task 50e1ac9_2 into a playlist workflow.
   Its library counts and top four play counts come from the task. Other song details
   and playlist actions illustrate how validation can catch missing records.
   The Chinook example adapts MCPMark's employee hierarchy task with a simulated
   customer reassignment. Both examples use recorded teacher reads. Student actions,
   timing, ranking scores, validation results and utility updates are simulated. */

export type CaseId = 'spotify' | 'chinook'
export type Mode = 'off' | 'prompt' | 'replay'
export type TeacherId = 'gpt' | 'ds' | 'qwen'
/** how the focus step ranks candidate reads: Eq. 1 with α = 0.5 (default) or α = 1 */
export type Assembly = 'utility' | 'relevance'

export const CASE_IDS: CaseId[] = ['spotify', 'chinook']
export const ASSEMBLIES: Assembly[] = ['utility', 'relevance']

/** the internal id 'prompt' is kept for the URL hash; it is Sequential Retrieval */
export const MODES: { id: Mode; label: string; short: string; hint: string }[] = [
  { id: 'off', label: 'No Trace', short: 'No Trace', hint: 'student alone · no validation' },
  { id: 'prompt', label: 'Sequential Retrieval', short: 'Sequential Retrieval', hint: 'retrieve and replay before each step · student executes on V · no validation' },
  { id: 'replay', label: 'TraceRace', short: 'TraceRace', hint: 'run at once · replay reads into V · validate · redo on V' },
]

/** abbr: the ranking lists of the Trace Graph page only (the full name is in their tooltip) */
export const TEACHERS: Record<TeacherId, { name: string; short: string; abbr: string; color: string }> = {
  gpt: { name: 'GPT-6-luna', short: 'GPT', abbr: 'GPT', color: '#0e86a8' },
  ds: { name: 'DeepSeek V4.1 Flash', short: 'DeepSeek', abbr: 'DS', color: '#7c3aed' },
  qwen: { name: 'Qwen3.5-122B', short: 'Qwen', abbr: 'Qwen', color: '#2563eb' },
}

/** the small model that runs every step (the student); green like its blocks on the Execution page */
export const STUDENT = { name: 'Qwen3.5-4B', short: '4B', color: '#19a96e' }

/** utility update step size: U ← (1 − η) U + η r (simulated) */
export const ETA = 0.2
/** lightweight filtering commits at once at or above this decision-model score (simulated) */
export const MODEL_PASS = 0.8

export interface TraceLine {
  code: string
  by: TeacherId
  /** part of `code` relaxed (struck) when the read is rebound to this task */
  relaxed?: string
  /** rows of V if the boundary is placed after this line */
  view: number
  /** groups (sources) whose rows V holds after this line */
  groups: string[]
  /** V carries the attributes the step needs after this line */
  attrs: boolean
  /** cumulative calls of the replayed prefix */
  calls: number
  /** below the boundary: the source task's decision or action, never copied */
  suffix?: boolean
  /** a write of the source task: never replayed, the boundary cannot pass it */
  write?: boolean
  test?: string | null
  /** attribute the decision depends on */
  attr?: string
  /** short label for a below-boundary line that is not a testable decision */
  note?: string
}

export interface Fragment { by: TeacherId; sim: number; source: string }

export interface DagEdge {
  /** logical data states; reads with the same from and to are candidates for one transition */
  from: string
  /** target state; decision and write edges point off the path */
  to?: string
  by: TeacherId
  type: 'read' | 'decision' | 'write'
  label: string
  /** read: utility before the step; relevance for the path score */
  u?: number
  rel?: number
  /** read: groups of V only this edge supplies (its reward counts the ones the student missed) */
  supplies?: string[]
  /** read: index of the last code line that realizes the edge */
  line?: number
  /** decision: name of its test */
  test?: string
  /** the trace of the Trace Graph page (GRAPHS) the edge comes from, e.g. T2 */
  src?: string
  /** the read transitions of that trace this fragment read stands for (default: its label) */
  graph?: string[]
}

export interface TraceData {
  /** assembly label (button) */
  label: string
  /** α of Eq. 1: score = α · relevance + (1 − α) · utility */
  alpha: number
  frags: Fragment[]
  /** default read / decision boundary */
  best: number
  lines: TraceLine[]
  edges: DagEdge[]
  /** candidate reads that were ranked lower and not chosen (listed beside the chosen read of the same transition) */
  rivals?: DagEdge[]
  /** a lower-ranked candidate of several reads together (e.g. Employee ∪ Customer when Relevance Only keeps Employee) */
  rivalHops?: DagEdge[][]
  /** lightweight filtering: DAG read edges the student invoked */
  callsHit: number
}

/** song: [title, genre, plays, library, release_date] · ref: [table, id, name, ref] */
export type SongRow = [string, string, number, string, string]
export type RefRow = [string, number, string, string]

/** rows of the world grouped by source (drawn as the coverage bar) */
export interface RowGroup { lib: string; n: number }

export type Tone = 'read' | 'view' | 'risk' | 'note' | 'write'

/** a routine step: one short fragment whose reads match the student's; lightweight filtering commits it */
export interface SimpleStep {
  student: [string, Tone?][]
  trace: TraceData
  group: RowGroup
  /** replay ends at p (s); with an early commit it is canceled before that */
  p: number
  /** write calls (default: the student's write lines) */
  writes?: number
}

export interface StepSpec {
  id: string
  title: string
  /** seconds: the student alone (No Trace, TraceRace A1) · the student executing on V (Sequential Retrieval) */
  e: number
  eG: number
  /** committed state before this step (checkpoint C{k-1}) */
  ckpt: [string, string][]
  /** decision-model score of the student's first attempt (simulated) */
  model: number
  /** pass rate of first attempts at the step's start state (speculation policy, simulated) */
  pass: number
  /** the step with the full DAG, boundary and coverage detail */
  focus?: boolean
  simple?: SimpleStep
  /** what a wrong first attempt left behind, removed by the rollback */
  undo?: string
  /** what the unvalidated baselines pass on from this step when the focus step went wrong */
  offNote?: string
}

interface CaseBase {
  groups: RowGroup[]
  label: string
  task: string
  steps: StepSpec[]
  /** fragments of the focus step by assembly; only Spotify has two */
  traces: Partial<Record<Assembly, TraceData>> & { utility: TraceData }
  total: number
  /** the student's first attempt at the focus step: rows read per group, and whether its answer is right */
  a1Reads: Record<string, number>
  a1Ok: boolean
  a1Code: [string, Tone?][]
  /** write calls of the focus step's first attempt and of an attempt on V */
  writes: number
  a2Writes: number
  /** the student's code on V (the redo A2, and Sequential Retrieval); its first and last lines are written by the scenario */
  a2Code: [string, Tone?][]
  /** race-chart outcome of No Trace */
  offOutcome: string
  /** row column of each attribute a decision or a test uses */
  attrs: Record<string, number>
  /** permute(attr): the attribute's values after the shuffle, row by row (simulated) */
  permuted: Record<string, (string | number)[]>
}
export interface SpotifyCase extends CaseBase { kind: 'spotify'; rows: SongRow[] }
export interface ChinookCase extends CaseBase { kind: 'chinook'; rows: RefRow[] }
export type CaseData = SpotifyCase | ChinookCase

const SONG_WRITES: [string, Tone?][] = [['pid = create_playlist("EDM Top 6")', 'write'], ['for s in top: add_song_to_playlist(pid, s.id)', 'write']]

/* ---------- Spotify: the focus step under two assemblies ---------- */

const GPT_FRAG: Fragment = { by: 'gpt', sim: 0.71, source: 'AppWorld 27e1026_3 · list library members' }
const DS_FRAG: Fragment = { by: 'ds', sim: 0.83, source: 'AppWorld 82e2fac_3 · read song attributes' }
const ALL3 = ['song', 'album', 'playlist']
const GPT_READS: TraceLine[] = [
  { code: 'songs = pages(show_song_library)', by: 'gpt', view: 20, groups: ['song'], attrs: false, calls: 2 },
  { code: 'albms = pages(show_album_library)', by: 'gpt', view: 51, groups: ['song', 'album'], attrs: false, calls: 4 },
  { code: 'lists = pages(show_playlist_library)', by: 'gpt', view: 79, groups: ALL3, attrs: false, calls: 6 },
  { code: 'ids   = songs ∪ albms ∪ lists', by: 'gpt', view: 79, groups: ALL3, attrs: false, calls: 6 },
]
const GPT_SORT: TraceLine = { code: 'sorted(rows, release_date)[:10]', by: 'gpt', view: 10, groups: ALL3, attrs: true, calls: 85, suffix: true, test: 'permute(release_date)', attr: 'release_date' }
/** {User} → {Song.id}: GPT lists all three libraries, DeepSeek its album library; {Song.id} → {Song}: both
    read the songs, DeepSeek for play_count (the ranking of this step), GPT for release_date */
const LIBS_EDGE: DagEdge = { from: 'c', to: 'id', by: 'gpt', type: 'read', label: '3 libraries', u: 0.62, rel: 0.71, supplies: ALL3, line: 3, src: 'T2',
  graph: ['song library', 'album library', 'playlist library'] }
const ALBUMLIB_EDGE: DagEdge = { from: 'c', to: 'id', by: 'ds', type: 'read', label: 'album library', u: 0.40, rel: 0.83, supplies: ['album'], line: 0, src: 'T3' }
const GPT_SONG_EDGE: DagEdge = { from: 'id', to: 'g', by: 'gpt', type: 'read', label: 'show_song', u: 0.66, rel: 0.68, supplies: ALL3, src: 'T2' }
const DS_SONG = { from: 'id', to: 'g', by: 'ds' as const, type: 'read' as const, label: 'show_song', u: 0.70, rel: 0.83, src: 'T3' }
const SORT_EDGE: DagEdge = { from: 'id', by: 'gpt', type: 'decision', label: 'sort release_date', test: 'permute(release_date)' }

const SPOTIFY_TRACES: Record<Assembly, TraceData> = {
  utility: {
    label: 'Relevance + Utility', alpha: 0.5, frags: [GPT_FRAG, DS_FRAG], best: 5, callsHit: 1,
    lines: [...GPT_READS,
      { code: 'rows  = [show_song(i) for i in ids]', by: 'ds', view: 79, groups: ALL3, attrs: true, calls: 85 },
      { ...GPT_SORT }],
    edges: [LIBS_EDGE, { ...DS_SONG, supplies: ALL3, line: 4 }, SORT_EDGE],
    rivals: [ALBUMLIB_EDGE, GPT_SONG_EDGE],
  },
  relevance: {
    label: 'Relevance Only', alpha: 1, frags: [DS_FRAG], best: 2, callsHit: 1,
    lines: [
      { code: 'albums = pages(show_album_library)', by: 'ds', view: 31, groups: ['album'], attrs: false, calls: 2 },
      { code: 'rows   = [show_song(i) for i in album ids]', by: 'ds', view: 31, groups: ['album'], attrs: true, calls: 33 },
      { code: 'max(rows, key=play_count)', by: 'ds', view: 1, groups: ['album'], attrs: true, calls: 33, suffix: true, test: null, attr: 'play_count' }],
    edges: [ALBUMLIB_EDGE, { ...DS_SONG, supplies: ['album'], line: 1 }],
    rivals: [LIBS_EDGE, GPT_SONG_EDGE],
  },
}

/* ---------- Chinook: the focus step under two assemblies ----------
   Relevance Only keeps the most relevant read, Employee (from update_employee_info): V holds the 10
   employees only, A1 reads all of them, read coverage passes, and Robert's customers stay at
   SupportRepId 7 (the DELETE of S7 is blocked). Relevance + Utility adds the Customer read, whose
   utility is higher (it has helped validation before): V holds 69 rows and catches A1. */

const EMP_FRAG: Fragment = { by: 'qwen', sim: 0.79, source: 'MCPMark update_employee_info' }
const CUS_FRAG: Fragment = { by: 'qwen', sim: 0.68, source: 'MCPMark customer_data_migration_basic' }
const EMP_LINE: TraceLine = { code: "sql(Employee, Title='IT Staff')", relaxed: ", Title='IT Staff'", by: 'qwen', view: 10, groups: ['Employee'], attrs: true, calls: 1 }
const EMP_EDGE: DagEdge = { from: 'c', to: 'g', by: 'qwen', type: 'read', label: 'Employee', u: 0.50, rel: 0.79, supplies: ['Employee'], line: 0, src: 'T1' }
const CUS_EDGE: DagEdge = { from: 'c', to: 'g', by: 'qwen', type: 'read', label: 'Customer', u: 0.74, rel: 0.68, supplies: ['Customer'], line: 1, src: 'T2' }
const CHINOOK_TRACES: Record<Assembly, TraceData> = {
  utility: {
    label: 'Relevance + Utility', alpha: 0.5, best: 2, callsHit: 1, frags: [EMP_FRAG, CUS_FRAG],
    lines: [EMP_LINE,
      { code: 'sql(Customer, id IN (60..62))', relaxed: ', id IN (60..62)', by: 'qwen', view: 69, groups: ['Employee', 'Customer'], attrs: true, calls: 2 },
      { code: 'INSERT INTO Customer (60..62)', by: 'qwen', view: 69, groups: ['Employee', 'Customer'], attrs: true, calls: 2, suffix: true, write: true, test: null, note: 'write · not replayed' }],
    edges: [EMP_EDGE, CUS_EDGE],
    rivalHops: [[EMP_EDGE]],
  },
  relevance: {
    label: 'Relevance Only', alpha: 1, best: 1, callsHit: 1, frags: [EMP_FRAG],
    lines: [EMP_LINE,
      { code: "UPDATE Employee SET Title = 'IT Specialist'", by: 'qwen', view: 10, groups: ['Employee'], attrs: true, calls: 1, suffix: true, write: true, test: null, note: 'write · not replayed' }],
    edges: [EMP_EDGE],
    rivalHops: [[EMP_EDGE, CUS_EDGE]],
  },
}

/* ---------- a routine step's single fragment ---------- */

function routine(by: TeacherId, sim: number, source: string, read: [string, string, number, number], tail: [string, 'write' | 'answer', string], u: number, src: string): TraceData {
  const [code, label, view, calls] = read
  return {
    label: TEACHERS[by].short, alpha: 0.5, frags: [{ by, sim, source }], best: 1, callsHit: 1,
    lines: [{ code, by, view, groups: ['row'], attrs: true, calls },
      { code: tail[0], by, view, groups: ['row'], attrs: true, calls, suffix: true, write: tail[1] === 'write', test: null, note: tail[1] === 'write' ? 'write · not replayed' : 'old answer · not copied' }],
    edges: [{ from: 'c', to: 'g', by, type: 'read', label, u, rel: sim, supplies: ['row'], line: 0, src },
      ...(tail[1] === 'write' ? [{ from: 'g', by, type: 'write' as const, label: tail[2] }] : [])],
  }
}

export const CASES: { spotify: SpotifyCase; chinook: ChinookCase } = {
  spotify: {
    kind: 'spotify',
    groups: [{ lib: 'song', n: 20 }, { lib: 'album', n: 31 }, { lib: 'playlist', n: 28 }],
    label: 'Spotify · EDM playlist',
    task: 'Make a playlist "EDM Top 6" from the 6 most played EDM songs across my song, album and playlist libraries, share it with my roommate, and save the titles in a note.',
    steps: [
      { id: 'S1', title: 'Find my roommate', e: 4, eG: 4, model: 0.93, pass: 0.91, ckpt: [['phone', 'logged in'], ['contacts', '23']],
        simple: {
          student: [['ppl  = search_contacts(relationship="roommate")', 'read'], ['mate = ppl[0]'], ['# 1 row · 1 read', 'note']],
          trace: routine('qwen', 0.88, 'AppWorld 13547f5_2 · text my partner', ['ppl = search_contacts(query="partner")', 'search_contacts', 1, 1], ['send_text_message(…)', 'write', 'send_text_message'], 0.76, 'T1'),
          group: { lib: 'contact', n: 1 }, p: 6.5,
        } },
      { id: 'S2', title: 'Build the playlist', e: 11.6, eG: 6.6, focus: true, model: 0.41, pass: 0.64,
        ckpt: [['roommate', 'Dana Reyes'], ['song_library', '20 songs'], ['album_library', '6 albums'], ['playlist_library', '5 lists']],
        undo: 'playlist "EDM Top 6" with 2 wrong songs deleted', offNote: 'playlist saved with 2 wrong songs' },
      { id: 'S3', title: 'Share the playlist', e: 4.5, eG: 4.5, model: 0.95, pass: 0.88, offNote: 'wrong playlist shared',
        ckpt: [['playlist', '"EDM Top 6" · 6 songs'], ['shared_with', 'nobody']],
        simple: {
          student: [['pl = show_playlist(pid)', 'read'], ['send_text_message(mate.phone_number, pl.shareable_link)', 'write'], ['# 1 row · 1 read · 1 write', 'note']],
          trace: routine('qwen', 0.86, 'AppWorld e7a10f8_1 · longest playlist', ['pl = show_playlist(playlist_id)', 'show_playlist', 1, 1], ['answer("34")', 'answer', ''], 0.80, 'T4'),
          group: { lib: 'playlist', n: 1 }, p: 6.5,
        } },
      { id: 'S4', title: 'Save titles in a note', e: 5, eG: 5, model: 0.91, pass: 0.86, offNote: 'note lists 2 wrong titles',
        ckpt: [['playlist', '"EDM Top 6" · shared'], ['notes', '12']],
        simple: {
          student: [['pl = show_playlist(pid)', 'read'], ['create_note("EDM Top 6", titles(pl.songs))', 'write'], ['# 6 rows · 1 read · 1 write', 'note']],
          trace: routine('qwen', 0.83, 'AppWorld 8a13317_1 · playlist from email', ['pl = show_playlist(playlist_id)', 'show_playlist', 6, 1], ['add_song_to_playlist(…)', 'write', 'add_song_to_playlist'], 0.78, 'T5'),
          group: { lib: 'song', n: 6 }, p: 7,
        } },
    ],
    traces: SPOTIFY_TRACES,
    rows: [
      ['Eternal Reverie', 'EDM', 910, 'song', '2017-10'], ['Heartstrings Symphony', 'EDM', 845, 'album', '2009-02'], ['Dancing in a Field of Thorns', 'EDM', 786, 'song', '2020-12'],
      ['Lonesome Road', 'EDM', 658, 'song', '2006-04'], ['Painting Shadows on the Wall', 'EDM', 612, 'song', '2015-08'], ['Paper Planes', 'EDM', 574, 'playlist', '2022-09'],
      ['In the Wake of Unspoken Promises', 'EDM', 531, 'song', '2012-11'], ['Velvet Skyline', 'pop', 502, 'album', '2008-09'], ['Caught in a Web of Lies', 'EDM', 488, 'song', '2018-01'],
      ['Glass Harbor', 'EDM', 471, 'playlist', '2021-03'], ['Northern Lanterns', 'rock', 455, 'album', '2011-06'], ['Silver Static', 'EDM', 437, 'album', '2016-05'],
      ['Hollow Coast', 'indie', 421, 'song', '2014-03'], ['Neon Orchard', 'EDM', 402, 'playlist', '2019-07'],
      ['Midnight Circuit', 'EDM', 396, 'album', '2023-02'], ['Crystal Tides', 'EDM', 381, 'album', '2023-04'], ['Ember Pulse', 'EDM', 366, 'album', '2023-07'],
      ['Lunar Drift', 'EDM', 352, 'album', '2023-09']],
    total: 79,
    a1Reads: { song: 20, album: 0, playlist: 0 },
    a1Ok: false,
    a1Code: [['songs = pages(show_song_library)', 'read'], ['rows = [show_song(s.id)', 'read'], ['        for s in songs]', 'read'],
      ["edm = filter(rows, genre='EDM')"], ['top = sorted(edm, key=plays)[-6:]'], ...SONG_WRITES, ['# 20 rows · 22 reads · 7 writes', 'note']],
    writes: 7,
    a2Writes: 7,
    a2Code: [["edm  = filter(rows, genre='EDM')"], ['top  = sorted(edm, key=plays)[-6:]'], ...SONG_WRITES],
    offOutcome: '2 wrong songs',
    attrs: { play_count: 2, release_date: 4 },
    permuted: {
      release_date: ['2021-03', '2019-07', '2008-09', '2016-05', '2022-09', '2012-11', '2006-04', '2017-10', '2014-03', '2009-02', '2020-12', '2011-06', '2018-01', '2015-08',
        '2023-02', '2023-04', '2023-07', '2023-09'],
      play_count: [612, 531, 910, 437, 502, 402, 658, 471, 574, 786, 845, 488, 455, 421, 396, 381, 366, 352],
    },
  },
  chinook: {
    kind: 'chinook',
    groups: [{ lib: 'Employee', n: 10 }, { lib: 'Customer', n: 59 }],
    label: 'Postgres · Chinook staff',
    task: "Insert Sarah Johnson (EmployeeId 9) and Mike Chen (10); make Andrew Adams CEO, update Nancy Edwards' phone and retitle IT Staff to IT Specialist; give customers 1–3 to Sarah and 4–6 to Mike; have both report to Andrew; record their customer counts in a new employee_performance table; then delete Robert King (7), first reassigning his reports and customers to his manager.",
    steps: [
      { id: 'S1', title: 'Insert two employees', e: 4, eG: 4, model: 0.94, pass: 0.9, ckpt: [['Employee', '8 rows'], ['Customer', '59 rows']],
        simple: {
          student: [['sql(get_object_details("Employee"))', 'read'], ['INSERT INTO "Employee" VALUES', 'write'], ["  (9, 'Johnson', 'Sarah', …),", 'write'], ["  (10, 'Chen', 'Mike', …)", 'write'], ['# 1 read · 2 writes', 'note']],
          trace: routine('qwen', 0.84, 'MCPMark update_employee_info', ['get_object_details("Employee")', 'Employee schema', 1, 1], ['UPDATE "Employee" SET "Title" …', 'write', 'UPDATE Employee'], 0.74, 'T1'),
          group: { lib: 'schema', n: 1 }, p: 6.5, writes: 1,
        } },
      { id: 'S2', title: 'Update titles and phone', e: 4.5, eG: 4.5, model: 0.93, pass: 0.9, ckpt: [['Employee', '10 rows'], ['IT Staff', '2 employees']],
        simple: {
          student: [['sql(SELECT … FROM "Employee"', 'read'], ['    WHERE id IN (1, 2) OR "Title"=\'IT Staff\')', 'read'], ['UPDATE "Employee" SET "Title"=\'CEO\' WHERE id=1', 'write'],
            ['UPDATE "Employee" SET "Phone"=\'+1 (403) 555-9999\' WHERE id=2', 'write'], ['UPDATE "Employee" SET "Title"=\'IT Specialist\'', 'write'], ['  WHERE "Title"=\'IT Staff\'', 'write'], ['# 4 rows · 1 read · 3 writes', 'note']],
          trace: routine('qwen', 0.9, 'MCPMark update_employee_info', ['sql("Employee", EmployeeId IN … OR Title …)', 'Employee', 4, 1], ['UPDATE "Employee" SET "Title" …', 'write', 'UPDATE Employee'], 0.5, 'T1'),
          group: { lib: 'Employee', n: 4 }, p: 6.5, writes: 3,
        } },
      { id: 'S3', title: 'Reassign customers 1\u2060–\u20606', e: 4.5, eG: 4.5, model: 0.9, pass: 0.87, ckpt: [['Employee', '10 rows'], ['Customer', '59 rows']],
        simple: {
          student: [['sql(SELECT … FROM "Customer" WHERE id ≤ 6)', 'read'], ['UPDATE "Customer" SET "SupportRepId"=9', 'write'], ['  WHERE "CustomerId" IN (1, 2, 3)', 'write'],
            ['UPDATE "Customer" SET "SupportRepId"=10', 'write'], ['  WHERE "CustomerId" IN (4, 5, 6)', 'write'], ['# 6 rows · 1 read · 2 writes', 'note']],
          trace: routine('qwen', 0.81, 'MCPMark customer_data_migration_basic', ['sql("Customer", CustomerId IN …)', 'Customer', 6, 1], ['INSERT INTO "Customer" …', 'write', 'INSERT Customer'], 0.74, 'T2'),
          group: { lib: 'Customer', n: 6 }, p: 7, writes: 2,
        } },
      { id: 'S4', title: 'Report to Andrew Adams', e: 3.5, eG: 3.5, model: 0.95, pass: 0.91, ckpt: [['Sarah, Mike', 'ReportsTo 2'], ['customers 1\u2060–\u20606', 'reassigned']],
        simple: {
          student: [['sql(SELECT … FROM "Employee" WHERE id IN (9, 10))', 'read'], ['UPDATE "Employee" SET "ReportsTo"=1', 'write'], ['  WHERE "EmployeeId" IN (9, 10)', 'write'], ['# 2 rows · 1 read · 1 write', 'note']],
          trace: routine('qwen', 0.82, 'MCPMark update_employee_info', ['sql("Employee", EmployeeId IN …)', 'Employee', 2, 1], ['UPDATE "Employee" SET "Phone" …', 'write', 'UPDATE Employee'], 0.5, 'T1'),
          group: { lib: 'Employee', n: 2 }, p: 6, writes: 1,
        } },
      { id: 'S5', title: 'Record performance', e: 5, eG: 4.5, model: 0.9, pass: 0.86, ckpt: [['employee_performance', 'none'], ['Sarah, Mike', '3 customers each']],
        simple: {
          student: [['sql(SELECT "SupportRepId", COUNT(*) FROM "Customer"', 'read'], ['    WHERE "SupportRepId" IN (9, 10) GROUP BY 1)', 'read'], ['CREATE TABLE employee_performance (…)', 'write'],
            ['INSERT INTO employee_performance', 'write'], ['  VALUES (9, 3, 4.5), (10, 3, 4.2)', 'write'], ['# 2 rows · 1 read · 2 writes', 'note']],
          trace: routine('qwen', 0.74, 'MCPMark customer_data_migration_basic', ['sql("Customer", SupportRepId IN …)', 'Customer', 2, 1], ['INSERT INTO "Customer" …', 'write', 'INSERT Customer'], 0.74, 'T2'),
          group: { lib: 'Customer', n: 2 }, p: 6.5, writes: 2,
        } },
      { id: 'S6', title: "Hand over Robert King's refs", e: 7, eG: 6, focus: true, model: 0.47, pass: 0.61,
        ckpt: [['Robert King', 'id 7 · ReportsTo 6'], ['Employee', '10 rows'], ['Customer', '59 rows']],
        undo: 'UPDATE of Employee.ReportsTo undone (0 rows)', offNote: 'customers of Robert left at SupportRepId 7' },
      { id: 'S7', title: 'Delete Robert King', e: 3.5, eG: 3.5, model: 0.92, pass: 0.89, offNote: 'DELETE blocked · FK from 3 customers',
        ckpt: [['Robert King', 'id 7'], ['refs to 7', 'reassigned']],
        simple: {
          student: [['sql(SELECT … WHERE "EmployeeId" = 7)', 'read'], ['DELETE FROM "Employee"', 'write'], ['  WHERE "EmployeeId" = 7', 'write'], ['# 1 row · 1 read · 1 write', 'note']],
          trace: routine('qwen', 0.8, 'MCPMark update_employee_info', ['sql("Employee", EmployeeId = …)', 'Employee', 1, 1], ['UPDATE "Employee" SET "Phone" …', 'write', 'UPDATE Employee'], 0.5, 'T1'),
          group: { lib: 'Employee', n: 1 }, p: 6, writes: 1,
        } },
    ],
    traces: CHINOOK_TRACES,
    rows: [
      ['Customer', 17, '—', 'SupportRepId 7'], ['Customer', 28, '—', 'SupportRepId 7'], ['Customer', 41, '—', 'SupportRepId 7'],
      ['Employee', 7, 'Robert King', 'ReportsTo 6'], ['Employee', 8, 'Laura Callahan', 'ReportsTo 6'], ['Employee', 9, 'Sarah Johnson', 'ReportsTo 1'], ['Employee', 10, 'Mike Chen', 'ReportsTo 1']],
    total: 69,
    a1Reads: { Employee: 10, Customer: 0 },
    a1Ok: false,
    a1Code: [['emp = sql(SELECT * FROM "Employee")', 'read'], ['mgr = emp[7].ReportsTo  # 6'], ['UPDATE "Employee" SET "ReportsTo"=6', 'write'], ['  WHERE "ReportsTo"=7  # 0 rows', 'write'], ['# 10 rows · 1 read · 1 write', 'note']],
    writes: 1,
    a2Writes: 2,
    a2Code: [['mgr = 6'], ['UPDATE "Employee" SET "ReportsTo"=6', 'write'], ['  WHERE "ReportsTo"=7', 'write'], ['UPDATE "Customer" SET "SupportRepId"=6', 'write'], ['  WHERE "SupportRepId"=7  # 3 rows', 'write']],
    offOutcome: 'DELETE blocked',
    attrs: {},
    permuted: {},
  },
}

/* ---------- the state transition graph of each environment (Trace Graph page) ----------
   Built offline from complete teacher traces of other tasks (code, call counts and outcomes are
   real; see the header). Each call is typed by its effect: a write has side effects, a decision
   filters, sorts or aggregates fetched data, any other call is a read. A read's literals and column
   list of the source task are relaxed (struck) and become a separate decision; reads that are the
   same once relaxed merge (× n); failed calls, logins, tool look-ups, read-backs that add nothing,
   the final answer and the verifier yield no transition. Both pages share the graph; the steps of a
   task retrieve from it online (here only for the path overlay). Utilities are simulated. */

export type TransKind = 'read' | 'decision' | 'write' | 'answer'
/** a logical data state at its grid cell */
export interface GraphState { id: string; label: string; col: number; row: number }
/** a typed transition: a read joins two states and carries a utility U; a decision or a write hangs on its state */
export interface Transition { kind: TransKind; label: string; from?: string; to?: string; at?: string; u?: number; test?: string; relaxed?: boolean; times?: number }
/** an action of the trace; `struck`: the parts relaxed (literals and column list of the source task) */
export interface ActionLine { code: string; kind: TransKind; struck?: string[]; times?: number }
/** the trace in time order: actions with the transitions they merge into, or a folded span that yields none */
export type TraceItem = { lines: ActionLine[]; out: Transition[] } | { fold: string; note: string }
export interface GraphTrace {
  id: string
  by: TeacherId
  /** the source task (another task than the demo's): its id and a one-line title */
  task: string
  title: string
  /** listed but never imported, e.g. the demo's own task */
  excluded?: string
  steps: number
  calls: number
  passed: boolean
  /** one mark per action: r read · d decision · w write (kept) · x failed · - no transition */
  strip: string
  items: TraceItem[]
}
/** online retrieval of a task step: start and goal states and the candidate reads with their relevance */
export interface Retrieval { from: string; to: string[]; cands: { label: string; rel: number }[] }
export interface EnvGraph {
  label: string
  states: GraphState[]
  traces: GraphTrace[]
  /** Import all plays the traces in this order */
  order: string[]
  /** traces imported when the page opens, and the trace selected */
  defaults: string[]
  pick: string
  steps: Record<string, Retrieval>
}

import { APPWORLD_RUNS } from './appworldRuns'

export const isGroup = (x: TraceItem): x is { lines: ActionLine[]; out: Transition[] } => 'lines' in x
const fold = (what: string, note: string): TraceItem => ({ fold: what, note })
const rd = (code: string, extra: Partial<ActionLine> = {}): ActionLine => ({ code, kind: 'read', ...extra })
const wr = (code: string, extra: Partial<ActionLine> = {}): ActionLine => ({ code, kind: 'write', ...extra })

export const GRAPHS: Record<CaseId, EnvGraph> = {
  spotify: {
    label: 'AppWorld apps · Spotify, Phone, Gmail',
    states: [
      { id: 'u', label: '{User}', col: 0, row: 2 },
      { id: 'eid', label: '{Email.id}', col: 1, row: 0 }, { id: 'em', label: '{Email}', col: 2, row: 0 },
      { id: 'con', label: '{Contact}', col: 2, row: 1 },
      { id: 'sid', label: '{Song.id}', col: 1, row: 2 }, { id: 'song', label: '{Song}', col: 2, row: 2 },
      { id: 'aid', label: '{Artist.id}', col: 1, row: 3 }, { id: 'art', label: '{Artist}', col: 2, row: 3 },
      { id: 'pid', label: '{Playlist.id}', col: 1, row: 4 }, { id: 'pl', label: '{Playlist}', col: 2, row: 4 }],
    traces: APPWORLD_RUNS,
    order: APPWORLD_RUNS.map(t => t.id),
    defaults: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'],
    pick: 'T2',
    steps: {
      S1: { from: 'u', to: ['con'], cands: [{ label: 'search_contacts', rel: 0.88 }] },
      S2: { from: 'u', to: ['song'], cands: [{ label: 'song library', rel: 0.71 }, { label: 'album library', rel: 0.83 }, { label: 'playlist library', rel: 0.71 }, { label: 'show_song', rel: 0.83 }] },
      S3: { from: 'pid', to: ['pl'], cands: [{ label: 'show_playlist', rel: 0.86 }] },
      S4: { from: 'pid', to: ['pl'], cands: [{ label: 'show_playlist', rel: 0.83 }] },
    },
  },
  chinook: {
    label: 'PostgreSQL database · Chinook',
    states: [
      { id: 'sc', label: '{Schema}', col: 0, row: 1 },
      { id: 'ec', label: '{Employee.cols}', col: 1, row: 0 }, { id: 'emp', label: '{Employee}', col: 2, row: 0 },
      { id: 'cc', label: '{Customer.cols}', col: 1, row: 2 }, { id: 'cus', label: '{Customer}', col: 2, row: 2 }],
    traces: [
      { id: 'T1', by: 'qwen', task: 'MCPMark update_employee_info', title: 'Update titles and a phone number', steps: 28, calls: 13, passed: true, strip: '--rxxrw-w-w--', items: [
        fold('task · plan · 6 subtasks', 'not an action'),
        fold('list_schemas · list_objects', '→ {Schema}'),
        { lines: [rd('get_object_details("Employee")')], out: [{ kind: 'read', label: 'Employee schema', from: 'sc', to: 'ec', u: 0.74 }] },
        fold('2 SELECTs failed · identifier case', 'dropped'),
        { lines: [rd(`SELECT "EmployeeId", "FirstName", "LastName", "Title", "Phone" FROM "Employee" WHERE "EmployeeId" IN (1, 2) OR "Title" = 'IT Staff' ORDER BY "EmployeeId"`,
          { struck: [`"EmployeeId", "FirstName", "LastName", "Title", "Phone"`, ` WHERE "EmployeeId" IN (1, 2) OR "Title" = 'IT Staff'`, ` ORDER BY "EmployeeId"`] })],
          out: [{ kind: 'read', label: 'Employee', from: 'ec', to: 'emp', u: 0.5 }, { kind: 'decision', label: `EmployeeId IN (1, 2) OR Title = 'IT Staff'`, at: 'emp', relaxed: true }] },
        { lines: [wr(`UPDATE "Employee" SET "Title" = 'CEO' WHERE "EmployeeId" = 1`), wr(`UPDATE "Employee" SET "Phone" = '+1 (403) 555-9999' WHERE "EmployeeId" = 2`),
          wr(`UPDATE "Employee" SET "Title" = 'IT Specialist' WHERE "Title" = 'IT Staff'`)], out: [{ kind: 'write', label: 'UPDATE Employee', at: 'emp', times: 3 }] },
        fold('4 read-backs', 'no new state'),
        fold('verifier', 'PASS')] },
      { id: 'T2', by: 'qwen', task: 'MCPMark customer_data_migration_basic', title: "Insert an acquired store's customers", steps: 17, calls: 6, passed: true, strip: '--rrwr', items: [
        fold('task · plan · 4 subtasks', 'not an action'),
        fold('list_schemas · list_objects', '→ {Schema}'),
        { lines: [rd('get_object_details("Customer")')], out: [{ kind: 'read', label: 'Customer schema', from: 'sc', to: 'cc', u: 0.72 }] },
        { lines: [rd('SELECT MAX("CustomerId") AS max_customer_id FROM "Customer"'),
          rd(`SELECT "CustomerId", …, "SupportRepId" FROM "Customer" WHERE "CustomerId" IN (60, 61, 62) ORDER BY "CustomerId"`,
            { struck: [`"CustomerId", …, "SupportRepId"`, ` WHERE "CustomerId" IN (60, 61, 62)`, ` ORDER BY "CustomerId"`] })],
          out: [{ kind: 'read', label: 'Customer', from: 'cc', to: 'cus', u: 0.74, times: 2 }, { kind: 'decision', label: 'max CustomerId', at: 'cus' },
            { kind: 'decision', label: 'CustomerId IN (60, 61, 62)', at: 'cus', relaxed: true }] },
        { lines: [wr('INSERT INTO "Customer" ("CustomerId", …) VALUES (60, …), (61, …), (62, …)')], out: [{ kind: 'write', label: 'INSERT Customer', at: 'cus' }] },
        fold('verifier', 'PASS')] },
      { id: 'T3', by: 'qwen', task: 'MCPMark employee_hierarchy_management', title: "Hand over Robert King's customers", excluded: 'target task · excluded',
        steps: 50, calls: 29, passed: true, strip: '', items: [] },
    ],
    order: ['T1', 'T2'],
    defaults: ['T1', 'T2'],
    pick: 'T1',
    steps: {
      S1: { from: 'sc', to: ['ec'], cands: [{ label: 'Employee schema', rel: 0.84 }] },
      S2: { from: 'sc', to: ['emp'], cands: [{ label: 'Employee', rel: 0.90 }] },
      S3: { from: 'sc', to: ['cus'], cands: [{ label: 'Customer', rel: 0.81 }] },
      S4: { from: 'sc', to: ['emp'], cands: [{ label: 'Employee', rel: 0.82 }] },
      S5: { from: 'sc', to: ['cus'], cands: [{ label: 'Customer', rel: 0.74 }] },
      S6: { from: 'sc', to: ['emp', 'cus'], cands: [{ label: 'Employee', rel: 0.79 }, { label: 'Customer', rel: 0.68 }] },
      S7: { from: 'sc', to: ['emp'], cands: [{ label: 'Employee', rel: 0.80 }] },
    },
  },
}
