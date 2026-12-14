import { useEffect, useRef, useState } from 'react'
import { useWorkbench } from '../../app/WorkbenchContext'
import { Drawer, Panel } from '../../components/common/Panel'
import { activeRunOf, fmtElapsed, ganttModel, subtasksOf } from '../../domain/selectors'
import type { Run } from '../../domain/types'
import { BenchmarkRunDetails } from '../console/BenchmarkRunDetails'
import { UserConsole } from '../console/UserConsole'
import { lifecycleModel } from '../pipeline/lifecycle'
import { RepairLog } from '../verification/VerifyRepair'
import { LiveRelayDetails } from './LiveRelayDetails'
import { LiveRelayTimeline, measuredMode, type LiveStep } from './LiveRelayTimeline'
import { RelayLayout } from './RelayLayout'
import { revealX } from './sideScroll'
import './live-relay.css'

function stepTone(step: LiveStep) {
  if (step.committed || step.status === 'Completed') return { css: 'is-done', mark: '✓' }
  if (step.reverted || step.verification?.decision === 'REJECT' || step.attempt?.status === 'blocked' || step.attempt?.executionFailure || step.status === 'Stopped (limit reached)') {
    return { css: 'is-caught-now', mark: '✗' }
  }
  return step.attempt ? { css: 'is-running', mark: '●' } : { css: 'is-pending', mark: '○' }
}

function LiveWorkflow({ steps, selected }: { steps: LiveStep[]; selected: string }) {
  const { view } = useWorkbench()
  const track = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const chip = track.current?.querySelector<HTMLElement>('.is-sel')
    if (chip) revealX(track.current, chip.offsetLeft, chip.offsetLeft + chip.offsetWidth, 8)
  }, [selected])
  return <Panel icon="workflow" title="Workflow" expandable={false} className="rl-wf-panel" bodyClassName="rl-wf-body">
    {steps.length ? <div className={`rl-wf-row ${steps.length > 4 ? 'is-many' : ''}`}><div className="rl-wf-view"><div className="rl-wf-track" ref={track}>
      {steps.map(step => {
        const { id, label } = step.subtask
        const tone = stepTone(step)
        return <div key={id} className={`rl-wf-chip ${tone.css} ${selected === id ? 'is-sel' : ''}`}>
          <button type="button" className="rl-wf-main" aria-pressed={selected === id} onClick={() => view({ type: 'SELECT_SUBTASK', subtaskId: id })}>
            <span className="rl-wf-head"><b>{id}</b><span className="rl-wf-title" title={label}>{label}</span></span>
            <span className="rl-wf-status">{tone.mark} {step.attempt && `A${step.attempt.ordinal} · `}{step.status}</span>
          </button></div>
      })}
    </div></div></div> : <div className="rl-wf-empty">Waiting for the workflow plan</div>}
  </Panel>
}

function LiveThread({ run, steps, elapsed }: { run: Run; steps: LiveStep[]; elapsed: number }) {
  const { domain, state, view, navigate } = useWorkbench()
  const [records, setRecords] = useState(false)
  const checks = domain.backend.scenarioEvaluation
  const official = domain.backend.officialEvaluation
  return <div className="rl-thread live-thread">
    <div className="rl-user"><p title={run.prompt}>{run.prompt}</p></div>
    <div className="live-run-summary"><strong>{measuredMode(run)}</strong>
      <span>{domain.backend.studentResponseModel ?? run.config.studentModel}</span></div>
    <div className="live-card-line"><strong>{run.status}</strong><span>{fmtElapsed(elapsed)}</span></div>
    <div className="rl-worklist">{steps.map(s => {
      const { id, label } = s.subtask
      const tone = stepTone(s)
      return <button key={id} type="button" className={id === state.view.currentSubtaskId ? 'is-cur' : ''} title={label}
        onClick={() => view({ type: 'SELECT_SUBTASK', subtaskId: id })}><i className={tone.css === 'is-done' ? 'ok' : tone.css === 'is-caught-now' ? 'bad' : 'plain'}>{tone.mark}</i>
        <em>{id}</em><span>{label}</span><small>{s.status}</small></button>
    })}</div>
    {checks && <div className={`rl-verdict ${checks.success ? 'is-ok' : 'is-bad'}`}><b>{checks.success ? '✓' : '✗'} Task checker · {checks.checks.filter(c => c.passed).length}/{checks.checks.length} passed</b>
      <ul>{checks.checks.map(c => <li key={c.name} className={c.passed ? '' : 'is-bad'}><span>{c.name}</span><i>{c.passed ? '✓' : '✗'}</i></li>)}</ul></div>}
    {official?.success !== undefined && <p className="live-note">AppWorld official checks · {official.success ? 'passed' : 'failed'} · {official.numTests} tests</p>}
    {domain.backend.connectionError && <p className="warn-line" role="alert">{domain.backend.connectionError}</p>}
    {run.note && ['failed', 'blocked', 'awaiting-evidence'].includes(run.status) && <p className="live-note">{run.note}</p>}
    <div className="live-record-links"><button type="button" className="link-btn" onClick={() => setRecords(true)}>Run records</button>
      <button type="button" className="link-btn" onClick={() => view({ type: 'OPEN_DRAWER', drawer: { kind: 'events' } })}>Event log</button>
      {run.status === 'completed' && <button type="button" className="link-btn" onClick={() => navigate('skills')}>Distill a skill</button>}</div>
    <Drawer open={records} title="Run records" onClose={() => setRecords(false)} wide>
      <BenchmarkRunDetails /><RepairLog />
    </Drawer>
  </div>
}

export function LiveRelayExecution({ hidden }: { hidden: boolean }) {
  const { domain, state, view, now } = useWorkbench()
  const run = activeRunOf(domain)
  const timeline = ganttModel(domain, now)
  const steps = subtasksOf(domain).map(s => lifecycleModel(domain, now, s.id, undefined, timeline))
  const selected = state.view.currentSubtaskId
  const step = lifecycleModel(domain, now, selected, state.view.attemptSelection[selected], timeline)
  const tools = domain.backend.tools.filter(tool => tool.subtaskId === step.subtask.id &&
    (tool.attemptId ? tool.attemptId === step.attempt?.id : step.attempts.length <= 1))
  const guidance = domain.backend.guidanceByAttempt?.[step.attempt?.id ?? '']
  return <RelayLayout hidden={hidden}
    console={<UserConsole summary={run && <LiveThread key={run.id} run={run} steps={steps} elapsed={timeline.now - timeline.startMs} />} />}
    center={<><LiveWorkflow steps={steps} selected={step.subtask.id} />
      <LiveRelayTimeline run={run} step={step} timeline={timeline} toolCount={tools.length} pick={(id, attemptId) => {
        view({ type: 'SELECT_SUBTASK', subtaskId: id })
        view({ type: 'SELECT_ATTEMPT', subtaskId: id, attemptId })
      }} /></>}
    details={<LiveRelayDetails step={step} tools={tools} guidance={guidance} />} />
}
