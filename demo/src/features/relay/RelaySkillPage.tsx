import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Panel } from '../../components/common/Panel'
import { Icon } from '../../components/common/Icon'
import { useWorkbench } from '../../app/WorkbenchContext'
import { CASES, STUDENT, TEACHERS, type CaseId } from './cases'
import { useRelay } from './RelayContext'
import { isPristine, type StepRun } from './scenario'
import { revealX, useSideScroll } from './sideScroll'
import { SKILLS, committedCode, filesOf, fragsOf, leftOf, literalsIn, refRows, skillOf, sourceRun, stepRun, strike, uText, zipOf,
  type LeftKind, type Skill, type SkillCheck, type SkillFile, type SkillStep } from './skills'

/* Show each skill's files alongside the steps and teacher reads that support it. */

type Row = string   // step:0 … or check:coverage
const stepRow = (i: number): Row => `step:${i}`
const checkRow = (c: SkillCheck): Row => `check:${c.id}`
const reduced = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const MUSIC = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>

/** an expression of the skill: slots in blue, operators muted */
function Expr({ text }: { text: string }) {
  return <>{text.split(/(<\w+>|[∪→])/).map((p, i) => /^<\w+>$/.test(p) ? <b key={i} className="slot">{p}</b> : /^[∪→]$/.test(p) ? <i key={i} className="op">{p}</i> : <Fragment key={i}>{p}</Fragment>)}</>
}

/** a line of the run's code with the values the skill replaced struck, each followed by its slot */
function Struck({ sk, text }: { sk: Skill; text: string }) {
  const parts = strike(sk, text)
  return <>{parts.map((p, i) => {
    if (typeof p === 'string') return <Fragment key={i}>{p}</Fragment>
    // a value the run read (the manager): where it is set the skill reads it, elsewhere it is that variable
    const derived = !sk.params.some(x => x.slot === p.slot)
    const sets = derived && typeof parts[i - 1] === 'string' && (parts[i - 1] as string).trimEnd().endsWith(`${p.slot} =`)
    return <span key={i} className="sk-sub"><s>{p.was}</s><b className={derived ? 'derived' : ''}>{sets ? 'ReportsTo(<target>)' : derived ? p.slot : `<${p.slot}>`}</b></span>
  })}</>
}

/** a teacher's code line with the literals of its own task struck (relaxed) */
function Relaxed({ code, relaxed }: { code: string; relaxed?: string }) {
  const at = relaxed ? code.indexOf(relaxed) : -1
  return at < 0 ? <>{code}</> : <>{code.slice(0, at)}<s title="literal of the source task: relaxed">{relaxed}</s>{code.slice(at + relaxed!.length)}</>
}

const LEFT: Record<LeftKind, string> = { decision: 'own decision · only a test', write: 'write · never replayed', answer: 'answer · not copied', relaxed: 'literal · relaxed' }
const Att = ({ a }: { a: string }) => <b className={`att ${a === 'A2' ? 'a2' : ''}`}>{a}</b>

/* ---------- the skill directory: a file tree, and a preview with light highlighting ---------- */

const EXT: Record<string, string> = { md: 'md', py: 'py', sql: 'sql', jsonl: 'json' }
const extOf = (path: string) => EXT[path.split('.').pop() ?? ''] ?? 'md'
const FileIco = ({ path }: { path: string }) => <svg className={`fi fi-${extOf(path)}`} width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
  <path d="M3.5 1.5h6l3 3v10h-9z" fill="currentColor" fillOpacity=".14" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /><path d="M9.5 1.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>
const DirIco = () => <svg className="fi fi-dir" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
  <path d="M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>

