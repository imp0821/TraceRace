import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Panel } from '../../components/common/Panel'
import type { IconName } from '../../components/common/Icon'
import type { Attempt, DomainState, Run, Subtask, Verification } from '../../domain/types'
import type { ExecutionSummary, InitialStateInfo } from './executionMutations'

function DetailDialogShell({
  icon,
  title,
  onClose,
  children,
}: {
  icon: IconName
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [])

  return createPortal(
    <dialog
      ref={ref}
      className="live-guidance-dialog rd-detail-dialog"
      aria-label={title}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <Panel
        icon={icon}
        title={title}
        className="library-panel"
        bodyClassName="live-guidance-body rd-modal-body"
        expandable={false}
        actions={
          <button type="button" className="icon-btn" autoFocus onClick={onClose} aria-label="Close details">
            ×
          </button>
        }
      >
        {children}
      </Panel>
    </dialog>,
    document.body,
  )
}

export function InitialStateDialog({
  step,
  initialState,
  onClose,
}: {
  step: Subtask
  initialState: InitialStateInfo
  onClose: () => void
}) {
  return (
    <DetailDialogShell icon="database" title={`Initial State · ${step.id}`} onClose={onClose}>
      <div className="rd-modal-section">
        <h4>{step.id} · {step.label}</h4>
        <p className="rd-modal-text">{step.description}</p>
      </div>
      <dl className="rd-modal-facts">
        <div><dt>Checkpoint</dt><dd><code>{initialState.checkpointLabel}</code></dd></div>
        <div><dt>Depends on</dt><dd>{step.dependsOn.length > 0 ? step.dependsOn.join(', ') : 'Workflow entry'}</dd></div>
      </dl>
      {initialState.savedStates.length > 0 && (
        <div className="rd-modal-section">
          <h4>Saved State from {initialState.savedStates[0].subtaskId}</h4>
          <div className="rd-modal-list">
            {initialState.savedStates.map((item, idx) => (
              <article key={`${item.subtaskId}-${item.target}-${idx}`} className="rd-modal-card">
                <div className="rd-modal-card-head">
                  <strong>{item.subtaskId} · <code>{item.target}</code></strong>
                  <span className="rd-file-size">{item.op}</span>
                </div>
                <pre className="rd-modal-pre">{item.summary}</pre>
              </article>
            ))}
          </div>
        </div>
      )}
      <div className="rd-modal-section">
        <h4>Workspace State</h4>
        {initialState.files.length > 0 ? (
          <div className="rd-modal-list">
            {initialState.files.map((file) => (
              <article key={file.path} className="rd-modal-card">
                <div className="rd-modal-card-head">
                  <code>{file.path}</code>
                  {file.sizeLabel ? <span className="rd-file-size">{file.sizeLabel}</span> : null}
                </div>
                {file.preview ? <pre className="rd-modal-pre">{file.preview}</pre> : null}
              </article>
            ))}
          </div>
        ) : (
          <p className="rd-modal-text">{initialState.envSummary ?? 'Clean workspace'}</p>
        )}
      </div>
    </DetailDialogShell>
  )
}

