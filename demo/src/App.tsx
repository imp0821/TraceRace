import { WorkbenchProvider, useWorkbench } from './app/WorkbenchContext'
import { EventLogDrawer } from './app/WorkbenchLayout'
import { TopBar } from './app/TopBar'
import { Icon } from './components/common/Icon'
import { SkillLibrary } from './features/skills/SkillLibrary'
import { LiveRelayExecution } from './features/relay/LiveRelayExecution'
import { LiveRelayTracePage } from './features/relay/LiveRelayTracePage'
import { RelayProvider } from './features/relay/RelayContext'
import { RelayExecutionPage } from './features/relay/RelayExecutionPage'
import { RelayTracePage } from './features/relay/RelayTracePage'
import { RelaySkillPage } from './features/relay/RelaySkillPage'
import './styles/tokens.css'
import './styles/layout.css'
import './styles/components.css'
import './styles/viewport.css'
import './styles/navigation.css'
import './styles/pipeline.css'
import './styles/library.css'
import './styles/step-details.css'

/* All pages stay mounted so navigation preserves local panel state and
   the shared engine continues running while inspecting traces. */

function HistoryStrip() {
  const { state, domain, view, now } = useWorkbench()
  if (state.view.mode === 'live') return null
  const event = state.view.historyEventId ? domain.events.find((e) => e.id === state.view.historyEventId) : undefined
  return (
    <div className="history-banner" role="status">
      <Icon name="history" size={13} />
      <span>
        History inspection: <strong>{event?.id ?? ''}</strong> · {event?.type ?? ''} · t = {(Math.max(0, event?.elapsedAt ?? now) / 1_000).toFixed(1)}s.
        Read-only event history. Actions that change the run are disabled.
      </span>
      <button type="button" className="btn btn-outline btn-xs" onClick={() => view({ type: 'BACK_TO_LIVE' })}>Return to live</button>
    </div>
  )
}

function Workspace() {
  const { page, demoView, runRecovery, command } = useWorkbench()
  const workspace = (
    <div className="app-root">
      <TopBar />
      {!demoView && runRecovery && <div className={`run-recovery-notice ${runRecovery.error ? 'has-error' : ''}`} role={runRecovery.error ? 'alert' : 'status'}>
        <Icon name={runRecovery.loading ? 'spinner' : 'warning'} size={16} />
        <span>{runRecovery.loading ? 'Restoring your task…' : `Unable to restore task: ${runRecovery.error}`}</span>
        {!runRecovery.loading && <>
          <button type="button" className="btn btn-outline btn-xs" onClick={() => command({ type: 'OPEN_RUN', runId: runRecovery.runId, inspection: runRecovery.inspection })}>Retry</button>
          <button type="button" className="btn btn-outline btn-xs" onClick={() => command({ type: 'CLEAR_RUN' })}>Dismiss</button>
        </>}
      </div>}
      {!demoView && <HistoryStrip />}
      {demoView ? <RelayTracePage hidden={page !== 'traces'} /> : <LiveRelayTracePage hidden={page !== 'traces'} />}
      {demoView ? <RelayExecutionPage hidden={page !== 'execution'} /> : <LiveRelayExecution hidden={page !== 'execution'} />}
      {demoView ? <RelaySkillPage hidden={page !== 'library'} /> : <main className="workbench workbench-library" id="library-page" role="tabpanel" aria-labelledby="library-tab" hidden={page !== 'library'}>
        <div className="col library-skills" data-library-section="skills"><SkillLibrary /></div>
      </main>}
      <EventLogDrawer />
    </div>
  )
  return demoView ? <RelayProvider>{workspace}</RelayProvider> : workspace
}

export default function App() {
  return <WorkbenchProvider><Workspace /></WorkbenchProvider>
}
