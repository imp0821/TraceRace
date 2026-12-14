import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { distillSkill, pendingSkillJob, skillRequest, type SkillCatalog, type SkillJob, type SkillRun, type SkillSource, type TraceEvidence } from '../../runtime/skills'

export function TraceEvidenceContent({ url, cited = [] }: { url: string; cited?: string[] }) {
  const [data, setData] = useState<TraceEvidence>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setData(undefined); setError('')
    skillRequest<TraceEvidence>(url, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setData(value) })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message) })
    return () => controller.abort()
  }, [url, attempt])
  if (error) return <p className="skill-error" role="alert">{error} <button type="button" className="skills-text-button"
    onClick={() => setAttempt(value => value + 1)}>Retry</button></p>
  if (!data) return <p role="status">Loading trace…</p>
  return <div className="skill-trace-evidence">
    <details><summary>Trace context</summary><pre>{JSON.stringify(data.context, null, 2)}</pre></details>
    <h3>Events ({data.events.length})</h3>
    <ol>{data.events.map(event => <li key={event.id}><details>
      <summary><strong>{event.type}</strong> · {event.id}{cited.includes(event.id) && <span className="skill-citation">Cited</span>}</summary>
      <pre>{JSON.stringify(event.payload, null, 2)}</pre>
    </details></li>)}</ol>
  </div>
}

function EvidencePreview({ url }: { url: string }) {
  const [open, setOpen] = useState(false)
  return <details className="skill-evidence-preview" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Preview trace evidence</summary>
    {open && <TraceEvidenceContent key={url} url={url} />}
  </details>
}

