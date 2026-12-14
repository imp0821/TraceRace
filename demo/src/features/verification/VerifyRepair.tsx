import { useWorkbench } from '../../app/WorkbenchContext'
import { Panel, EmptyState } from '../../components/common/Panel'
import { Icon } from '../../components/common/Icon'
import { repairLog, fmtElapsed } from '../../domain/selectors'
import type { DomainState } from '../../domain/types'

function formatAttemptTarget(attemptId: string, domain: DomainState): string {
  const attempt = domain.attempts[attemptId]
  if (attempt) return `${attempt.subtaskId} · A${attempt.ordinal}`
  const match = attemptId.match(/\/([^/]+)\/a(\d+)$/i)
  if (match) return `${match[1]} · A${match[2]}`
  return attemptId
}

export function RepairLog() {
  const { domain, view, navigate } = useWorkbench()
  const log = repairLog(domain)
  const countLabel = `${log.length} ${log.length === 1 ? 'event' : 'events'}`

  return (
    <Panel
      icon="wrench"
      title="Repair Log"
      bodyClassName="repairlog-body"
      className="panel-repair panel-repair-full"
      actions={<span className="repair-count-pill">{countLabel}</span>}
    >
      {log.length === 0 ? (
        <EmptyState icon="wrench" title="No repair events yet" hint="Repair events appear when a result is rejected or retried." />
      ) : (
        <ol className="repair-log repair-log-wide">
          {log.map((entry) => (
            <li key={entry.id} className={`rl-entry rl-${entry.kind}`}>
              <span className={`rl-dot kind-${entry.kind}`} aria-hidden="true" />
              <div className="rl-body">
                <div className="rl-head">
                  <span className="rl-time">{fmtElapsed(entry.at)}</span>
                  <p className="rl-title">{entry.title}</p>
                </div>
                {entry.detail ? <p className="rl-detail">{entry.detail}</p> : null}
              </div>
              <div className="rl-links">
                <button
                  type="button"
                  className="link-btn rl-action-btn"
                  onClick={() => view({ type: 'SET_HISTORY_EVENT', eventId: entry.eventId })}
                  title="Inspect the state at this event (read-only)"
                >
                  <Icon name="history" size={12} /> Inspect event
                </button>
                {entry.targetAttemptId ? (
                  <button
                    type="button"
                    className="link-btn rl-action-btn"
                    title={`Locate ${entry.targetAttemptId}`}
                    onClick={() => navigate('execution', { attemptId: entry.targetAttemptId! })}
                  >
                    Locate {formatAttemptTarget(entry.targetAttemptId, domain)}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  )
}

export function VerifyRepair() {
  return <RepairLog />
}