/** the files of the selected skill as a tree: the files at its root, then one folder per directory */
function FileTree({ sk, files, view, onFile, dim }: { sk: Skill; files: SkillFile[]; view: string | null; onFile: (f: string | null) => void; dim: boolean }) {
  const dirs = [...new Set(files.filter(f => f.path.includes('/')).map(f => f.path.split('/')[0]))]
  const file = (f: SkillFile, depth: number) => {
    const name = f.path.split('/').pop()!, on = view === f.path
    return <button key={f.path} type="button" className={`sk-tf d${depth} ${on ? 'is-on' : ''}`} aria-pressed={on} title={`preview ${f.path}`}
      onClick={() => onFile(on ? null : f.path)}><FileIco path={f.path} /><span className="nm">{name}</span><small>{f.text.trimEnd().split('\n').length} lines</small></button>
  }
  return <div className={`sk-tree ${dim ? 'is-dim' : ''}`} role="tree" aria-label={`files of ${sk.id}`}>
    <div className="sk-td d0"><DirIco /><span className="nm">{sk.id}/</span></div>
    {files.filter(f => !f.path.includes('/')).map(f => file(f, 1))}
    {dirs.map(d => <Fragment key={d}><div className="sk-td d1"><DirIco /><span className="nm">{d}/</span></div>
      {files.filter(f => f.path.startsWith(`${d}/`)).map(f => file(f, 2))}</Fragment>)}
  </div>
}

