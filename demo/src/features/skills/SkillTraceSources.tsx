import { useState } from 'react'
import { Icon } from '../../components/common/Icon'
import type { SavedSkill, SkillSource } from '../../runtime/skills'
import { TraceEvidenceContent } from './SkillDistillation'
import { SkillReadDialog } from './SkillReadDialog'
import { excerpt, skillTitle } from './skillPresentation'

function groupTitle(sources: SkillSource[]) {
  const first = sources[0]
  if (first.origin === 'retrieved' && first.title.includes('/')) {
    const path = first.title.split('/').filter(Boolean)
    const collection = path[0].toLowerCase() === 'mcpmark' ? 'MCPMark' : path[0]
    return collection + ' · ' + skillTitle(path[path.length - 1])
  }
  const whole = sources.find(source => !source.subtaskIds?.length)
  if (whole?.title) return whole.title
  if (sources.length === 1 && first.title) return first.title
  return first.origin === 'run' ? 'Execution trace' : 'Retrieved trace'
}

function groupSummary(sources: SkillSource[]) {
  const whole = sources.find(source => !source.subtaskIds?.length && source.description)
  if (whole) return excerpt(whole.description, 110)
  if (sources.length < 2) return ''
  return sources.slice(0, 2).map(source => source.title.replace(/^S\d+\s*[:·–-]\s*/i, '')).join(' · ')
}

const segmentCount = (n: number) => n + (n === 1 ? ' segment' : ' segments')

function TraceSegment({ source, skill, initialOpen }: { source: SkillSource; skill: SavedSkill; initialOpen: boolean }) {
  const [open, setOpen] = useState(initialOpen)
  return <details className="skill-trace-segment" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{source.title || source.id}</summary>
    {open && <div>
      {source.description && <p className="skill-task-text">{source.description}</p>}
      <TraceEvidenceContent url={`/skills/${encodeURIComponent(skill.id)}/source?source_id=${encodeURIComponent(source.id)}`}
        cited={skill.content.evidence?.filter(item => item.source_id === source.id).flatMap(item => item.event_ids)} />
    </div>}
  </details>
}

export function SkillTraceSources({ skill }: { skill: SavedSkill }) {
  const groups = new Map<string, SkillSource[]>()
  for (const source of skill.sources) {
    const key = source.traceId || source.id
    const group = groups.get(key)
    if (group) group.push(source)
    else groups.set(key, [source])
  }
  const [detail, setDetail] = useState<{ trace?: string }>()
  const entries = [...groups]
  return <section className="skill-source-traces" aria-label="Source traces">
    <div className="skill-section-heading"><h3>Source traces</h3>
      {!!entries.length && <button type="button" className="skills-text-button" onClick={() => setDetail({})}>View {segmentCount(skill.sources.length)}</button>}
    </div>
    {entries.length ? <ul className="skill-trace-list">{entries.slice(0, 3).map(([id, sources]) => {
      const summary = groupSummary(sources)
      return <li key={id}><button type="button" onClick={() => setDetail({ trace: id })}>
        <Icon name="workflow" size={20} /><span className="skill-trace-label"><strong>{groupTitle(sources)}</strong>
          {summary && <span className="skill-trace-summary">{summary}</span>}
          <small><code>{id.slice(0, 8)}</code><span>·</span>{segmentCount(sources.length)}</small></span>
        <Icon name="chevron" size={15} />
      </button></li>
    })}</ul> : <p className="skill-muted">No source traces recorded.</p>}
    {detail && <SkillReadDialog title={detail.trace ? 'Trace details' : 'Source traces'} subtitle={skill.name} onClose={() => setDetail(undefined)}>
      {entries.filter(([id]) => !detail.trace || id === detail.trace).map(([id, sources]) => <section key={id} className="skill-trace-group">
        <h3>{groupTitle(sources)}</h3>
        <p className="skill-muted">{sources[0].origin === 'run' ? 'Run trace' : 'Retrieved trace'} · {segmentCount(sources.length)}<br /><code>{id}</code></p>
        {sources.map(source => <TraceSegment key={source.id} source={source} skill={skill} initialOpen={!!detail.trace && sources.length === 1} />)}
      </section>)}
    </SkillReadDialog>}
  </section>
}
