import { useEffect, useState } from 'react'
import { Icon } from '../../components/common/Icon'
import type { Run } from '../../domain/types'
import { skillRequest, type SavedSkill, type SkillExecution, type SkillRevision } from '../../runtime/skills'
import { SuggestionEvidence } from './EvolutionEvidence'
import { SkillReadDialog } from './SkillReadDialog'
import { compareSkillLines, compareSkillTexts, knownSkillTexts, rememberSkillText, type SkillChange, type SkillDiffLine } from './skillVersions'

function ChangedText({ text, other }: { text: string; other?: string }) {
  if (!other) return <>{text}</>
  const words = text.split(/(\s+)/)
  const compare = other.split(/(\s+)/)
  const commonLength = Math.min(words.length, compare.length)
  let start = 0, end = 0
  while (start < commonLength && words[start] === compare[start]) start++
  while (end < commonLength - start && words[words.length - 1 - end] === compare[compare.length - 1 - end]) end++
  return <>{words.slice(0, start).join('')}<mark>{words.slice(start, words.length - end).join('')}</mark>{words.slice(words.length - end).join('')}</>
}

function ChangeRows({ change }: { change: SkillChange }) {
  const single = change.before.length === 1 && change.after.length === 1
  return <div className="skill-change"><h4>{change.section}</h4>
    {change.before.length > 0 && <div className="skill-change-line removed"><b aria-label="Removed">−</b>
      <span><ChangedText text={change.before.join('\n')} other={single ? change.after[0] : undefined} /></span></div>}
    {change.after.length > 0 && <div className="skill-change-line added"><b aria-label="Added">+</b>
      <span><ChangedText text={change.after.join('\n')} other={single ? change.before[0] : undefined} /></span></div>}
  </div>
}

function DiffLines({ lines }: { lines: SkillDiffLine[] }) {
  return <div className="skill-file-diff">{lines.map(line =>
    <div className={`skill-file-line ${line.kind}`} key={line.kind + line.number}>
      <span className="skill-line-number" aria-label={`${line.kind === 'added' ? 'New' : 'Old'} line ${line.number}`}>{line.number}</span>
      <b aria-label={line.kind}>{line.kind === 'added' ? '+' : '−'}</b>
      <code>{line.text}{line.noNewline && <small className="skill-diff-eof">No newline at end of file</small>}</code>
    </div>
  )}</div>
}

function VersionPair({ skill, from, to, fromRun, toRun, revisions }: {
  skill: SavedSkill; from: number; to: number; fromRun?: string; toRun?: string; revisions: SkillRevision[]
}) {
  const [diff, setDiff] = useState<{ hunks: SkillDiffLine[][]; sections: string[] }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const fromSaved = revisions.some(r => r.version === from)
  const toSaved = revisions.some(r => r.version === to)
  useEffect(() => {
    const controller = new AbortController()
    const texts = knownSkillTexts(skill.id)
    const read = async (version: number, savedVersion: boolean, runId?: string) => {
      if (version === skill.version) return skill.markdown
      if (savedVersion) {
        const saved = await skillRequest<SavedSkill>(`/skills/${encodeURIComponent(skill.id)}/versions/${version}`, { signal: controller.signal })
        return saved.markdown
      }
      const cached = texts.get(version)
      if (cached) return cached
      if (runId) {
        const run = await skillRequest<Pick<Run, 'skill'>>(`/runs/${encodeURIComponent(runId)}`, { signal: controller.signal })
        const snapshot = run.skill
        if (snapshot?.id === skill.id && snapshot.version === version && snapshot.markdown) {
          if (!controller.signal.aborted) rememberSkillText(snapshot)
          return snapshot.markdown
        }
      }
      throw new Error(`The saved text for v${version} is unavailable.`)
    }
    setDiff(undefined); setError('')
    Promise.all([read(from, fromSaved, fromRun), read(to, toSaved, toRun)]).then(([before, after]) => {
      if (!controller.signal.aborted) setDiff({ hunks: compareSkillLines(before, after),
        sections: [...new Set(compareSkillTexts(before, after).map(change => change.section))] })
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message) })
    return () => controller.abort()
  }, [skill.id, skill.version, skill.markdown, from, to, fromRun, toRun, fromSaved, toSaved, retry])

  if (error) return <p className="skill-error" role="alert">{error} <button className="skills-text-button" type="button"
    onClick={() => setRetry(value => value + 1)}>Retry</button></p>
  if (!diff) return <p className="skill-muted" role="status">Loading version text…</p>
  const first = diff.hunks[0] ?? []
  const preview = (['removed', 'added'] as const).flatMap(kind => first.filter(line => line.kind === kind).slice(0, 2))
  const evidence = revisions.filter(r => r.version > from && r.version <= to && r.runId && r.changes.length)
  return <>
    <div className="skill-file-heading"><Icon name="document" size={17} /><strong>SKILL.md</strong></div>
    {first.length ? <div className="skill-file-preview"><DiffLines lines={preview} /></div>
      : <p className="skill-muted">No content changes between these versions.</p>}
    {(first.length > 0 || evidence.length > 0) && <button className="skills-text-button skill-show-more" type="button" onClick={() => setExpanded(true)}>View full diff</button>}
    {expanded && <SkillReadDialog title="SKILL.md changes" subtitle={`${skill.name} · v${from} → v${to}`}
      onClose={() => setExpanded(false)}>
      {!!diff.sections.length && <p className="skill-diff-sections">{diff.sections.join(' · ')}</p>}
      {diff.hunks.length ? diff.hunks.map((lines, index) => <DiffLines key={index} lines={lines} />)
        : <p className="skill-muted">No content changes between these versions.</p>}
      {evidence.map(r => r.changes.map((change, index) =>
        <details key={`${r.version}/${index}`} className="skill-revision-evidence">
          <summary>v{r.parent} → v{r.version} · revision evidence</summary>
          <p>Run {r.runId!.slice(0, 8)} used v{r.observedVersion ?? r.parent}.</p>
          <ChangeRows change={{ section: 'Revised step', before: [change.before], after: change.after ? [change.after] : [] }} />
          <SuggestionEvidence runId={r.runId!} suggestion={change} />
        </details>))}
    </SkillReadDialog>}
  </>
}

