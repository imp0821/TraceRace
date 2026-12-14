import { Fragment, type ReactNode } from 'react'
import { Panel } from '../../components/common/Panel'
import { fmtElapsed, type GanttBar, type GanttModel } from '../../domain/selectors'
import type { Run } from '../../domain/types'
import type { lifecycleModel } from '../pipeline/lifecycle'

export type LiveStep = ReturnType<typeof lifecycleModel>

export function measuredMode(run?: Run) {
  if (run?.skill) return 'Skill execution'
  if (run?.config.traceGuidance) return 'TraceRace'
  return run?.config.kevVerification ? 'Verified execution' : 'No Trace'
}

function Axis({ start, end }: { start: number; end: number }) {
  return <div className="live-axis">{[0, 1, 2, 3, 4].map(i =>
    <span key={i}>{fmtElapsed(start + (end - start) * i / 4)}</span>)}</div>
}

function Interval({ start, end, from, to, tone, label, hint, onPick, selected }: {
  start: number; end: number; from: number; to: number; tone: string; label: string; hint?: string; onPick?: () => void; selected?: boolean
}) {
  const scale = Math.max(1, to - from)
  const left = Math.max(0, Math.min(100, (start - from) * 100 / scale))
  const width = Math.min(100 - left, Math.max(0, end - start) * 100 / scale)
  const props = { className: `live-interval is-${tone}${selected ? ' is-selected' : ''}`, style: { left: `${left}%`, width: `${width}%` },
    title: `${hint ?? label} · ${fmtElapsed(start)} – ${fmtElapsed(end)}` }
  return onPick
    ? <button type="button" {...props} aria-label={props.title} aria-pressed={selected} onClick={onPick}>{width >= 4 ? label : ''}</button>
    : <span {...props} aria-label={props.title}>{width >= 8 ? label : ''}</span>
}

function WholeTask({ run, timeline, step, pick }: { run?: Run; timeline: GanttModel; step: LiveStep; pick: (id: string, attempt: string) => void }) {
  const { bars, milestones, startMs, now } = timeline
  const mode = run ? measuredMode(run) : 'TraceRace'
  const modes = Array.from(new Set(['No Trace', 'Sequential Retrieval', ...(mode === 'TraceRace' ? [] : ['TraceRace']), mode]))
  return <div className="live-whole" aria-label="Whole task timeline">
    <div className="live-axis-title">Whole task</div><Axis start={startMs} end={now} />
    {modes.map(label => <Fragment key={label}>
      <strong className={`live-mode ${label === mode ? 'is-current' : ''}`}>{label}</strong>
      <div className="live-track live-whole-track">
        {label !== mode ? <span className="live-unmeasured">No comparison run</span> : <>
          {bars.filter(b => b.kind === 'planning').map(b =>
            <Interval key={b.id} {...b} from={startMs} to={now} tone="planning" label="Plan" hint={b.label} />)}
          {bars.filter((b): b is GanttBar => b.kind === 'exec').map(b =>
            <Interval key={b.id} {...b} from={startMs} to={now} tone={b.status === 'reverted' ? 'reverted' : 'student'} label={b.subtaskId}
              hint={b.label} onPick={() => pick(b.subtaskId, b.attemptId)} selected={b.attemptId === step.attempt?.id} />)}
          {bars.filter(b => b.kind === 'contextual').map(b => <Interval key={b.id} {...b} from={startMs} to={now} tone="line" label="" hint={b.label} />)}
          {milestones.map(m => <span key={m.id} title={`${m.subtaskId} · ${m.decision} · ${fmtElapsed(m.at)}`}
            className={`live-mark ${m.decision === 'REJECT' ? 'is-bad' : ''}`}
            style={{ left: `${100 * (m.at - startMs) / Math.max(1, now - startMs)}%` }} />)}
        </>}
      </div>
    </Fragment>)}
  </div>
}

function Lane({ tone, index, name, caption, children }: { tone: string; index: number; name: string; caption?: string; children?: ReactNode }) {
  return <>
    <div className={`rl-lane-head is-${tone}`}><span className="no">{index}</span><span className="nm"><b>{name}</b></span></div>
    <div className="live-track live-zoom-track">{caption && <div className="live-lane-caption">{caption}</div>}{children}</div>
  </>
}

export function LiveRelayTimeline({ run, step, timeline, toolCount, pick }: {
  run?: Run; step: LiveStep; timeline: GanttModel; toolCount: number; pick: (id: string, attempt: string) => void
}) {
  const { attempt, synthesis, execution, gate, verification } = step
  const stages = synthesis?.traceStages
  const from = attempt?.at ?? 0
  const to = Math.max(from, ...[execution?.end, synthesis?.end, gate?.end, step.committedAt].filter((n): n is number => n !== undefined))
  const span = (part: { start: number; end: number } | undefined, tone: string, label: string) =>
    part && <Interval {...part} from={from} to={to} label={label} tone={tone} />
  return <Panel icon="bolt" title="Speculative Execution Pipeline" expandable={false} className="rl-pipeline" bodyClassName="rl-pipeline-body"
    actions={run && <span className="live-source">{run.status === 'running' ? 'Live events' : 'Recorded events'}</span>}>
    {run ? <WholeTask run={run} timeline={timeline} step={step} pick={pick} /> : <div className="live-idle">Start a run to see its timeline.</div>}
    <div className="rl-race-legend"><span><i className="k live-plan-key" />planning</span><span><i className="k run" />student executes</span>
      <span><i className="k frag" />trace preparation</span><span><i className="k gate" /><i className="k gate bad" />verification decision</span></div>
    <div className="rl-zoom-head"><span className="rl-zoom-tag">Step</span><b>{step.subtask.id}</b>
      <span className="rl-zoom-title">{step.subtask.id && step.subtask.label}</span>
      {attempt && <span className="rl-status">{step.status}</span>}</div>
    <div className="live-zoom" aria-label="Selected attempt timeline">
      <div className="live-axis-title">{attempt ? `Attempt ${attempt.ordinal}` : ''}</div>{attempt ? <Axis start={from} end={to} /> : <div />}
      <Lane tone="p" index={1} name="Fragment Composition" caption={stages ? 'Retrieval and distillation' : step.replay ? 'Replay attempt' : undefined}>
        {span(stages?.retrieval, 'retrieval', 'Retrieve')}{span(stages?.distillation, 'distill', 'Distill')}
      </Lane>
      <Lane tone="g" index={2} name="Student attempt" caption={attempt ? `A${attempt.ordinal} · ${toolCount} tool call${toolCount === 1 ? '' : 's'}` : undefined}>
        {span(execution, 'student', attempt?.kind === 'replay' ? 'Replay' : 'Execute')}
      </Lane>
      <Lane tone="o" index={3} name="Validation" caption={verification ? `${verification.model ?? 'Verifier'} · ${verification.decision} · ${fmtElapsed(verification.at)}`
        : step.attempt?.verificationFailure ? 'Verification failed' : gate ? 'Verifying' : undefined}>
        {span(gate, verification?.decision === 'REJECT' ? 'rejected' : 'verify', verification?.decision ?? 'Verify')}
      </Lane>
    </div>
  </Panel>
}
