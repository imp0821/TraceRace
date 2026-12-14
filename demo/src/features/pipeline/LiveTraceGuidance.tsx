import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbench } from '../../app/WorkbenchContext'
import { EmptyState, Panel } from '../../components/common/Panel'
import { activeRunOf, currentSubtask, resolveAttempt, subtasksOf } from '../../domain/selectors'
import type { LiveGuidance } from '../../domain/types'
import './live-guidance.css'

const artifactUrl = (run: string, step: string, artifact: string, attempt = 1) => `/api/runs/${encodeURIComponent(run)}/guidance/${encodeURIComponent(step)}/${artifact}?attempt=${attempt}`

export type GuidanceDetail = { kind: 'sources' | 'experience'; subtaskId: string; attemptId?: string }
type GuidancePanelProps = { subtaskId?: string; attemptId?: string; onClose?: () => void }

export function LiveGuidanceDialog({ detail, onClose }: { detail: GuidanceDetail; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    return () => {
      dialog.close()
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [])
  return createPortal(<dialog ref={ref} className="live-guidance-dialog"
    aria-label={detail.kind === 'sources' ? 'Retrieved Trace Sources' : 'Distilled Experience'}
    onKeyDown={event => {
      if (event.key !== 'Tab') return
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], summary, [tabindex="0"]'))
        .filter(element => element.getClientRects().length > 0)
      const first = controls[0], last = controls[controls.length - 1]
      if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target?.focus()
      }
    }}
    onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    {detail.kind === 'sources' ? <LiveTraceSources subtaskId={detail.subtaskId} attemptId={detail.attemptId} onClose={onClose} />
      : <LiveExperience subtaskId={detail.subtaskId} attemptId={detail.attemptId} onClose={onClose} />}
  </dialog>, document.body)
}

export function guidanceLabel(item?: LiveGuidance) {
  if (!item) return 'Waiting for this subtask'
  if (item.phase === 'failed') return 'Preparation failed'
  if (item.phase === 'skipped') return 'No experience applied'
  if (item.sourceAttemptId) return `Reusing experience from attempt ${item.sourceAttemptNumber}`
  if (item.applied) return 'Experience applied'
  if (item.phase === 'ready' && item.purpose === 'verification') return 'Experience ready for verification'
  return { retrieving: 'Retrieving traces', distilling: 'Distilling experience', ready: 'Experience ready' }[item.phase]
}

export function LiveTraceSources({ subtaskId, attemptId, onClose }: GuidancePanelProps = {}) {
  const { domain, state, view } = useWorkbench()
  const run = activeRunOf(domain)
  const steps = subtasksOf(domain)
  const step = currentSubtask(domain, subtaskId ?? state.view.currentSubtaskId)
  const attempt = resolveAttempt(domain, step.id, attemptId ?? state.view.attemptSelection[step.id])
  const item = domain.backend?.guidanceByAttempt?.[attempt?.id ?? ""] ?? domain.backend?.guidance?.[step.id]
  return <Panel icon="database" title="Retrieved Trace Sources" className="library-panel" bodyClassName="live-guidance-body" expandable={!onClose}
    actions={onClose && <button type="button" className="icon-btn" autoFocus onClick={onClose} aria-label="Close details">×</button>}>
    {!onClose && <nav className="live-step-picker" aria-label="Inspect subtask traces">{steps.map(s => <button key={s.id} type="button" className="btn btn-outline btn-xs"
      aria-pressed={s.id === step.id} onClick={() => view({ type: 'SELECT_SUBTASK', subtaskId: s.id })}>{s.id}</button>)}</nav>}
    <h3>{step.id} · {step.label}</h3>
    <p role="status">{guidanceLabel(item)}</p>
    {item?.query && <details><summary>Retrieval query</summary><pre>{item.query}</pre></details>}
    {item?.candidateCount !== undefined && <p className="footnote">{item.candidateCount} candidates · {item.fragments?.length ?? 0} selected fragments · {item.stepCount ?? 0} execution steps</p>}
    {item?.fallback && <p className="warn-line">{item.fallback}</p>}
    {item?.reason && <p className={item.phase === 'failed' ? 'warn-line' : 'footnote'}>{item.reason}</p>}
    {item?.fragments?.map(fragment => <article className="live-source-card" key={fragment.fragmentId}>
      <strong>{fragment.title}</strong><p>{fragment.instruction}</p>
      <dl><dt>Source task</dt><dd>{fragment.taskId}</dd><dt>Trace</dt><dd><code>{fragment.traceId}</code></dd>
        <dt>Execution step IDs</dt><dd>{fragment.stepIds.join(', ')}</dd><dt>Tools</dt><dd>{fragment.tools.join(', ') || 'No tool calls'}</dd>
        {fragment.relevance !== undefined && <><dt>Cosine similarity</dt><dd>{fragment.relevance.toFixed(3)}</dd></>}
        {fragment.utilityAtRetrieval !== undefined && <>
          <dt>Utility at retrieval</dt><dd>{fragment.utilityAtRetrieval.toFixed(3)}</dd>
          <dt>Latest utility</dt><dd>{(domain.utility[fragment.traceId]?.value ?? fragment.utilityAtRetrieval).toFixed(3)}</dd>
        </>}
        {fragment.rankScore !== undefined && <><dt>Ranking score</dt><dd>{fragment.rankScore.toFixed(3)}</dd></>}
      </dl>
      {Object.values(domain.utilityLedger).filter(feedback => feedback.runId === run?.id &&
        feedback.subtaskId === step.id && feedback.traceId === fragment.traceId &&
        feedback.sourceAttemptId === (item.sourceAttemptId ?? attempt?.id)).map(feedback =>
        <p className="footnote" key={feedback.id}>
          {feedback.oldValue.toFixed(3)} → {feedback.newValue.toFixed(3)} ({feedback.delta >= 0 ? '+' : ''}{feedback.delta.toFixed(3)})
          {' · '}{feedback.subtaskId} · {feedback.outcome === 'success' ? 'Replay succeeded' :
            feedback.failureKind === 'execution' ? 'Replay exhausted: execution failed' : 'Verifier rejected the final attempt'}
          {' · '}{feedback.traceCount} cited traces share this feedback.
        </p>)}
      <p className="footnote">{fragment.taskVerified ? 'Source task passed verification.' : 'Source task was not verified.'} Individual steps may include intermediate errors.</p>
    </article>)}
    {run && item?.retrievalEndedAt !== undefined && <div className="step-details-links">
      <a className="link-btn" download href={artifactUrl(run.id, step.id, 'retrieval.json', attempt?.ordinal)}>Download retrieval record</a>
      <a className="link-btn" download href={artifactUrl(run.id, step.id, 'native-evidence.json', attempt?.ordinal)}>Download source steps</a>
    </div>}
    {!item && <EmptyState title="No retrieval yet" hint="Sources appear when this subtask retrieves traces." />}
  </Panel>
}