export function SpeculativeExecutionDialog({
  domain,
  step,
  attempt,
  summary,
  outcome,
  onClose,
}: {
  domain: DomainState
  step: Subtask
  attempt: Attempt | undefined
  summary: ExecutionSummary
  outcome?: string
  onClose: () => void
}) {
  const kev = !!domain.backend?.kevVerification
  const tools = (domain.backend?.tools ?? []).filter((tool) =>
    tool.subtaskId === step.id && (!kev || !attempt || !tool.attemptId || tool.attemptId === attempt.id),
  )

  return (
    <DetailDialogShell
      icon="bolt"
      title={`Speculative Execution · ${step.id}${attempt ? ` · A${attempt.ordinal}` : ''}`}
      onClose={onClose}
    >
      <dl className="rd-modal-facts">
        <div><dt>Status</dt><dd>{attempt?.status ?? 'pending'}</dd></div>
        <div><dt>Tool calls</dt><dd>{summary.totalToolCalls} ({summary.failedCalls} errors)</dd></div>
        {attempt?.checkpointId && <div><dt>Checkpoint</dt><dd><code>{attempt.checkpointId}</code></dd></div>}
      </dl>

      {attempt?.executionFailure && (
        <div className="rd-exec-error" role="alert">
          Execution failed: {attempt.executionFailure.reason}
        </div>
      )}

      {summary.mutations.length > 0 && (
        <div className="rd-modal-section">
          <h4>Mutations ({summary.mutations.length})</h4>
          <div className="rd-modal-list">
            {summary.mutations.map((m) => (
              <article key={m.id} className="rd-modal-card">
                <div className="rd-modal-card-head">
                  <strong>{m.target}</strong>
                  <span className="rd-file-size">{m.op}</span>
                </div>
                {m.diffLines && m.diffLines.length > 0 ? (
                  <div className="rd-diff-lines">
                    {m.diffLines.map((line, i) => (
                      <div key={i} className={`rd-diff-line is-${line.kind}`}>
                        <span className="rd-diff-mark">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span>
                        <span className="rd-diff-text">{line.text}</span>
                      </div>
                    ))}
                  </div>
                ) : m.detail ? (
                  <pre className="rd-modal-pre">{m.detail}</pre>
                ) : null}
                {m.resultPreview && <pre className="rd-modal-pre">↳ {m.resultPreview}</pre>}
              </article>
            ))}
          </div>
        </div>
      )}

      {summary.readbacks.length > 0 && (
        <div className="rd-modal-section">
          <h4>Readbacks &amp; Observations</h4>
          <div className="rd-modal-list">
            {summary.readbacks.map((rb) => (
              <article key={rb.id} className="rd-modal-card">
                <div className="rd-modal-card-head"><code>{rb.label}</code></div>
                <pre className="rd-modal-pre">{rb.preview}</pre>
              </article>
            ))}
          </div>
        </div>
      )}

      {outcome && (
        <div className="rd-modal-section">
          <h4>Reported Outcome</h4>
          <p className="rd-modal-text">{outcome}</p>
        </div>
      )}

      {tools.length > 0 && (
        <details className="rd-modal-raw">
          <summary>All tool calls ({tools.length})</summary>
          <div className="rd-modal-list">
            {tools.map((tool) => (
              <article key={tool.id} className="rd-modal-card">
                <div className="rd-modal-card-head">
                  <code>{tool.name}</code>
                  {tool.failed ? <span className="rd-mutation-flag is-error">error</span> : null}
                </div>
                <pre className="rd-modal-pre">
                  {typeof tool.arguments === 'string' ? tool.arguments : JSON.stringify(tool.arguments, null, 2)}
                </pre>
              </article>
            ))}
          </div>
        </details>
      )}
    </DetailDialogShell>
  )
}

export function ActiveSkillDialog({
  skill,
  onClose,
}: {
  skill: NonNullable<Run['skill']>
  onClose: () => void
}) {
  return (
    <DetailDialogShell icon="skill" title={`Skill · ${skill.name} v${skill.version}`} onClose={onClose}>
      <pre className="rd-modal-pre">{skill.markdown}</pre>
    </DetailDialogShell>
  )
}

export function VerificationDetailDialog({
  step,
  attempt,
  verification,
  onClose,
}: {
  step: Subtask
  attempt: Attempt | undefined
  verification: Verification | undefined
  onClose: () => void
}) {
  return (
    <DetailDialogShell
      icon="shield"
      title={`Verification · ${step.id}${attempt ? ` · A${attempt.ordinal}` : ''}`}
      onClose={onClose}
    >
      {verification ? (
        <>
          <dl className="rd-modal-facts">
            <div><dt>Decision</dt><dd><strong>{verification.decision}</strong></dd></div>
            <div><dt>Model</dt><dd>{verification.model ?? 'Verifier'}</dd></div>
            {verification.latencyMs !== undefined && (
              <div><dt>Latency</dt><dd>{Math.round(verification.latencyMs)} ms</dd></div>
            )}
            {verification.acceptThreshold !== undefined && (
              <div><dt>Accept threshold</dt><dd>{verification.acceptThreshold.toFixed(2)}</dd></div>
            )}
            {attempt?.checkpointId && (
              <div><dt>Checkpoint</dt><dd><code>{attempt.checkpointId}</code></dd></div>
            )}
          </dl>
          {verification.reason && (
            <div className="rd-modal-section">
              <h4>Rationale</h4>
              <p className="rd-modal-text">{verification.reason}</p>
            </div>
          )}
          {verification.requirements && Object.keys(verification.requirements).length > 0 && (
            <div className="rd-modal-section">
              <h4>Requirement Scores</h4>
              <div className="rd-modal-list">
                {Object.entries(verification.requirements).map(([key, req]) => {
                  const probs = verification.probabilities?.[key] ?? {}
                  return (
                    <article key={key} className="rd-modal-card">
                      <p className="rd-modal-text">{req}</p>
                      <dl className="rd-modal-facts">
                        {Object.entries(probs).map(([option, val]) => (
                          <div key={option}>
                            <dt>{option}</dt>
                            <dd><strong>{val.toFixed(4)}</strong></dd>
                          </div>
                        ))}
                      </dl>
                    </article>
                  )
                })}
              </div>
            </div>
          )}
        </>
      ) : attempt?.verificationFailure ? (
        <div className="rd-verify-reason is-reject">
          {attempt.verificationFailure.reason}
        </div>
      ) : (
        <p className="rd-modal-text">No verification decision recorded yet.</p>
      )}
    </DetailDialogShell>
  )
}
