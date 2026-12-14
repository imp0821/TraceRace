import { useWorkbench } from '../../app/WorkbenchContext'
import { Panel } from '../../components/common/Panel'
import { currentSubtask, resolveAttempt, subtasksOf } from '../../domain/selectors'

export function LiveRelayTracePage({ hidden }: { hidden: boolean }) {
  const { domain, state, view, setPage } = useWorkbench()
  const steps = subtasksOf(domain)
  const selected = currentSubtask(domain, state.view.currentSubtaskId)
  const attempt = resolveAttempt(domain, selected.id, state.view.attemptSelection[selected.id])
  const guidance = domain.backend.guidanceByAttempt?.[attempt?.id ?? '']
  const fragments = guidance?.fragments ?? []
  return <main className="workbench live-graph-page" role="tabpanel" id="traces-page" aria-labelledby="traces-tab" hidden={hidden}>
    <Panel icon="workflow" title="Workflow" expandable={false}>
      {steps.map(step => <button type="button" key={step.id} className="live-graph-step" aria-pressed={selected.id === step.id}
        onClick={() => view({ type: 'SELECT_SUBTASK', subtaskId: step.id })}><b>{step.id}</b> {step.label}</button>)}
    </Panel>
    <Panel icon="database" title="Trace Graph" expandable={false} actions={<button type="button" className="btn btn-outline btn-xs" onClick={() => setPage('execution')}>Execution ↗</button>}>
      {fragments.length ? <div className="live-graph-links" aria-label="Fragments retrieved for the selected attempt">
        <div className="live-graph-source"><b>{selected.id} · {selected.label}</b><span>A{attempt?.ordinal} · {fragments.length} retrieved fragments</span></div>
        <ul>{fragments.map(f => <li key={f.fragmentId}><strong>{f.title}</strong><span>{f.taskId} · steps {f.stepIds.join(', ')}</span>
          <small>{f.fragmentId}</small></li>)}</ul></div> : <p className="live-note">No retrieved fragments recorded for this selection.</p>}
    </Panel>
  </main>
}
