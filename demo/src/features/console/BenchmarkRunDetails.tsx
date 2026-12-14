import { useState, type KeyboardEvent } from 'react'
import { useWorkbench } from '../../app/WorkbenchContext'
import { EmptyState, Panel } from '../../components/common/Panel'
import { Icon } from '../../components/common/Icon'
import {
  activeRunOf,
  attemptsForSubtask,
  currentSubtask,
  resolveAttempt,
  subtasksOf,
  verificationOf,
} from '../../domain/selectors'
import type { Attempt, DomainState, LiveGuidance, UtilityFeedback, Verification } from '../../domain/types'
import { LiveGuidanceDialog, type GuidanceDetail } from '../pipeline/LiveTraceGuidance'
import { getExecutionMutations, getInitialStateInfo, type ExecutionMutation } from './executionMutations'
import {
  ActiveSkillDialog,
  InitialStateDialog,
  SpeculativeExecutionDialog,
  VerificationDetailDialog,
} from './RunDetailDialogs'

type ModuleModal =
  | { kind: 'initial' }
  | { kind: 'execution' }
  | { kind: 'verification' }
  | { kind: 'skill' }
  | GuidanceDetail

function executionStatusBadge(attempt: Attempt | undefined, forced?: boolean): {
  label: string
  tone: 'done' | 'rolled-back' | 'running' | 'failed' | 'pending'
  glyph: string
} {
  if (forced || attempt?.executionFailure || attempt?.status === 'blocked') {
    return { label: 'Failed', tone: 'failed', glyph: '✕' }
  }
  if (!attempt || attempt.status === 'pending') {
    return { label: 'Pending', tone: 'pending', glyph: '○' }
  }
  if (attempt.status === 'running') {
    return { label: 'Running', tone: 'running', glyph: '◐' }
  }
  if (attempt.status === 'rolled-back' || attempt.status === 'invalidated') {
    return { label: 'Rolled back', tone: 'rolled-back', glyph: '↺' }
  }
  if (attempt.status === 'rejected') {
    return { label: 'Rejected', tone: 'rolled-back', glyph: '✕' }
  }
  return { label: 'Done', tone: 'done', glyph: '✓' }
}

function guidanceStatusBadge(enabled: boolean, item?: LiveGuidance): {
  label: string
  tone: 'ready' | 'active' | 'failed' | 'muted'
} {
  if (!enabled) return { label: 'Off', tone: 'muted' }
  if (!item) return { label: 'Waiting', tone: 'muted' }
  if (item.phase === 'ready') return { label: 'Ready', tone: 'ready' }
  if (item.phase === 'retrieving') return { label: 'Retrieving…', tone: 'active' }
  if (item.phase === 'distilling') return { label: 'Distilling…', tone: 'active' }
  if (item.phase === 'failed') return { label: 'Failed', tone: 'failed' }
  return { label: 'Skipped', tone: 'muted' }
}

function mutationOpSign(op: ExecutionMutation['op']): string {
  switch (op) {
    case 'added': return 'A'
    case 'deleted': return 'D'
    case 'modified': return 'M'
    case 'moved': return 'R'
    default: return '•'
  }
}

function formatScore(value: number): string {
  return value.toFixed(2)
}