export function LiveExperience({ subtaskId, attemptId, onClose }: GuidancePanelProps = {}) {
  const { domain, state } = useWorkbench()
  const run = activeRunOf(domain)
  const step = currentSubtask(domain, subtaskId ?? state.view.currentSubtaskId)
  const attempt = resolveAttempt(domain, step.id, attemptId ?? state.view.attemptSelection[step.id])
  const item = domain.backend?.guidanceByAttempt?.[attempt?.id ?? ""] ?? domain.backend?.guidance?.[step.id]
  const lesson = item?.experience
  return <Panel icon="layers" title="Distilled Experience" className="library-panel" bodyClassName="live-guidance-body" expandable={!onClose}
    actions={onClose && <button type="button" className="icon-btn" autoFocus onClick={onClose} aria-label="Close details">×</button>}>
    <h3>{step.id} · {step.label}</h3>
    <p role="status">{guidanceLabel(item)}{item?.model ? ` · ${item.model}` : ''}</p>
    {item?.reason && <p className={item.phase === 'failed' ? 'warn-line' : 'footnote'}>{item.reason}</p>}
    {lesson ? <>
      {lesson.objective && <p className="live-lesson-objective">{lesson.objective}</p>}
      <p className="footnote">{item.applied ? 'This experience was provided to the student before execution.' : item.purpose === 'verification' ? 'Prepared alongside execution for the verifier. The running student keeps its original inputs.' : 'This experience has not been applied.'}</p>
      {!!lesson.context_basis?.length && <section className="live-lesson-section"><h3>Current context</h3>
        <ul>{lesson.context_basis.map((basis, i) => <li key={i}>{basis.implication}</li>)}</ul></section>}
      {lesson.initial_gap && <section className="live-lesson-section"><h3>Added guidance</h3><p>{lesson.initial_gap}</p></section>}
      {([['Preconditions', lesson.preconditions], ['Procedure', lesson.procedure], ['Pitfalls', lesson.pitfalls], ['Completion checks', lesson.checks]] as const)
        .map(([title, items]) => !!items?.length && <section className="live-lesson-section" key={title}><h3>{title}</h3><ol>{items.map((text, i) => <li key={i}>{text}</li>)}</ol></section>)}
      {!!lesson.recovery?.length && <section className="live-lesson-section"><h3>Conditional recovery</h3>
        <p className="footnote">Use these historical repair methods only if the stated condition occurs.</p>
        <ol>{lesson.recovery.map((rule, i) => <li key={i}>If {rule.trigger}: {rule.correction} Confirm: {rule.check}</li>)}</ol></section>}
      <details><summary>Evidence references</summary><ul>{lesson.evidence.map(ref => <li key={ref.trace_id}><code>{ref.trace_id}</code> · execution steps {ref.step_ids.join(', ')}</li>)}</ul></details>
      {run && <div className="step-details-links"><a className="link-btn" download href={artifactUrl(run.id, step.id, 'distillation/experience.json', attempt?.ordinal)}>Download experience JSON</a>
        <a className="link-btn" download href={artifactUrl(run.id, step.id, 'distillation/student-experience.txt', attempt?.ordinal)}>Download rendered experience</a></div>}
      <p className="footnote">Replay uses the experience prepared alongside the first execution of this subtask.</p>
    </> : <EmptyState icon={item?.phase === 'distilling' ? 'spinner' : 'layers'} title={item?.phase === 'distilling' ? `${item.model ?? 'Configured model'} is distilling…` : 'No experience yet'}
      hint="The procedure, pitfalls and completion checks will appear here." />}
  </Panel>
}
