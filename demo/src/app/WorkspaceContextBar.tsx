import { useWorkbench } from './WorkbenchContext'
import { FollowToggle } from './WorkbenchLayout'
import { activeRunOf, workflowReady } from '../domain/selectors'
import { runOverview } from './runOverview'
import { RelayOverview } from '../features/relay/RelayExecutionPage'

export function WorkspaceContextBar() {
  const { page, demoView, state, domain, engine, view, canGoBack, goBack } = useWorkbench()
  const run = activeRunOf(domain)
  const overview = runOverview(state.domain, engine.now)
  if (page === 'execution' && demoView) return <RelayOverview />
  if (page !== 'execution' || !overview && !engine.running) return canGoBack
    ? <div className="workspace-context"><button type="button" className="btn btn-outline btn-xs" onClick={goBack}>← Back</button></div> : null
  return <div className="workspace-context" aria-label="Shared run context">
    {canGoBack && <button type="button" className="btn btn-outline btn-xs" onClick={goBack}>← Back</button>}
    <div className="run-overview" role="group" aria-label="Run progress">
      <div className="run-overview-field context-run" title={overview?.runId}>
        <span className="context-caption">Status</span>
        <strong className={`run-overview-status is-${overview?.tone ?? 'running'}`}>{overview?.status ?? 'Preparing'}</strong>
      </div>
      <div className="run-overview-field run-overview-activity" title={overview?.detail}>
        <span className="context-caption">Activity</span>
        <strong>{overview?.activity ?? 'Preparing tools'}</strong>
      </div>
      <div className="run-overview-field run-overview-count" title="Completed steps; updates after the result is committed.">
        <span className="context-caption">Completed</span>
        <strong>{overview?.total === undefined ? '—' : `${overview.completed} / ${overview.total}`}</strong>
      </div>
      <div className="run-overview-field run-overview-elapsed">
        <span className="context-caption">Elapsed</span>
        <strong>{overview?.elapsed ?? '—'}</strong>
      </div>
    </div>
    <div className="context-actions">
      {state.view.mode === 'history'
        ? <button type="button" className="btn btn-outline btn-xs" onClick={() => view({ type: 'BACK_TO_LIVE' })}>Return to live</button>
        : run && workflowReady(domain) && <FollowToggle />}
    </div>
  </div>
}
