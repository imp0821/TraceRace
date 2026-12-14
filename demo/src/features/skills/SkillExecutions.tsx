import { useState } from 'react'
import { Icon } from '../../components/common/Icon'
import type { SkillExecution, SkillReview } from '../../runtime/skills'
import { reviewLabel } from './EvolutionEvidence'
import { excerpt } from './skillPresentation'

export const RUN_LIMIT = 50
const previewRows = 4
const started = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function SkillExecutions({ version, runs, reviews, loading, error, onRetry, onDetail }: {
  version: number; runs: SkillExecution[]; reviews: SkillReview[]; loading: boolean; error: string
  onRetry: () => void; onDetail: (run: SkillExecution) => void
}) {
  const [selected, setSelected] = useState(version)
  const [expanded, setExpanded] = useState(false)
  const versions = [...new Set([version, ...runs.map(run => run.skillVersion)])].sort((a, b) => b - a)
  const rows = runs.filter(run => run.skillVersion === selected)
  const samePrompt = !!rows.length && rows.every(run => run.prompt === rows[0].prompt)
  return <section className="skill-executions" aria-label="Executions using this skill">
    <div className="skill-section-heading"><h3>Executions using v{selected}</h3>
      {versions.length > 1 && <select className="skill-select" aria-label="Execution version" value={selected} onChange={event => {
        setSelected(Number(event.target.value)); setExpanded(false)
      }}>{versions.map(v => <option key={v} value={v}>v{v}</option>)}</select>}
    </div>
    {error ? <p className="skill-error" role="alert">{error} <button type="button" className="skills-text-button" onClick={onRetry}>Retry</button></p>
      : loading && !runs.length ? <p className="skill-muted" role="status">Loading executions…</p>
      : !rows.length ? <p className="skill-muted">{runs.length >= RUN_LIMIT ? `No executions using v${selected} in the latest ${RUN_LIMIT} runs.` : `No executions recorded for v${selected}.`}</p>
      : <>
        {samePrompt && <p className="skill-run-task" title={rows[0].prompt}>{excerpt(rows[0].prompt.split('\n').find(s => s.trim()) ?? '', 100)}</p>}
        <table className="skill-runs-table"><thead><tr><th scope="col">Run</th><th scope="col">Started</th>
          <th scope="col" title="Accepted / recorded verification decisions">Checks</th><th scope="col">Result</th></tr></thead>
          <tbody>{(expanded ? rows : rows.slice(0, previewRows)).map(run => {
            const checks = (run.verifications ?? []).filter(item => item.decision)
            const accepted = checks.filter(item => item.decision.toUpperCase() === 'ACCEPT').length
            const review = reviewLabel(reviews.find(item => item.runId === run.runId))
            return <tr key={run.runId}><th scope="row">
              <button type="button" className="skill-run-link" aria-label={`Details for run ${run.runId}`} onClick={() => onDetail(run)}>
                <Icon name="chevron" size={13} /><code>{run.runId.slice(0, 8)}</code></button>
              {!samePrompt && <small title={run.prompt}>{excerpt(run.prompt, 65)}</small>}
            </th><td><time dateTime={run.createdAt} title={new Date(run.createdAt).toLocaleString()}>{started.format(new Date(run.createdAt))}</time></td>
              <td title={checks.length ? `${accepted} accepted of ${checks.length} verification decisions` : 'No verification decisions recorded'}>{checks.length ? `${accepted}/${checks.length}` : '—'}</td>
              <td><span className={`skill-run-status status-${run.status}`}><i aria-hidden="true" />{run.status.replace(/_/g, ' ')}</span>
                {!run.executionRequests && <small>{run.planningRequests ? 'Planning only' : 'Bound only'}</small>}
                {review && <small>{review}</small>}</td>
            </tr>
          })}</tbody></table>
        {rows.length > previewRows && <button type="button" className="skills-text-button skill-show-more" aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>{expanded ? 'Show fewer runs' : `Show ${runs.length === RUN_LIMIT ? 'latest' : 'all'} ${rows.length} runs`}</button>}
      </>}
  </section>
}