function formatUtilityDelta(delta: number): string {
  const digits = Math.abs(delta) > 0 && Math.abs(delta) < 0.01 ? 3 : 2
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(digits)}`
}

function findTraceFeedback(
  domain: DomainState,
  runId: string | undefined,
  subtaskId: string,
  traceId: string,
  sourceAttemptId: string | undefined,
): UtilityFeedback | undefined {
  if (!runId) return undefined
  const entries = Object.values(domain.utilityLedger).filter((fb) =>
    fb.runId === runId
    && fb.subtaskId === subtaskId
    && fb.traceId === traceId
    && (!sourceAttemptId || fb.sourceAttemptId === sourceAttemptId),
  )
  return entries[entries.length - 1]
}

function requirementScores(verification: Verification): { key: string; label: string; score: number; passed: boolean }[] {
  const threshold = verification.acceptThreshold ?? 0.8
  const reqs = verification.requirements ?? {}
  const probs = verification.probabilities ?? {}
  const keys = Array.from(new Set([...Object.keys(reqs), ...Object.keys(probs)]))
  const items: { key: string; label: string; score: number; passed: boolean }[] = []
  for (const key of keys) {
    const dist = probs[key]
    if (!dist) continue
    const score = typeof dist.ACCEPT === 'number'
      ? dist.ACCEPT
      : typeof dist.accept === 'number'
        ? dist.accept
        : Object.values(dist).find((v) => typeof v === 'number')
    if (typeof score !== 'number' || !Number.isFinite(score)) continue
    const label = reqs[key] ?? key.replace(/_/g, ' ')
    items.push({ key, label, score, passed: score >= threshold })
  }
  return items
}

function activateOnKey(handler: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      handler()
    }
  }
}

function ForkArrows({ guidanceEnabled }: { guidanceEnabled: boolean }) {
  const rightStroke = guidanceEnabled ? '#7e4ef2' : '#a78bfa'
  return (
    <div className="rd-connector" aria-hidden="true">
      <svg viewBox="0 0 440 44" className="rd-connector-svg" preserveAspectRatio="none">
        <defs>
          <linearGradient id="rd-fork-left" x1="220" y1="0" x2="104" y2="40" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#2d82ff" />
            <stop offset="45%" stopColor="#19a96e" />
            <stop offset="100%" stopColor="#19a96e" />
          </linearGradient>
          <linearGradient id="rd-fork-right" x1="220" y1="0" x2="328" y2="40" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#2d82ff" />
            <stop offset="45%" stopColor={rightStroke} />
            <stop offset="100%" stopColor={rightStroke} />
          </linearGradient>
          <marker id="rd-arrow-green" viewBox="0 0 12 10" refX="6" refY="8" markerWidth="11" markerHeight="9" markerUnits="userSpaceOnUse">
            <path d="M1.8 2.2 L6 7.8 L10.2 2.2" fill="none" stroke="#19a96e" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          </marker>
          <marker id="rd-arrow-purple" viewBox="0 0 12 10" refX="6" refY="8" markerWidth="11" markerHeight="9" markerUnits="userSpaceOnUse">
            <path d="M1.8 2.2 L6 7.8 L10.2 2.2" fill="none" stroke={rightStroke} strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          </marker>
        </defs>
        <path
          d="M220 0 L220 8 C220 20 104 14 104 29 L104 40"
          fill="none"
          stroke="url(#rd-fork-left)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          markerEnd="url(#rd-arrow-green)"
        />
        <path
          d="M220 0 L220 8 C220 20 328 14 328 29 L328 40"
          fill="none"
          stroke={guidanceEnabled ? 'url(#rd-fork-right)' : rightStroke}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={guidanceEnabled ? undefined : '4 4'}
          vectorEffect="non-scaling-stroke"
          markerEnd="url(#rd-arrow-purple)"
        />
      </svg>
    </div>
  )
}

function MergeArrows({ guidanceEnabled }: { guidanceEnabled: boolean }) {
  const rightStroke = guidanceEnabled ? '#7e4ef2' : '#a78bfa'
  return (
    <div className="rd-connector" aria-hidden="true">
      <svg viewBox="0 0 440 44" className="rd-connector-svg" preserveAspectRatio="none">
        <defs>
          <linearGradient id="rd-merge-left" x1="104" y1="0" x2="220" y2="30" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#19a96e" />
            <stop offset="75%" stopColor="#eb8b17" />
            <stop offset="100%" stopColor="#eb8b17" />
          </linearGradient>
          <linearGradient id="rd-merge-right" x1="328" y1="0" x2="220" y2="30" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={rightStroke} />
            <stop offset="75%" stopColor="#eb8b17" />
            <stop offset="100%" stopColor="#eb8b17" />
          </linearGradient>
          <marker id="rd-merge-amber" viewBox="0 0 12 10" refX="6" refY="8" markerWidth="11" markerHeight="9" markerUnits="userSpaceOnUse">
            <path d="M1.8 2.2 L6 7.8 L10.2 2.2" fill="none" stroke="#eb8b17" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          </marker>
        </defs>
        <path
          d="M104 0 L104 5 C104 18 220 13 220 29"
          fill="none"
          stroke="url(#rd-merge-left)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M328 0 L328 5 C328 18 220 13 220 29"
          fill="none"
          stroke={guidanceEnabled ? 'url(#rd-merge-right)' : rightStroke}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={guidanceEnabled ? undefined : '4 4'}
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M220 28 L220 40"
          fill="none"
          stroke="#eb8b17"
          strokeWidth="2.2"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
          markerEnd="url(#rd-merge-amber)"
        />
      </svg>
    </div>
  )
}

function VerifyStatusOrb({ state }: { state: 'accept' | 'reject' | 'running' | 'neutral' }) {
  const label = state === 'accept'
    ? 'Accepted'
    : state === 'reject'
      ? 'Rejected'
      : state === 'running'
        ? 'Verifying'
        : 'Pending verification'
  return <span className={`rd-verify-orb is-${state}`} role="img" aria-label={label} title={label} />
}

export function BenchmarkRunDetails() {
  const { domain, state, view } = useWorkbench()
  const [modal, setModal] = useState<ModuleModal | null>(null)

  const run = activeRunOf(domain)
  const result = domain.backend
  const subtasks = subtasksOf(domain)
  const step = currentSubtask(domain, state.view.currentSubtaskId)
  const attempts = step.id ? attemptsForSubtask(domain, step.id) : []
  const attempt = step.id ? resolveAttempt(domain, step.id, state.view.attemptSelection[step.id]) : undefined
  const stepResult = step.id ? result?.subtaskResults?.[step.id] : undefined
  const verification = verificationOf(domain, attempt)

  const guidanceEnabled = !!result?.traceGuidance
  const guidance = step.id
    ? (result?.guidanceByAttempt?.[attempt?.id ?? ''] ?? result?.guidance?.[step.id])
    : undefined

  const initialState = step.id ? getInitialStateInfo(domain, step, attempt) : undefined
  const executionSummary = step.id ? getExecutionMutations(domain, step, attempt) : undefined

  const execBadge = executionStatusBadge(attempt, stepResult?.forced)
  const guideBadge = guidanceStatusBadge(guidanceEnabled, guidance)

  const isReplay = attempt?.kind === 'replay' || !!guidance?.sourceAttemptId
  const reusedFromOrdinal = guidance?.sourceAttemptNumber ?? 1
  const hasReusableExperience = !!(guidance?.experience || guidance?.renderedExperience)

  const fragments = guidance?.fragments ?? []
  const lesson = guidance?.experience
  const scores = verification ? requirementScores(verification) : []

  const executionOutcome = (
    stepResult?.summary && (!result?.kevVerification || attempt?.status === 'accepted' || attempt?.status === 'completed')
  )
    ? stepResult.summary
    : undefined

  const verifyTone = verification
    ? (verification.decision === 'ACCEPT' ? 'accept' : 'reject')
    : attempt?.verificationFailure
      ? 'reject'
      : attempt?.status === 'verifying'
        ? 'running'
        : 'neutral'

  const headerActions = subtasks.length > 0 && step.id ? (
    <div className="rd-header-pills" aria-label="Selected step and attempt">
      <span className="rd-step-pill">{step.id}</span>
      {attempts.map((item) => {
        const active = item.id === attempt?.id
        return (
          <button
            key={item.id}
            type="button"
            className={`rd-attempt-pill ${active ? 'is-active' : ''}`}
            aria-pressed={active}
            title={`Attempt ${item.ordinal} · ${item.kind} · ${item.status}`}
            onClick={() => view({ type: 'SELECT_ATTEMPT', subtaskId: step.id, attemptId: item.id })}
          >
            A{item.ordinal}
          </button>
        )
      })}
    </div>
  ) : null

  return (
    <Panel
      icon="document"
      title="Run Details"
      className="step-details-panel rd-panel"
      bodyClassName="step-overview-body rd-body"
      actions={headerActions}
      expandable={false}
    >
      {!step.id || subtasks.length === 0 ? (
        <EmptyState
          icon="document"
          title={run ? 'No subtask plan yet' : 'No task yet'}
        />
      ) : (
        <div className="rd-flow">
          {/* 1. Initial State */}
          <section
            className="rd-card rd-initial rd-clickable"
            aria-label="Initial State"
            role="button"
            tabIndex={0}
            onClick={() => setModal({ kind: 'initial' })}
            onKeyDown={activateOnKey(() => setModal({ kind: 'initial' }))}
          >
            <header className="rd-card-head">
              <span className="rd-card-title">
                <Icon name="database" size={16} className="rd-icon-initial" />
                Initial State
              </span>
              <span className="rd-ckpt-pill">{initialState?.checkpointLabel ?? 'ckpt: Initial'}</span>
            </header>
            <div className="rd-initial-top">
              <div className="rd-subtask-line">
                <strong className="rd-subtask-id">{step.id}</strong>
                <span className="rd-subtask-sep">·</span>
                <span className="rd-subtask-label">{step.label}</span>
              </div>
              <div className="rd-file-chips">
                {initialState && initialState.files.length > 0 ? (
                  <>
                    {initialState.files.slice(0, 3).map((file) => (
                      <span key={file.path} className="rd-file-chip" title={file.path}>
                        <code className="rd-file-name">{file.path}</code>
                        {file.sizeLabel ? <span className="rd-file-size">{file.sizeLabel}</span> : null}
                      </span>
                    ))}
                    {initialState.files.length > 3 && (
                      <span className="rd-file-chip rd-file-more">
                        +{initialState.files.length - 3}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="rd-file-chip rd-file-env">
                    {initialState?.envTable
                      ? `${initialState.envSummary?.replace(/\s+database$/i, '') ?? 'Database'} · ${initialState.envTable}`
                      : (initialState?.envSummary ?? 'Workspace')}
                  </span>
                )}
              </div>
            </div>
            {initialState && initialState.savedStates.length > 0 && (
              <div className="rd-saved-states" aria-label="Saved state from previous subtask">
                {initialState.savedStates.slice(0, 2).map((item, idx) => (
                  <div key={`${item.subtaskId}-${item.target}-${idx}`} className="rd-saved-row" title={`${item.subtaskId} · ${item.target}: ${item.summary}`}>
                    <span className="rd-saved-step">{item.subtaskId}</span>
                    <code className="rd-saved-target">{item.target}</code>
                    <code className="rd-saved-summary">{item.summary}</code>
                  </div>
                ))}
              </div>
            )}
          </section>

          <ForkArrows guidanceEnabled={guidanceEnabled || !!run?.skill} />

          {/* 2 & 3. Parallel Speculative Execution + Retrieval & Distillation */}
          <div className="rd-parallel">
            {/* 2. Speculative Execution (Left) */}
            <section
              className="rd-card rd-exec rd-clickable"
              aria-label="Speculative Execution"
              role="button"
              tabIndex={0}
              onClick={() => setModal({ kind: 'execution' })}
              onKeyDown={activateOnKey(() => setModal({ kind: 'execution' }))}
            >
              <header className="rd-card-head">
                <span className="rd-card-title rd-title-exec">
                  <span className="rd-play-glyph" aria-hidden="true">▶</span>
                  Speculative Execution
                </span>
                <span className={`rd-status-pill is-${execBadge.tone}`}>
                  <span aria-hidden="true">{execBadge.glyph}</span> {execBadge.label}
                </span>
              </header>

              <div className="rd-exec-body">
                {attempt?.kind === 'replay' && (
                  <div className="rd-exec-replay-banner">
                    <span aria-hidden="true">↺</span>{' '}
                    {guidanceEnabled && hasReusableExperience ? 'Replayed with guidance' : 'Replay attempt'}
                  </div>
                )}

                {attempt?.executionFailure && (
                  <div className="rd-exec-error" role="alert">
                    {attempt.executionFailure.reason}
                  </div>
                )}

                {executionSummary && executionSummary.mutations.length > 0 ? (
                  <div className="rd-mutations">
                    {executionSummary.mutations.map((m) => {
                      const delCount = m.diffLines?.filter((l) => l.kind === 'del').length ?? 0
                      const addCount = m.diffLines?.filter((l) => l.kind === 'add').length ?? 0
                      return (
                        <article
                          key={m.id}
                          className={`rd-mutation is-${m.op} ${m.failed ? 'is-failed' : ''} ${m.pending ? 'is-pending' : ''}`}
                        >
                          <div className="rd-mutation-head">
                            <span className={`rd-op-badge op-${m.op}`} aria-hidden="true">{mutationOpSign(m.op)}</span>
                            <code className="rd-mutation-target" title={m.target}>{m.target}</code>
                            {(delCount > 0 || addCount > 0) && !m.pending && !m.failed && (
                              <span className="rd-diff-stat" aria-label={`${addCount} additions, ${delCount} deletions`}>
                                {delCount > 0 && <span className="is-del">−{delCount}</span>}
                                {addCount > 0 && <span className="is-add">+{addCount}</span>}
                              </span>
                            )}
                            {m.pending && <span className="rd-mutation-flag">writing…</span>}
                            {m.failed && <span className="rd-mutation-flag is-error">error</span>}
                          </div>
                          {m.diffLines && m.diffLines.length > 0 ? (
                            <div className="rd-git-diff">
                              {m.diffHunk && <div className="rd-diff-hunk">{m.diffHunk}</div>}
                              <div className="rd-diff-lines">
                                {m.diffLines.map((line, i) => (
                                  <div key={i} className={`rd-diff-line is-${line.kind}`}>
                                    <span className="rd-diff-gutter" aria-hidden="true">
                                      {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                                    </span>
                                    <span className="rd-diff-text">{line.text}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : m.detail ? (
                            <pre className="rd-mutation-preview">{m.detail}</pre>
                          ) : null}
                          {m.resultPreview && (
                            <pre className={`rd-mutation-result ${m.failed ? 'is-error' : ''}`}>↳ {m.resultPreview}</pre>
                          )}
                        </article>
                      )
                    })}
                  </div>
                ) : executionSummary && executionSummary.readbacks.length === 0 ? (
                  <div className="rd-placeholder-state">
                    {attempt?.status === 'running' ? 'Running…' : !attempt || attempt.status === 'pending' ? 'Pending' : 'No mutations'}
                  </div>
                ) : null}

                {executionSummary && executionSummary.readbacks.length > 0 && (
                  <div className="rd-readback-sec">
                    <div className="rd-exec-subhead">
                      <span className="rd-exec-subsec-title">Observed state</span>
                    </div>
                    {executionSummary.readbacks.slice(-1).map((rb) => (
                      <article key={rb.id} className="rd-mutation is-called">
                        <div className="rd-mutation-head">
                          <span className="rd-op-badge op-called" aria-hidden="true">R</span>
                          <code className="rd-mutation-target">{rb.label}</code>
                        </div>
                        <pre className="rd-readback-preview">{rb.preview}</pre>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* 3. Retrieval & Distillation (Right) */}
            <section
              className={`rd-card rd-guide ${!guidanceEnabled && !run?.skill ? 'is-off' : 'rd-clickable'}`}
              aria-label="Retrieval and Distillation"
              role={guidanceEnabled || run?.skill ? 'button' : undefined}
              tabIndex={guidanceEnabled || run?.skill ? 0 : undefined}
              onClick={() => {
                if (guidanceEnabled) setModal({ kind: lesson ? 'experience' : 'sources', subtaskId: step.id, attemptId: attempt?.id })
                else if (run?.skill) setModal({ kind: 'skill' })
              }}
              onKeyDown={
                guidanceEnabled || run?.skill
                  ? activateOnKey(() => {
                    if (guidanceEnabled) setModal({ kind: lesson ? 'experience' : 'sources', subtaskId: step.id, attemptId: attempt?.id })
                    else if (run?.skill) setModal({ kind: 'skill' })
                  })
                  : undefined
              }
            >
              <header className="rd-card-head">
                <span className="rd-card-title rd-title-guide">Retrieval &amp; Distillation</span>
                <span className={`rd-status-pill is-guide-${!guidanceEnabled && run?.skill ? 'ready' : guideBadge.tone}`}>
                  {!guidanceEnabled && run?.skill ? 'Skill' : guideBadge.label}
                </span>
              </header>

              {guidanceEnabled && isReplay && (
                <div className={`rd-reuse-banner ${hasReusableExperience ? '' : 'is-empty'}`}>
                  <span aria-hidden="true">↺</span>{' '}
                  {hasReusableExperience ? `Reused from A${reusedFromOrdinal}` : `No A${reusedFromOrdinal} experience`}
                </div>
              )}

              {!guidanceEnabled ? (
                run?.skill ? (
                  <div className="rd-guide-body">
                    <div className="rd-skill-card">
                      <strong>{run.skill.name}</strong>
                      <span className="rd-skill-ver">v{run.skill.version}</span>
                    </div>
                    {run.skill.markdown && (
                      <pre className="rd-skill-preview">{run.skill.markdown.trim()}</pre>
                    )}
                  </div>
                ) : (
                  <div className="rd-placeholder-state">Off</div>
                )
              ) : (
                <div className="rd-guide-body">
                  {/* Retrieved Traces */}
                  <div className="rd-subsec">
                    <div className="rd-subsec-head">
                      <span className="rd-subsec-title">Traces</span>
                      <button
                        type="button"
                        className="rd-open-link"
                        aria-haspopup="dialog"
                        onClick={(e) => {
                          e.stopPropagation()
                          setModal({ kind: 'sources', subtaskId: step.id, attemptId: attempt?.id })
                        }}
                      >
                        Sources ({fragments.length}) ↗
                      </button>
                    </div>
                    {fragments.length > 0 ? (
                      <div className="rd-trace-list">
                        {fragments.slice(0, 3).map((fragment, idx) => {
                          const feedback = findTraceFeedback(
                            domain,
                            run?.id,
                            step.id,
                            fragment.traceId,
                            guidance?.sourceAttemptId ?? attempt?.id,
                          )
                          const utilBase = fragment.utilityAtRetrieval
                          const utilLatest = domain.utility[fragment.traceId]?.value ?? utilBase
                          const hasDelta = !!feedback && Math.abs(feedback.delta) > 1e-6
                          const deltaUp = feedback ? feedback.delta >= 0 : true
                          return (
                            <button
                              key={fragment.fragmentId}
                              type="button"
                              className="rd-trace-card"
                              title={fragment.title}
                              onClick={(e) => {
                                e.stopPropagation()
                                setModal({ kind: 'sources', subtaskId: step.id, attemptId: attempt?.id })
                              }}
                            >
                              <span className="rd-trace-metrics">
                                <span className="rd-trace-rank">T{idx + 1}</span>
                                {hasDelta && feedback ? (
                                  <span className={`rd-metric-util ${deltaUp ? 'is-up' : 'is-down'}`}>
                                    U {formatScore(feedback.oldValue)}→{formatScore(feedback.newValue)} ({formatUtilityDelta(feedback.delta)})
                                  </span>
                                ) : utilLatest !== undefined ? (
                                  <span className="rd-metric-util">U {formatScore(utilLatest)}</span>
                                ) : null}
                                {fragment.relevance !== undefined && (
                                  <span className="rd-metric-sim">Sim {formatScore(fragment.relevance)}</span>
                                )}
                              </span>
                              <span className="rd-trace-title">{fragment.title}</span>
                            </button>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="rd-placeholder-inline">
                        {guidance?.phase === 'retrieving' ? 'Retrieving…' : '—'}
                      </div>
                    )}
                  </div>

                  {/* Distilled Key Points */}
                  <div className="rd-subsec rd-subsec-distill">
                    <div className="rd-subsec-head">
                      <span className="rd-subsec-title">Distilled</span>
                      <button
                        type="button"
                        className="rd-open-link"
                        aria-haspopup="dialog"
                        onClick={(e) => {
                          e.stopPropagation()
                          setModal({ kind: 'experience', subtaskId: step.id, attemptId: attempt?.id })
                        }}
                      >
                        Full ↗
                      </button>
                    </div>
                    {lesson ? (
                      <div className="rd-distill-blocks">
                        {lesson.procedure?.length > 0 && (
                          <div className="rd-distill-group">
                            <span className="rd-distill-tag is-steps">STEPS</span>
                            <ul className="rd-distill-list">
                              {lesson.procedure.slice(0, 1).map((item, idx) => (
                                <li key={idx}>{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {lesson.pitfalls?.length > 0 && (
                          <div className="rd-distill-group">
                            <span className="rd-distill-tag is-pitfalls">PITFALLS</span>
                            <ul className="rd-distill-list">
                              {lesson.pitfalls.slice(0, 1).map((item, idx) => (
                                <li key={idx}>{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {lesson.checks?.length > 0 && (
                          <div className="rd-distill-group">
                            <span className="rd-distill-tag is-checks">CHECKS</span>
                            <ul className="rd-distill-list">
                              {lesson.checks.slice(0, 1).map((item, idx) => (
                                <li key={idx}>{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    ) : guidance?.renderedExperience ? (
                      <p className="rd-distill-fallback">{guidance.renderedExperience}</p>
                    ) : (
                      <div className="rd-placeholder-inline">
                        {guidance?.phase === 'distilling' ? 'Distilling…' : '—'}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>

          <MergeArrows guidanceEnabled={guidanceEnabled || !!run?.skill} />

          {/* 4. Verification */}
          <section
            className={`rd-card rd-verify is-${verifyTone} rd-clickable`}
            aria-label="Verification"
            role="button"
            tabIndex={0}
            onClick={() => setModal({ kind: 'verification' })}
            onKeyDown={activateOnKey(() => setModal({ kind: 'verification' }))}
          >
            <header className="rd-card-head">
              <span className="rd-card-title rd-title-verify">
                <Icon name="shield" size={16} className="rd-icon-verify" />
                Verification
                <VerifyStatusOrb state={verifyTone} />
              </span>
              <div className="rd-verify-meta">
                {verification ? (
                  <span className={`rd-decision-pill is-${verification.decision === 'ACCEPT' ? 'accept' : 'reject'}`}>
                    {verification.decision === 'ACCEPT' ? '✓ ACCEPT' : '✕ REJECT'}
                  </span>
                ) : attempt?.verificationFailure ? (
                  <span className="rd-decision-pill is-reject">✕ ERROR</span>
                ) : attempt?.status === 'verifying' ? (
                  <span className="rd-status-pill is-running">◐ Verifying…</span>
                ) : (
                  <span className="rd-status-pill is-pending">
                    {result?.kevVerification ? 'Pending' : 'Off'}
                  </span>
                )}
              </div>
            </header>

            {result?.kevVerification ? (
              attempt?.verificationFailure ? (
                <div className="rd-verify-reason is-reject">
                  {attempt.verificationFailure.reason}
                </div>
              ) : verification ? (
                <div className="rd-verify-body">
                  {scores.length > 0 && (
                    <div className="rd-score-list">
                      {scores.map((item) => (
                        <div key={item.key} className="rd-score-card">
                          <span className="rd-score-label">{item.label}</span>
                          <strong className={`rd-score-badge ${item.passed ? 'is-pass' : 'is-fail'}`}>
                            {formatScore(item.score)}
                          </strong>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : attempt?.executionFailure ? (
                <div className="rd-placeholder-inline">Skipped</div>
              ) : (
                <div className="rd-placeholder-inline">
                  {attempt?.status === 'verifying' ? 'Verifying…' : 'Pending'}
                </div>
              )
            ) : (
              <div className="rd-placeholder-inline">Off</div>
            )}
          </section>
        </div>
      )}

      {modal && (modal.kind === 'sources' || modal.kind === 'experience') && (
        <LiveGuidanceDialog detail={modal} onClose={() => setModal(null)} />
      )}
      {modal?.kind === 'initial' && initialState && (
        <InitialStateDialog step={step} initialState={initialState} onClose={() => setModal(null)} />
      )}
      {modal?.kind === 'execution' && executionSummary && (
        <SpeculativeExecutionDialog
          domain={domain}
          step={step}
          attempt={attempt}
          summary={executionSummary}
          outcome={executionOutcome}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'skill' && run?.skill && (
        <ActiveSkillDialog skill={run.skill} onClose={() => setModal(null)} />
      )}
      {modal?.kind === 'verification' && (
        <VerificationDetailDialog
          step={step}
          attempt={attempt}
          verification={verification}
          onClose={() => setModal(null)}
        />
      )}
    </Panel>
  )
}