export function SkillDistillation({ activeRunId, job, onJob, onClose }: {
  activeRunId?: string
  job: SkillJob | null
  onJob: (job: SkillJob) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [runs, setRuns] = useState<SkillRun[]>([])
  const [runId, setRunId] = useState('')
  const [catalog, setCatalog] = useState<SkillCatalog>()
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [retry, setRetry] = useState(0)
  const submission = useRef<{ signature: string; id: string }>()
  const submittingRef = useRef(false)
  const busy = submitting || pendingSkillJob(job)

  useEffect(() => {
    dialog.current?.showModal()
    return () => dialog.current?.close()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setError('')
    skillRequest<SkillRun[]>('/runs?limit=200', { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      const completed = data.filter(run => run.status === 'completed')
      setRuns(completed)
      const preferred = pendingSkillJob(job) ? job!.runId : activeRunId
      setRunId(current => completed.some(run => run.id === current) ? current
        : completed.find(run => run.id === preferred)?.id ?? completed[0]?.id ?? '')
      if (!completed.length) setLoading(false)
    }).catch(reason => { if (!controller.signal.aborted) { setError(reason.message); setLoading(false) } })
    return () => controller.abort()
  }, [activeRunId, retry])

  useEffect(() => {
    if (!runId) return
    const controller = new AbortController()
    setCatalog(undefined); setSelected([]); setLoading(true); setError('')
    skillRequest<SkillCatalog>(`/runs/${runId}/skill-sources`, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      setCatalog(data)
      if (pendingSkillJob(job) && job?.runId === runId) setSelected(job.sourceIds)
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [runId, retry])

  useEffect(() => {
    if (job?.status === 'failed') submission.current = undefined
  }, [job])

  const toggle = (id: string) => setSelected(previous => previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id])
  const visible = (source: SkillSource) => `${source.title} ${source.description} ${source.traceId}`.toLowerCase().includes(query.toLowerCase())
  const submit = async () => {
    if (busy || submittingRef.current || !selected.length || !catalog?.configured) return
    submittingRef.current = true; setSubmitting(true); setError('')
    const signature = JSON.stringify([runId, [...selected].sort()])
    if (submission.current?.signature !== signature) submission.current = { signature, id: crypto.randomUUID() }
    try { onJob(await distillSkill(runId, selected, submission.current.id)) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to start distillation.') }
    finally { submittingRef.current = false; setSubmitting(false) }
  }

  return createPortal(<dialog ref={dialog} className="skill-source-dialog" aria-labelledby="skill-distill-title" onCancel={onClose}>
    <header><div><h2 id="skill-distill-title">Distill a skill from traces</h2><p>Select the execution traces to turn into reusable instructions.</p></div>
      <button type="button" className="icon-btn" aria-label="Close skill distillation" onClick={onClose}>×</button></header>
    <div className="skill-source-body">
      <label className="skill-run-select">Completed run
        <select value={runId} disabled={busy || !runs.length} onChange={event => setRunId(event.target.value)}>
          {!runs.length ? <option value="">No completed runs</option> : runs.map(run => <option key={run.id} value={run.id}>
            {run.id === activeRunId ? 'Current run · ' : ''}{run.prompt.slice(0, 100)} · {new Date(run.createdAt).toLocaleString()}
          </option>)}
        </select>
      </label>
      {error ? <p role="alert" className="skill-error">{error} <button type="button" className="skills-text-button" disabled={busy} onClick={() => setRetry(value => value + 1)}>Reload sources</button></p> : null}
      {loading ? <p role="status">Loading trace sources…</p> : !runs.length ? <p>Finish a task to select its traces and distill a skill.</p> : null}
      {catalog ? <>
        <div className="skill-source-controls"><input type="search" aria-label="Search trace sources" placeholder="Search traces…" value={query} onChange={event => setQuery(event.target.value)} />
          <span>{selected.length} of {catalog.sources.length} selected</span>
          <button type="button" className="skills-text-button" disabled={busy} onClick={() => setSelected([])}>Clear selection</button></div>
        {(['run', 'retrieved'] as const).map(origin => {
          const group = catalog.sources.filter(source => source.origin === origin)
          const displayed = group.filter(visible)
          return <section className="skill-source-group" key={origin} aria-label={origin === 'run' ? 'This run’s traces' : 'All retrieved traces'}>
            <header><h3>{origin === 'run' ? 'This run’s traces' : 'All retrieved traces'} <span>{group.length}</span></h3>
              <button type="button" className="skills-text-button" disabled={busy || !displayed.length}
                onClick={() => setSelected(previous => [...new Set([...previous, ...displayed.map(source => source.id)])])}>Select {query ? 'visible' : 'all'}</button></header>
            {!group.length ? <p>{origin === 'run' ? 'No execution traces were recorded.' : 'This run did not retrieve any historical traces.'}</p>
              : !displayed.length ? <p>No matching traces.</p> : displayed.map(source => <article className="skill-source-row" key={source.id}>
                <label><input type="checkbox" checked={selected.includes(source.id)} disabled={busy} onChange={() => toggle(source.id)} />
                  <span><strong>{source.title}</strong><small>{source.description}</small></span></label>
                <div className="skill-source-meta">{origin === 'run' ? `${source.eventCount} events` : `${source.traceId} · Retrieved for ${source.subtaskIds.join(', ')}`}
                  {source.usedForGuidance ? ' · Used for guidance' : ''}</div>
                <EvidencePreview url={`/runs/${runId}/skill-source?source_id=${encodeURIComponent(source.id)}`} />
              </article>)}
          </section>
        })}
        {!catalog.configured ? <p role="alert" className="skill-error">{catalog.message}</p> : null}
      </> : null}
    </div>
    <footer><div><strong>{catalog?.model ?? 'Distillation model not configured'}</strong><small>Saved as a draft with the selected trace evidence.</small>
      {pendingSkillJob(job) ? <span role="status">{job?.status === 'queued' ? 'Queued…' : 'Distilling…'} You can close this dialog.</span>
        : job?.status === 'failed' ? <span role="alert" className="skill-error">{job.error}</span> : job?.status === 'completed' && job.skillId ? <span role="status">Skill saved. Close to view it in the library.</span> : null}</div>
      <button type="button" className="skills-button skills-button-primary" disabled={busy || loading || !selected.length || !catalog?.configured} onClick={() => void submit()}>
        {busy ? 'Distilling…' : `Distill ${selected.length || ''} selected trace${selected.length === 1 ? '' : 's'}`}
      </button></footer>
  </dialog>, document.body)
}