export function VersionDifferences({ skill, runs, loading, error, onRetry, revisions }: {
  skill: SavedSkill; runs: SkillExecution[]; loading: boolean; error: string; onRetry: () => void; revisions: SkillRevision[]
}) {
  const [saved] = useState(() => [...knownSkillTexts(skill.id).keys()])
  const versions = [...new Set([skill.version, ...saved, ...revisions.map(r => r.version), ...runs.map(run => run.skillVersion)])]
    .filter(version => Number.isSafeInteger(version) && version > 0 && version <= skill.version).sort((a, b) => a - b)
  const [choice, setChoice] = useState<{ from: number; to: number }>()
  const from = choice && versions.includes(choice.from) ? choice.from : versions[versions.length - 2]
  const to = choice && versions.includes(choice.to) ? choice.to : skill.version
  const summary = skill.version === 1 ? 'Original version' : skill.manuallyEdited ? 'Manually edited' : 'Saved version'
  const savedAt = skill.updatedAt ?? skill.createdAt

  return <section className="version-comparison" aria-label="Version changes">
    <div className="skill-section-heading"><h3>Version changes</h3></div>
    {versions.length > 1 ? <>
      <div className="skill-version-pickers">
        <label>From<select className="skill-select" aria-label="From version" value={from} onChange={event => {
          const value = Number(event.target.value)
          setChoice({ from: value, to: value < to ? to : versions[versions.indexOf(value) + 1] })
        }}>{versions.slice(0, -1).map(version => <option key={version} value={version}>v{version}</option>)}</select></label>
        <span aria-hidden="true">→</span>
        <label>To<select className="skill-select" aria-label="To version" value={to} onChange={event => {
          const value = Number(event.target.value)
          setChoice({ from: from < value ? from : versions[versions.indexOf(value) - 1], to: value })
        }}>{versions.slice(1).map(version => <option key={version} value={version}>v{version}</option>)}</select></label>
      </div>
      <VersionPair key={`${from}/${to}`} skill={skill} from={from} to={to} revisions={revisions}
        fromRun={runs.find(run => run.skillVersion === from)?.runId}
        toRun={runs.find(run => run.skillVersion === to)?.runId} />
    </> : <div className="skill-single-version">
      <div className="skill-file-heading"><Icon name="document" size={17} /><strong>SKILL.md</strong><span className="skill-version-number">v{skill.version}</span></div>
      <p className="skill-release-title">{summary}</p>
      <dl><dt>{skill.updatedAt ? 'Updated' : 'Created'}</dt><dd><time dateTime={savedAt} title={new Date(savedAt).toLocaleString()}>
        {new Date(savedAt).toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' })}</time></dd>
        <dt>Distilled by</dt><dd>{skill.model}</dd></dl>
      {skill.version > 1 && loading ? <p role="status">Checking run snapshots…</p>
        : skill.version > 1 && error ? <p role="alert" className="skill-error">Run snapshots unavailable. <button type="button" className="skills-text-button" onClick={onRetry}>Retry</button></p>
          : skill.version > 1 && <p className="skill-muted">No earlier version text is available to compare.</p>}
    </div>}
  </section>
}
