import { useWorkbench } from './WorkbenchContext'
import { Icon } from '../components/common/Icon'
import { eventsOfRun, fmtElapsed } from '../domain/selectors'

export function EventLogDrawer() {
  const { state, domain, view } = useWorkbench()
  const open = state.view.drawer?.kind === 'events'
  if (!open) return null
  const events = eventsOfRun(domain).slice().reverse()
  return (
    <div className="drawer-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) view({ type: 'CLOSE_DRAWER' }) }}>
      <aside className="drawer drawer-events" role="dialog" aria-modal="true" aria-label="Event log" onKeyDown={(e) => { if (e.key === 'Escape') view({ type: 'CLOSE_DRAWER' }) }}>
        <header className="drawer-head">
          <h3>Event log · run {domain.activeRunId ?? '—'}</h3>
          <button type="button" className="icon-btn" onClick={() => view({ type: 'CLOSE_DRAWER' })} aria-label="Close">✕</button>
        </header>
        <div className="drawer-body">
          <p className="footnote">Select an event to inspect its state in read-only history mode.</p>
          <ul className="event-list">
            {events.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  className={`event-row ${state.view.historyEventId === e.id && state.view.mode === 'history' ? 'is-active' : ''}`}
                  onClick={() => { view({ type: 'SET_HISTORY_EVENT', eventId: e.id }); view({ type: 'CLOSE_DRAWER' }) }}
                >
                  <span className="event-id">{e.id}</span>
                  <span className="event-type">{(e.payload as any).backendEvent?.type ?? e.type}</span>
                  <span className="event-time">{fmtElapsed(e.elapsedAt)}</span>
                  <span className="event-summary">{summarize(e.type, e.payload as Record<string, unknown>)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  )
}

function summarize(type: string, p: Record<string, any>): string {
  if (p.backendEvent) return JSON.stringify(p.backendEvent.payload).slice(0, 250)
  switch (type) {
    case 'EXECUTION_STARTED': return p.attempt?.id ?? ''
    case 'EXECUTION_FINISHED':
    case 'VERIFY_STARTED': return p.attemptId ?? ''
    case 'VERIFY_DECIDED': return `${p.verification?.id ?? ''} → ${p.verification?.decision ?? ''}`
    default: return ''
  }
}

export function FollowToggle() {
  const { state, view } = useWorkbench()
  return (
    <button
      type="button"
      className={`btn btn-xs ${state.view.followExecution ? 'btn-primary-soft' : 'btn-outline'}`}
      onClick={() => view({ type: 'SET_FOLLOW', follow: !state.view.followExecution })}
      title="Follow execution: the current subtask tracks running nodes. Selecting a node turns this off."
    >
      <Icon name="workflow" size={11} /> {state.view.followExecution ? 'Follow: on' : 'Follow: off'}
    </button>
  )
}