const HL: Record<string, RegExp> = {
  py: /("{3}[\s\S]*?"{3}|#.*$|"[^"\n]*"|'[^'\n]*'|\b(?:def|return|for|in|while|import|if|not|and|or|from)\b)/gm,
  sql: /(--.*$|'[^'\n]*'|"[^"\n]*"|:\w+|\b(?:SELECT|FROM|WHERE|UPDATE|SET|UNION|ALL|AS|DELETE|INSERT|INTO)\b)/gm,
  md: /(^---$|^#{1,6} .*$|\*\*[^*\n]+\*\*|`[^`\n]+`|<\w+>|^\s*[\w-]+:(?= ))/gm,
  json: /("(?:[^"\\\n]|\\.)*")/g,
}
/** comments and docstrings, strings, keywords, headings, params */
function highlight(text: string, ext: string): ReactNode[] {
  const out: ReactNode[] = []
  let at = 0, k = 0
  for (const m of text.matchAll(HL[ext])) {
    const t = m[0]
    if (m.index! > at) out.push(text.slice(at, m.index))
    // JSON: a key (followed by a colon) like a param, any other string as a string
    const cls = ext === 'json' ? (text[m.index! + t.length] === ':' ? 'p' : 's') : t.startsWith('#') && ext !== 'md' || t.startsWith('--') || t.startsWith('"""') ? 'c' : /^["']/.test(t) ? 's'
      : t.startsWith(':') || t.startsWith('<') ? 'p' : t.startsWith('#') || t === '---' ? 'h' : t.startsWith('**') || t.startsWith('`') ? 'b' : 'k'
    out.push(<span key={k++} className={`hl-${cls}`}>{t}</span>)
    at = m.index! + t.length
  }
  out.push(text.slice(at))
  return out
}

/* ---------- 1 · skills, and the run the selected one comes from ---------- */

function SkillsPanel({ sk, onPick, distilling, onDistill, files, view, onFile }: {
  sk: Skill; onPick: (c: CaseId) => void; distilling: boolean; onDistill: () => void
  files: SkillFile[]; view: string | null; onFile: (f: string | null) => void
}) {
  const run = sourceRun(sk.caseId)
  return <Panel icon="skill" title="Skills" expandable={false} className="sk-n1" bodyClassName="sk-list-body">
    <span className="rl-label">Skills · {SKILLS.length}</span>
    <div className="sk-cards">{SKILLS.map(s => {
      const on = s.id === sk.id
      return <Fragment key={s.id}><button type="button" className={`sk-card ${on ? 'is-on' : ''}`} aria-pressed={on} onClick={() => onPick(s.caseId)}>
        <span className="rl-scard-ico">{s.caseId === 'chinook' ? <Icon name="database" size={16} /> : MUSIC}</span>
        <span className="txt"><b title={s.id}>{s.id}</b><span>{CASES[s.caseId].label}</span>
          <small>{s.steps.length} steps · {s.checks.length} checks · {Object.keys(s.scripts).length} scripts</small></span>
        {on && distilling && <span className="rl-spin" aria-label="distilling" />}
      </button>
      {on && <FileTree sk={sk} files={files} view={view} onFile={onFile} dim={distilling} />}</Fragment>
    })}</div>
    <div className="sk-src">
      <button type="button" className="rl-btn is-solid sk-distill" disabled={distilling} onClick={onDistill}
        title={`distill the TraceRace run (${run.end.toFixed(1)} s) into the skill again`}>{distilling ? <><span className="rl-spin" /> Distilling…</> : '↻ Distill again'}</button>
    </div>
  </Panel>
}

/* ---------- the run the skill comes from, as one synthesized trajectory ---------- */

const Dot = ({ color }: { color: string }) => <i className="dot" style={{ background: color }} />

/** every step of the TraceRace run with the model behind it: the student's steps (green), and on the caught
    step the rejected attempt and the redo on V, whose rows come from the teachers' reads (their colors);
    the steps the skill keeps are outlined */
function Trajectory({ sk, visible, onOpen, onGraph, onFile }: { sk: Skill; visible: boolean } & Nav) {
  const run = sourceRun(sk.caseId), kept = new Set(sk.kept)
  const frags = run.steps.filter(st => st.replay?.rollback).flatMap(st => fragsOf(sk.caseId, st))
  const teachers = [...new Set(frags.map(f => f.by))]
  // a long run keeps its step widths and scrolls sideways; it opens on the steps the skill keeps
  const row = useRef<HTMLDivElement>(null)
  const more = useSideScroll(row)
  useEffect(() => {
    const el = row.current, nodes = el ? [...el.querySelectorAll<HTMLElement>('.sk-tn.is-kept')] : []
    if (el && nodes.length) { el.scrollLeft = 0; revealX(el, nodes[0].offsetLeft, nodes[nodes.length - 1].offsetLeft + nodes[nodes.length - 1].offsetWidth, 8, false) }
  }, [sk, visible])
  return <section className="sk-traj" aria-label="the run the skill comes from">
    <div className="sk-traj-head">
      <span className="rl-label">Validated trajectory</span>
      <span className="run">TraceRace run · {run.end.toFixed(1)} s · <i className={run.official ? 'ok' : 'bad'}>{run.official ? '✓' : '✗'} Task checker</i></span>
      <span className="who" title="who did each part of the run">
        <span title={`${STUDENT.name}, the student: every step`}><Dot color={STUDENT.color} />{STUDENT.short} student</span>
        {teachers.map(t => <span key={t} title={`${TEACHERS[t].name}: reads replayed into V`}><Dot color={TEACHERS[t].color} />{TEACHERS[t].short} teacher</span>)}
        <span title="the steps the skill keeps"><i className="box" />in the skill</span>
      </span>
      <button type="button" className="sk-file" onClick={() => onFile('references/trajectory.jsonl')} title="the run as (state, tool calls, observation) records">
        <FileIco path="x.jsonl" />trajectory.jsonl</button>
    </div>
    <div className="sk-traj-view">
    <div className="sk-traj-row" ref={row}>{run.steps.map(st => {
      const r = st.replay, on = kept.has(st.id)
      if (r?.rollback && r.a2) {
        const fs = fragsOf(sk.caseId, st)
        return <Fragment key={st.id}><div className={`sk-tn is-fork ${on ? 'is-kept' : ''}`}>
          <button type="button" className="hd" onClick={() => onOpen(st.id)} title={`${st.id} on the Execution page`}><b>{st.id}</b><span className="t">{st.title}</span></button>
          <div className="att is-bad" title={`A1, the student alone, read ${r.coverage.read} of the ${r.coverage.of} rows of V: rolled back to ${st.ckptId}`}><b>✗ A1</b><Dot color={STUDENT.color} /><span>{STUDENT.short} alone · read {r.coverage.read} / {r.coverage.of} · rolled back</span></div>
          <div className="att is-ok"><b>✓ A2</b><Dot color={STUDENT.color} /><span>{STUDENT.short} on V ←</span>
            {fs.map(f => <button key={f.read} type="button" className="rd" onClick={() => onGraph(st.id)} title={`${TEACHERS[f.by].name} · ${f.trace?.title ?? ''}: on the Trace Graph`}>
              <Dot color={TEACHERS[f.by].color} />{f.read}</button>)}</div>
        </div></Fragment>
      }
      return <Fragment key={st.id}><button type="button" className={`sk-tn ${on ? 'is-kept' : ''}`} onClick={() => onOpen(st.id)}
        title={`${st.id} · ${STUDENT.name} · ${r?.early ? 'committed early (lightweight filtering)' : 'validated on V'} · on the Execution page`}>
        <span className="hd"><b>{st.id}</b><span className="by"><Dot color={STUDENT.color} />{STUDENT.short} <i className="ok">✓</i></span></span>
        <span className="t">{st.title}</span>
      </button></Fragment>
    })}</div>
    {more.l && <i className="rl-more-fade is-l" aria-hidden="true" />}
    {more.r && <i className="rl-more-fade is-r" aria-hidden="true" />}
    </div>
  </section>
}

/* ---------- the drawer of a line: where it comes from ---------- */

function Foot({ step, file, onFile, onOpen, onGraph, children }: { step: string; file?: string; onFile: (f: string) => void; onOpen: (s: string) => void; onGraph: (s: string) => void; children?: ReactNode }) {
  return <div className="sk-dfoot">{children}
    <span className="sk-links">{file && <button type="button" className="sk-file" onClick={() => onFile(file)} title={`preview ${file}`}><FileIco path={file} />{file}</button>}
      <button type="button" className="sk-link" onClick={() => onGraph(step)}>Trace Graph ↗</button>
      <button type="button" className="sk-link" onClick={() => onOpen(step)}>Execution ↗</button></span></div>
}

function Lefts({ st, kinds }: { st: StepRun; kinds?: LeftKind[] }) {
  const left = leftOf(st).filter(l => kinds?.includes(l.kind))
  if (!left.length) return null
  return <div className="sk-nc"><span className="rl-label">Not carried over</span>
    {left.map((l, i) => <span key={i} className="it" title={`${TEACHERS[l.by].name}: ${LEFT[l.kind]}`}><s>{l.code}</s><small>{LEFT[l.kind]}</small></span>)}</div>
}

/** what the attempts of the step did: A1 caught and rolled back, A2 redone on V; or A1 committed early */
function Verdict({ st }: { st: StepRun }) {
  const r = st.replay
  return r?.rollback ? <span><Att a="A1" /> read {r.coverage.read} / {r.coverage.of} rows <i className="bad">✗</i> rolled back → <Att a="A2" /> redo on V <i className="ok">✓</i></span>
    : <span><Att a="A1" /> early commit <i className="ok">✓</i></span>
}

function StepDrawer({ sk, s, nav }: { sk: Skill; s: SkillStep; nav: Nav }) {
  const st = stepRun(sk.caseId, s.step)
  if (s.reads) {
    const frags = fragsOf(sk.caseId, st).filter(f => s.reads!.includes(f.read)), refs = s.reads.length > 1 ? refRows(sk.caseId) : []
    return <div className="sk-drawer">
      <div className="sk-dhead"><span className="rl-label">Replayed reads · {st.id}</span><span>V = what these teacher reads return on the checkpoint</span></div>
      {frags.map((f, i) => f.lines.length === 1
        // a read of one line sits on the teacher's line (the source task's title in the tooltip)
        ? <div key={i} className="sk-frag is-one" style={{ ['--tc' as string]: TEACHERS[f.by].color }} title={`${f.trace?.task ?? ''} · ${f.trace?.title ?? ''}`}>
          <div className="who"><i />{TEACHERS[f.by].name}<code>{f.trace?.task.replace(/^\S+\s/, '')}</code>
            <span className="ln"><Relaxed code={f.lines[0].code} relaxed={f.lines[0].relaxed} /></span><b>{uText(f)}</b></div></div>
        : <div key={i} className="sk-frag" style={{ ['--tc' as string]: TEACHERS[f.by].color }}>
          <div className="who"><i />{TEACHERS[f.by].name}<code>{f.trace?.task.replace(/^\S+\s/, '')}</code><span className="ttl">{f.trace?.title}</span><b>{uText(f)}</b></div>
          {f.lines.map((l, j) => <div key={j} className="ln" title={l.code}><Relaxed code={l.code} relaxed={l.relaxed} /></div>)}
        </div>)}
      {refs.length > 0 && <div className="sk-refs" title="rows of V that reference the employee to delete">
        <span className="rl-label">V · rows referencing 7</span>{refs.map(x => <span key={`${x.table}${x.id}`} className="ref">{x.table} {x.id}<code>{x.ref}</code></span>)}</div>}
      <Foot step={st.id} file={s.file} {...nav}><Lefts st={st} kinds={s.left} /></Foot>
    </div>
  }
  const code = committedCode(st).slice(...(s.code ?? [0, 99]))
  return <div className="sk-drawer">
    <div className="sk-dhead"><span className="rl-label">Committed code · {st.id}</span><Verdict st={st} /></div>
    <div className="sk-code" title="the run's values are struck, each with the slot it became">
      {code.map((l, i) => <div key={i} className={`ln ${l.tone === 'write' ? 'w' : ''}`}><Struck sk={sk} text={l.text} /></div>)}</div>
    <Foot step={st.id} file={s.file} {...nav}><Lefts st={st} kinds={s.left} /></Foot>
  </div>
}

function CheckDrawer({ sk, c, nav }: { sk: Skill; c: SkillCheck; nav: Nav }) {
  const st = stepRun(sk.caseId, c.step), r = st.replay
  if (c.kind === 'coverage') {
    const groups = st.groups.filter(g => st.inView[g.lib]), total = groups.reduce((a, g) => a + g.n, 0)
    return <div className="sk-drawer">
      <div className="sk-dhead"><span className="rl-label">In the run · {st.id}</span>
        <span><Att a="A1" /> read {r?.coverage.read} / {r?.coverage.of} rows <i className="bad">✗</i> → <Att a="A2" /> read all {r?.view.rows} <i className="ok">✓</i></span></div>
      <div className="rl-cov sk-cov" title="the rows of V by source, and how many A1 read">{groups.map(g => {
        const got = Math.min(g.n, st.a1Reads[g.lib] ?? 0), miss = got < g.n
        return <div key={g.lib} className={`seg ${miss ? 'is-miss' : 'is-full'}`} style={{ flex: Math.max(g.n, total * 0.3) }}>
          <i style={{ width: `${(got / g.n) * 100}%` }} /><span>{g.lib} <b>{g.n}</b>{miss ? ' ✗' : ' ✓'}</span></div>
      })}</div>
      <Foot step={st.id} file={c.file} {...nav} />
    </div>
  }
  if (c.kind === 'invariance') {
    const dec = leftOf(st).find(l => l.kind === 'decision'), inv = r?.invariance
    return <div className="sk-drawer">
      <div className="sk-dhead"><span className="rl-label">In the run · {st.id}</span>
        <span><Att a="A2" /> {inv?.test} → same top 6 · {inv?.text} <i className={inv?.ok ? 'ok' : 'bad'}>{inv?.ok ? '✓' : '✗'}</i></span></div>
      {dec && <div className="sk-nc is-dec"><span className="tch" style={{ ['--tc' as string]: TEACHERS[dec.by].color }}><i />{TEACHERS[dec.by].name}</span>
        <s>{dec.code}</s><small>its own decision · not copied, became this check</small></div>}
      <Foot step={st.id} file={c.file} {...nav}><span className="sk-note">Shuffling an attribute the task never names must not change the answer.</span></Foot>
    </div>
  }
  const refs = refRows(sk.caseId)
  return <div className="sk-drawer">
    <div className="sk-dhead"><span className="rl-label">In the run · {st.id}</span>
      <span><Att a="A1" /> left {refs.length} <i className="bad">✗</i> → <Att a="A2" /> moved {refs.length} to the manager <i className="ok">✓</i></span></div>
    <div className="sk-refs" title="rows of V that still reference the employee to delete">
      <span className="rl-label">V · rows referencing 7</span>{refs.map(x => <span key={`${x.table}${x.id}`} className="ref">{x.table} {x.id}<code>{x.ref}</code></span>)}</div>
    <Foot step={st.id} file={c.file} {...nav} />
  </div>
}

/* ---------- 2 · the skill: params, files, steps, checks ---------- */

interface Nav { onFile: (f: string) => void; onOpen: (s: string) => void; onGraph: (s: string) => void }

function SkillPanel({ sk, visible, open, onToggle, reveal, onOpen, onGraph, files, view, setView }: {
  sk: Skill; visible: boolean; open: Row | null; onToggle: (r: Row) => void; reveal: number | null; onOpen: (s: string) => void; onGraph: (s: string) => void
  files: SkillFile[]; view: string | null; setView: (f: string | null) => void
}) {
  const [copied, setCopied] = useState(false)
  const lits = useMemo(() => literalsIn(sk), [sk])
  // while distilling, `reveal` items are written: the steps, then the checks
  const P = 0
  const shown = (k: number) => reveal === null || k < reveal
  const file = files.find(f => f.path === view)
  const copy = () => { if (file) void navigator.clipboard?.writeText(file.text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400) }) }
  const download = () => {
    const a = document.createElement('a'), url = URL.createObjectURL(zipOf(sk))
    a.href = url; a.download = `${sk.id}.zip`; a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const nav: Nav = { onFile: setView, onOpen, onGraph }
  const line = (k: number, id: Row, n: ReactNode, title: string, expr: string, src: ReactNode, drawer: ReactNode) => {
    if (!shown(k)) return <div key={id} className="sk-row is-skel" aria-hidden="true"><span className="n">{n}</span><span className="bar" /><span className="bar b2" /></div>
    const on = reveal === null && open === id
    return <div key={id} className={`sk-item ${on ? 'is-open' : ''}`}>
      <button type="button" className={`sk-row fx-sk ${on ? 'is-sel' : ''}`} aria-expanded={on} onClick={() => onToggle(id)}>
        <span className="n">{n}</span><span className="t">{title}</span><code className="x"><Expr text={expr} /></code>{src}<span className="chev" aria-hidden="true">▸</span>
      </button>
      {on && drawer}
    </div>
  }
  const steps = sk.steps.map((s, i) => {
    const st = stepRun(sk.caseId, s.step)
    const frags = s.reads ? fragsOf(sk.caseId, st).filter(f => s.reads!.includes(f.read)) : []
    const src = <span className="src" title={s.reads ? frags.map(f => `${TEACHERS[f.by].name} · ${f.trace?.title ?? ''}`).join('\n') : `code the run committed in ${st.id}`}>
      {s.reads ? frags.map((f, j) => <i key={j} className="dot" style={{ background: TEACHERS[f.by].color }} />) : <Att a={st.replay?.a2 ? 'A2' : 'A1'} />}<em>{st.id}</em></span>
    return line(P + i, stepRow(i), i + 1, s.title, s.expr, src, <StepDrawer sk={sk} s={s} nav={nav} />)
  })
  const checks = sk.checks.map((c, i) => line(P + sk.steps.length + i, checkRow(c), <span className="ck">✓</span>, c.name, c.expr,
    <span className="src"><small>from</small><em>{c.step}</em></span>, <CheckDrawer sk={sk} c={c} nav={nav} />))
  return <Panel icon="filecode" title="Skill" expandable={false} className="sk-n2" bodyClassName="sk-doc-body"
    actions={<button type="button" className="tg-raw sk-dl" onClick={download} title={`the skill directory ${sk.id}/ as a .zip`}>⤓ Download</button>}>
    <div className="sk-doc">
      <Trajectory sk={sk} visible={visible} {...nav} />
      <div className="sk-title">
        <h3 title={sk.id}>{sk.id}</h3>
        {reveal !== null ? <span className="sk-lit is-busy"><span className="rl-spin" />distilling</span>
          : <span key={`lit-${sk.id}`} className={`sk-lit ${lits.length ? 'bad' : ''}`} title={lits.length ? `values of the run left: ${lits.join(', ')}` : "none of the run's values (struck below) is left in the steps, checks or scripts"}>
            {lits.length ? `✗ ${lits.length} literals` : '✓ 0 literals'}</span>}
      </div>
      <p className="sk-desc" title={sk.desc}>{sk.desc}</p>
      <div className="sk-sec">
        <div className="sk-sec-head"><span className="rl-label">Steps · {sk.steps.length}</span><small>▸ where a line comes from</small></div>
        {steps}
      </div>
      <div className="sk-sec">
        <div className="sk-sec-head"><span className="rl-label">Checks · {sk.checks.length}</span><small>from validation on V</small></div>
        {checks}
      </div>
    </div>
    {file && <div className="tg-rawpop sk-mdpop" role="dialog" aria-label={file.path}>
      <div className="sk-mdbar"><span className="path"><FileIco path={file.path} />{sk.id}/{file.path}</span>
        <button type="button" className="sk-copy" onClick={copy}>{copied ? 'Copied ✓' : 'Copy'}</button>
        <button type="button" className="sk-x" onClick={() => setView(null)} aria-label="Close">✕</button></div>
      <pre className={extOf(file.path) === 'json' ? 'is-jsonl' : ''}>{extOf(file.path) === 'json'
        ? file.text.trimEnd().split('\n').map((l, i) => <div key={i} className="rec">{highlight(l, 'json')}</div>)
        : highlight(file.text, extOf(file.path))}</pre>
    </div>}
  </Panel>
}

/* ---------- the page ---------- */

export function RelaySkillPage({ hidden }: { hidden: boolean }) {
  const { state, status, dispatch, stop, showPath } = useRelay()
  const { setPage } = useWorkbench()
  // the skill shown: the task of the Execution page when the page opens, then whatever is picked here
  const [caseId, setCaseId] = useState<CaseId>(state.caseId)
  const caseRef = useRef(state.caseId)
  caseRef.current = state.caseId
  useEffect(() => { if (!hidden) setCaseId(caseRef.current) }, [hidden])
  const sk = skillOf(caseId)
  // one line open at a time, per skill; the line that shows the run's values struck is open at first
  const [open, setOpen] = useState<Record<CaseId, Row | null>>(() => ({ spotify: stepRow(skillOf('spotify').open), chinook: stepRow(skillOf('chinook').open) }))
  const toggle = (r: Row) => setOpen(x => ({ ...x, [caseId]: x[caseId] === r ? null : r }))
  // the file previewed over the skill (the tree on the left, or a script named in a line)
  const files = useMemo(() => filesOf(sk), [sk])
  const [view, setView] = useState<string | null>(null)
  useEffect(() => { setView(null) }, [caseId])

  // Distill again: "reading the run", then the params, the steps and the checks are written one by one
  const [reveal, setReveal] = useState<number | null>(null)
  const total = sk.steps.length + sk.checks.length
  useEffect(() => { setReveal(null) }, [caseId, hidden])
  useEffect(() => {
    if (reveal === null) return
    if (reveal >= total) { setReveal(null); return }
    const t = window.setTimeout(() => setReveal(r => (r === null ? null : r + 1)), reveal < 0 ? 700 : 650)
    return () => window.clearTimeout(t)
  }, [reveal, total])
  const distill = () => { if (!reduced()) setReveal(-1) }

  // the ↗ links: open the task's run on Execution (finished, the step picked) or its path on the Trace Graph
  const [jump, setJump] = useState<{ to: 'execution' | 'traces'; caseId: CaseId; step: string } | null>(null)
  const go = (to: 'execution' | 'traces', step: string) => {
    if (state.caseId !== caseId) dispatch({ type: 'SELECT_CELL', caseId, mode: to === 'execution' ? 'replay' : state.mode })
    else if (to === 'execution') {
      if (state.mode !== 'replay') dispatch({ type: 'SET_MODE', mode: 'replay' })
      if (!isPristine(state)) dispatch({ type: 'RESET' })
    }
    setJump({ to, caseId, step })
  }
  useEffect(() => {
    if (!jump || state.caseId !== jump.caseId) return
    if (jump.to === 'execution') {
      if (state.mode !== 'replay' || !isPristine(state)) return
      if (status === 'idle') stop()
      dispatch({ type: 'SET_STEP', step: jump.step })
      setPage('execution')
    } else {
      showPath(jump.step, 'Skill')
      setPage('traces')
    }
    setJump(null)
  }, [jump, state, status, stop, dispatch, showPath, setPage])

  return <main className={`workbench workbench-relay workbench-skill ${reveal !== null ? 'sk-distilling' : ''}`} id="library-page" role="tabpanel" aria-labelledby="library-tab" hidden={hidden}>
    <div className="col"><SkillsPanel sk={sk} onPick={setCaseId} distilling={reveal !== null} onDistill={distill}
      files={files} view={view} onFile={setView} /></div>
    <div className="col"><SkillPanel sk={sk} visible={!hidden} open={open[caseId]} onToggle={r => { if (reveal === null) toggle(r) }} reveal={reveal}
      onOpen={s => go('execution', s)} onGraph={s => go('traces', s)} files={files} view={view} setView={setView} /></div>
  </main>
}
