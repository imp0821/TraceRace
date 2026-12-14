import { useEffect, useRef, useState } from 'react'
import { useWorkbench } from '../../app/WorkbenchContext'
import { Icon } from '../../components/common/Icon'
import { skillRequest, type SavedSkill, type SkillExecution, type SkillHistory } from '../../runtime/skills'
import { ReviewEvidence } from './EvolutionEvidence'
import { RUN_LIMIT, SkillExecutions } from './SkillExecutions'
import { SkillReadDialog } from './SkillReadDialog'
import { SkillTraceSources } from './SkillTraceSources'
import { VersionDifferences } from './VersionDifferences'
import { excerpt, skillTitle, stepSummary } from './skillPresentation'

type Detail = { kind: 'full' } | { kind: 'run'; run: SkillExecution }

function ProcedureText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|'\b(?:SELECT|UPDATE|INSERT|DELETE|WHERE)\b[^'\n]*'|\b(?:SELECT|UPDATE|INSERT|DELETE|WHERE)\b)/g)
  return <>{parts.map((part, index) => index % 2
    ? <code key={index}>{part.replace(/^([`'])(.*)\1$/, '$2')}</code> : part)}</>
}

function SkillActions({ skill, live, onEdit, onDelete }: { skill: SavedSkill; live: boolean; onEdit: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  const close = () => { setOpen(false); trigger.current?.focus() }
  return <div className="skill-more-actions" ref={container}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => { if (open && event.key === 'Escape') { event.preventDefault(); close() } }}>
    <button type="button" className="skills-button skill-more-trigger" ref={trigger} aria-label="More skill actions" title="More skill actions"
      aria-expanded={open} onClick={() => setOpen(value => !value)}><span aria-hidden="true">•••</span></button>
    {open && <div className="skill-more-list" role="group" aria-label="Skill actions">
      <button type="button" disabled={!live} onClick={() => { close(); onEdit() }}>Edit</button>
      <a href={`/api/skills/${encodeURIComponent(skill.id)}/download`} download onClick={close}>Download</a>
      <button type="button" className="skill-delete-action" disabled={!live} onClick={() => { close(); onDelete() }}>Delete</button>
    </div>}
  </div>
}

function ExecutionRecord({ run }: { run: SkillExecution }) {
  return <article className="skill-run-record">
    <dl className="skill-facts"><dt>Run</dt><dd>{run.runId}</dd>
      <dt>Created</dt><dd>{new Date(run.createdAt).toLocaleString()}</dd>
      <dt>Status</dt><dd>{run.status}</dd>
      <dt>Model requests</dt><dd>{run.planningRequests} planning · {run.executionRequests} execution</dd>
      {run.executionRequests > 0 && <><dt>First-pass accepts</dt><dd>{run.firstPassSubtasks} / {run.executedSubtasks} subtasks</dd>
        <dt>Replayed</dt><dd>{run.replayedSubtasks} subtasks · {run.preciseGuidanceSubtasks} with precise experience</dd></>}
    </dl>
    {run.result?.reason && <p>{run.result.reason}</p>}
    <details><summary>Task prompt</summary><p className="skill-task-text">{run.prompt}</p></details>
    {!!run.verifications?.length && <section><h3>Verification decisions</h3>{run.verifications.map(item =>
      <details key={`${item.subtaskId}-${item.attemptNumber}`}><summary>{item.subtaskId} · A{item.attemptNumber} · {item.decision}</summary>
        <p>{item.reason}</p></details>)}</section>}
  </article>
}

const PREVIEW_STEPS = 4

const emptyHistory: SkillHistory = { versions: [], reviews: [] }
const validationLabels: Record<SavedSkill['validation'], string> = {
  not_evaluated: '', awaiting_use: 'Candidate · awaiting applicable use', partially_checked: 'Some scopes checked',
  checked_in_scope: 'Verified in observed scope', contradicted: 'Failed an applicable check',
}

export function SkillOverview({ skill, supportsEvolution, onEdit, onDelete, onNewVersion }: {
  skill: SavedSkill; supportsEvolution: boolean; onEdit: () => void; onDelete: () => void; onNewVersion: () => void
}) {
  const { page, domain, live, view, navigate, command, engine } = useWorkbench()
  const activeRun = domain.activeRunId ? domain.runs[domain.activeRunId] : undefined
  const [runs, setRuns] = useState<SkillExecution[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [openError, setOpenError] = useState('')
  const [retry, setRetry] = useState(0)
  const [allSteps, setAllSteps] = useState(false)
  const [detail, setDetail] = useState<Detail>()
  const [history, setHistory] = useState<SkillHistory>(emptyHistory)
  const [historyError, setHistoryError] = useState('')
  useEffect(() => {
    if (page !== 'library') return
    if (!supportsEvolution) {
      setHistory(emptyHistory); setHistoryError('')
      return
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const data = await skillRequest<SkillHistory>(`/skills/${encodeURIComponent(skill.id)}/evolution`, { signal: controller.signal })
        if (controller.signal.aborted) return
        setHistoryError(''); setHistory(data)
        if (data.versions.some(r => r.version > skill.version)) { onNewVersion(); return }
        if (data.reviews.some(r => !r.report && ['completed', 'failed', 'blocked'].includes(r.status))) timer = setTimeout(read, 1500)
      } catch {
        if (!controller.signal.aborted) setHistoryError('Could not load the version history for this skill.')
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [page, skill.id, skill.version, activeRun?.id, activeRun?.status, retry, onNewVersion, supportsEvolution])
  useEffect(() => {
    if (page !== 'library') return
    const controller = new AbortController()
    setLoading(true); setError('')
    skillRequest<SkillExecution[]>(`/skills/${encodeURIComponent(skill.id)}/executions?limit=${RUN_LIMIT}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setRuns(data) })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [page, skill.id, skill.version, activeRun?.id, activeRun?.status, retry])

  const reload = () => setRetry(value => value + 1)
  const openRun = (runId: string) => {
    const result = command({ type: 'OPEN_RUN', runId })
    if (result.ok) { setDetail(undefined); setOpenError(''); navigate('execution') }
    else setOpenError(result.message ?? 'Unable to open this run.')
  }
  const steps = skill.content.procedure ?? []
  const validation = validationLabels[history.validation ?? skill.validation]
  return <>
    <header className="skills-detail-summary">
      <div className="skill-title-line"><span className="skill-code-icon" aria-hidden="true">&lt;/&gt;</span>
        <h2>{skillTitle(skill.name)}</h2><span className="skill-version-number">v{skill.version}</span></div>
      <div className="skills-detail-actions">
        <button type="button" className="skills-button skills-button-primary" disabled={!live} onClick={() => {
          view({ type: 'SET_EXECUTION_SKILL', skill: { id: skill.id, version: skill.version, name: skill.name, followUpdates: supportsEvolution } }); navigate('execution')
        }}>Use in Execution</button>
        <SkillActions skill={skill} live={live} onEdit={onEdit} onDelete={onDelete} />
      </div>
      <code className="skill-slug">{skill.name}</code>
      <p className="skill-description">{excerpt(skill.description, 180)}</p>
      {validation && <small className="skill-validation">{validation}</small>}
    </header>
    <div className="skill-detail-columns">
      <div className="skill-detail-main">
        <section aria-label="Execution steps">
          <div className="skill-section-heading"><h3>Execution steps</h3>
            <button type="button" className="skills-button skill-read-button" onClick={() => setDetail({ kind: 'full' })}>
              <Icon name="document" size={16} /> Read SKILL.md</button></div>
          {steps.length ? <ol className="skill-step-summaries">{(allSteps ? steps : steps.slice(0, PREVIEW_STEPS)).map((step, index) => {
            const { title, detail } = stepSummary(step)
            return <li key={skill.stepIds?.[index] ?? index}><span className="skill-step-number" aria-hidden="true">{index + 1}</span>
              <div title={step}><strong><ProcedureText text={title} /></strong>{detail && <p><ProcedureText text={detail} /></p>}</div></li>
          })}</ol> : <p className="skill-muted">No procedure recorded.</p>}
          {steps.length > PREVIEW_STEPS && <button type="button" className="skills-text-button skill-show-more" aria-expanded={allSteps}
            onClick={() => setAllSteps(value => !value)}>{allSteps ? 'Show fewer steps' : `Show all ${steps.length} steps`}
            <Icon name="down" size={12} /></button>}
        </section>
        <SkillExecutions version={skill.version} runs={runs} reviews={history.reviews} loading={loading} error={error}
          onRetry={reload} onDetail={run => { setOpenError(''); setDetail({ kind: 'run', run }) }} />
      </div>
      <aside className="skill-detail-aside" aria-label="Version history and source traces">
        <VersionDifferences skill={skill} runs={runs} loading={loading} error={error} onRetry={reload} revisions={history.versions} />
        {historyError && <p role="alert" className="skill-error">{historyError} <button type="button" className="skills-text-button" onClick={reload}>Retry</button></p>}
        <SkillTraceSources skill={skill} />
      </aside>
    </div>
    {detail?.kind === 'full' && <SkillReadDialog title="SKILL.md" subtitle={`${skill.name} · v${skill.version}`} onClose={() => setDetail(undefined)}>
      <pre className="skill-markdown">{skill.markdown}</pre></SkillReadDialog>}
    {detail?.kind === 'run' && <SkillReadDialog title="Execution details" subtitle={`${detail.run.runId.slice(0, 8)} · ${detail.run.skillName} · v${detail.run.skillVersion}`}
      onClose={() => setDetail(undefined)}>
      <button type="button" className="skills-button skill-open-run" disabled={!live || engine.running || activeRun?.status === 'paused'}
        onClick={() => openRun(detail.run.runId)}>Open in Execution</button>
      {openError && <p role="alert" className="skill-error">{openError}</p>}
      <ExecutionRecord run={detail.run} />
      {history.reviews.filter(r => r.runId === detail.run.runId).map(r => <section key={r.runId}><h3>Skill review</h3>
        <ReviewEvidence review={r} /></section>)}</SkillReadDialog>}
  </>
}
