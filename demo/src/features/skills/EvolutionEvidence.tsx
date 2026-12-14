import { useEffect, useState } from 'react'
import { skillRequest, type RuleObservation, type SkillReview, type StepSuggestion } from '../../runtime/skills'

const outcomeLabel: Record<RuleObservation['outcome'], string> = {
  passed: 'Checked and passed', failed: 'Checked and failed',
  not_triggered: 'Not triggered', unverified: 'Insufficient evidence',
}

export function reviewLabel(review?: SkillReview) {
  if (!review) return ''
  if (!review.report) return ['completed', 'failed', 'blocked'].includes(review.status) ? 'Review pending' : ''
  if (review.report.candidateVersion) return `Proposed v${review.report.candidateVersion}`
  const tested = review.report.observations.filter(o => o.testingSteps?.length)
  if (tested.length) return [...new Set(tested.map(o => outcomeLabel[o.outcome]))].join(' · ')
  return review.report.suggestions.some(s => s.disposition === 'supported') ? 'Step supported' : 'Reviewed'
}

type TraceEvent = { sequence: number; type: string; payload: unknown }

export function EventEvidence({ runId, events }: { runId: string; events: number[] }) {
  const [selected, select] = useState<number>()
  const [record, setRecord] = useState<TraceEvent>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (selected === undefined) return
    const controller = new AbortController()
    setError(''); setRecord(undefined)
    skillRequest<{ events: TraceEvent[] }>(`/runs/${encodeURIComponent(runId)}/events?after=${selected - 1}&limit=1`,
      { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      if (data.events[0]?.sequence !== selected) throw new Error('The cited event is unavailable.')
      setRecord(data.events[0])
    }).catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [runId, selected, retry])
  if (!events.length) return null
  return <div className="skill-event-evidence">
    <div className="skill-event-links" aria-label="Cited trace events">{events.map(id =>
      <button type="button" className="skills-text-button" key={id} aria-pressed={selected === id}
        onClick={() => select(current => current === id ? undefined : id)}>Event {id}</button>)}</div>
    {selected !== undefined && (error ? <p role="alert">{error} <button className="skills-text-button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>
      : record?.sequence === selected ? <details open key={selected}><summary>{record.type} · {selected}</summary>
        <pre>{JSON.stringify(record.payload, null, 2)}</pre></details> : <p role="status">Loading event…</p>)}
  </div>
}

export function SuggestionEvidence({ suggestion, runId, validEvents }: {
  suggestion: StepSuggestion; runId: string; validEvents?: number[]
}) {
  return <div className="skill-revision-evidence">
    {suggestion.scope && <p><strong>Scope</strong> · {suggestion.scope}</p>}
    <p>{suggestion.reason}</p>
    {suggestion.decisionReason && <p>{suggestion.decisionReason}</p>}
    <EventEvidence runId={runId} events={[...new Set(suggestion.events.filter(n => !validEvents || validEvents.includes(n)))]} />
  </div>
}

export function ReviewEvidence({ review }: { review: SkillReview }) {
  const report = review.report
  if (!report) return <p className="skill-muted">{reviewLabel(review) || 'Waiting for execution.'}</p>
  const suggestions = report.suggestions
  const checks = report.observations
  return <div className="skill-revision-evidence">
    {report.note && <p>{report.note}</p>}
    {report.candidateVersion && <p>Loaded v{review.version} · proposed v{report.candidateVersion}</p>}
    {checks.map((o, i) => <details key={i} open={checks.length === 1}>
      <summary>{outcomeLabel[o.outcome]} · {o.requirement}</summary>
      <p>{o.reason}{o.repairEvents.length > 0 && ' Includes evidence from a rejected attempt and its repair.'}</p>
      <EventEvidence runId={review.runId} events={o.events} />
    </details>)}
    {suggestions.map((s, i) => <details key={i}>
      <summary>{s.disposition === 'supported' ? 'Existing step supported' : s.disposition === 'withheld' ? 'Suggestion withheld' : 'Checked revision'} · {s.before}</summary>
      {s.after && <p>{s.after}</p>}
      <SuggestionEvidence suggestion={s} runId={review.runId} validEvents={checks.flatMap(o => o.events)} />
    </details>)}
  </div>
}
