import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useWorkbench } from '../../app/WorkbenchContext'
import { Panel, Drawer } from '../../components/common/Panel'
import { Icon } from '../../components/common/Icon'
import { activeRunOf } from '../../domain/selectors'
import { Conversation } from './Conversation'
import { RunSkill } from '../skills/RunSkill'
import type { BenchmarkId } from '../../domain/types'
import type { TaskCandidate } from '../../domain/commands'
import { BENCHMARKS } from '../../runtime/benchmarks'
import { matchingToolSandboxTasks, selectedToolSandboxTask, type ToolSandboxTask } from '../../runtime/toolsandboxTasks'
import { matchingAppWorldTasks, selectedAppWorldTask, type AppWorldTask } from '../../runtime/appworldTasks'

type HomeExample = { title: string; hint: string; prompt: string }

function useViewport() {
  const [vp, setVp] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }))
  useEffect(() => {
    const on = () => setVp({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return vp
}

export function UserConsole({ summary }: { summary?: ReactNode }) {
  const { state, domain, view, command, engine, live, page, navigate, composerDraft, setComposerDraft, runRecovery, studentCatalog } = useWorkbench()
  const run = activeRunOf(domain)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showConversation, setShowConversation] = useState(false)
  const draft = composerDraft.text
  const setDraft = (value: string | ((current: string) => string)) => setComposerDraft(current => ({
    ...current, text: typeof value === 'function' ? value(current.text) : value,
  }))
  const [files, setFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [sendError, setSendError] = useState<string>()
  const autoEnvironment = composerDraft.autoEnvironment
  const setAutoEnvironment = (value: boolean) => setComposerDraft(current => ({ ...current, autoEnvironment: value }))
  const [taskCandidates, setTaskCandidates] = useState<TaskCandidate[]>([])
  const [candidateId, setCandidateId] = useState('')
  const benchmark = state.view.benchmarkDraft
  const allowFiles = autoEnvironment || benchmark === 'mcpmark'
  const sandboxEvaluation = !autoEnvironment && benchmark === 'toolsandbox'
  const appworldSelected = !autoEnvironment && benchmark === 'appworld'
  const [appworldTasks, setAppworldTasks] = useState<AppWorldTask[]>([])
  const [appworldTaskId, setAppworldTaskId] = useState('')
  const [appworldLoading, setAppworldLoading] = useState(false)
  const [appworldError, setAppworldError] = useState<string>()
  const appworldMatches = matchingAppWorldTasks(appworldTasks, draft)
  const appworldTask = selectedAppWorldTask(appworldTasks, draft, appworldTaskId)
  const [sandboxTasks, setSandboxTasks] = useState<ToolSandboxTask[]>([])
  const sandboxTaskId = composerDraft.sandboxTaskId
  const setSandboxTaskId = (value: string) => setComposerDraft(current => ({ ...current, sandboxTaskId: value }))
  const [sandboxLoading, setSandboxLoading] = useState(true)
  const [sandboxError, setSandboxError] = useState<string>()
  const [catalogRetry, setCatalogRetry] = useState(0)
  const { models: students, failed: studentLoadFailed } = studentCatalog
  const selectedStudent = state.view.configDraft.studentModel
  const studentLabel = (id: string) => students.find(student => student.id === id)?.label ?? id
  const [examples, setExamples] = useState<HomeExample[]>([])
  const [exampleLoadFailed, setExampleLoadFailed] = useState(false)
  const sandboxMatches = matchingToolSandboxTasks(sandboxTasks, draft)
  const sandboxTask = selectedToolSandboxTask(sandboxTasks, draft, sandboxTaskId)
  const sandboxGroups = [
    { label: 'Matching this opening message', tasks: sandboxMatches },
    { label: 'Other scenarios', tasks: sandboxTasks.filter(task => !sandboxMatches.includes(task)) },
  ]
  const composer = useRef<HTMLTextAreaElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const runStatus = run?.status ?? 'idle'
  const isRunning = runStatus === 'running'
  const busy = engine.running || isRunning || runStatus === 'paused' || !!runRecovery
  const missingAttachments = allowFiles ? composerDraft.attachmentNames.filter(name => !files.some(file => file.name === name)) : []
  const runDisabledReason = (() => {
    if (!live) return 'Return to live mode to run a task.'
    if (runRecovery?.loading) return 'Restoring task…'
    if (runRecovery?.error) return 'Retry restoring the task or dismiss the notice to start a new one.'
    if (submitting) return 'Preparing task…'
    if (busy) return 'Task running. You can draft your next task.'
    if (!draft.trim()) return 'Enter a task to enable Run.'
    if (missingAttachments.length) return 'Reattach the missing files or remove them before running.'
    if (autoEnvironment && taskCandidates.length > 0 && !candidateId) return 'Select the matching task to continue.'
    if (appworldSelected) {
      if (appworldLoading) return 'Loading AppWorld tasks…'
      if (appworldError) return 'Unable to load AppWorld tasks. Retry to continue.'
      if (appworldMatches.length > 1 && !appworldTask) return 'Select the AppWorld task data.'
      if (appworldTask && !appworldTask.environmentReady) return 'The selected task environment is unavailable.'
    }
    if (sandboxEvaluation) {
      if (sandboxLoading) return 'Loading ToolSandbox scenarios…'
      if (sandboxError) return 'Unable to load ToolSandbox scenarios. Retry to continue.'
      if (!sandboxTask) return 'Select an official ToolSandbox scenario.'
      if (!sandboxTask.environmentReady) return 'The selected scenario environment is unavailable.'
    }
    return undefined
  })()
  const canSend = !runDisabledReason
  const vp = useViewport()

  useEffect(() => {
    const controller = new AbortController()
    setExampleLoadFailed(false)
    fetch('/api/tasks/examples', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error()
        const data: HomeExample[] = await response.json()
        if (!controller.signal.aborted) setExamples(data)
      })
      .catch(() => { if (!controller.signal.aborted) setExampleLoadFailed(true) })
    return () => controller.abort()
  }, [catalogRetry])

  useEffect(() => {
    if (!appworldSelected) return
    const controller = new AbortController()
    setAppworldLoading(true); setAppworldError(undefined)
    fetch('/api/tasks?benchmark=appworld', { signal: controller.signal })
      .then(async response => {
        const data = await response.json()
        if (!response.ok || !Array.isArray(data)) throw new Error('Unable to load AppWorld tasks.')
        if (!controller.signal.aborted) setAppworldTasks(data)
      })
      .catch(error => { if (!controller.signal.aborted) setAppworldError(error.message) })
      .finally(() => { if (!controller.signal.aborted) setAppworldLoading(false) })
    return () => controller.abort()
  }, [appworldSelected, catalogRetry])

  useEffect(() => {
    if (!sandboxEvaluation) return
    const controller = new AbortController()
    setSandboxLoading(true)
    setSandboxError(undefined)
    fetch('/api/tasks?benchmark=toolsandbox&base_only=true', { signal: controller.signal })
      .then(async response => {
        const data = await response.json()
        if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Unable to load ToolSandbox scenarios.')
        if (!Array.isArray(data)) throw new Error('Invalid ToolSandbox task catalog.')
        if (!controller.signal.aborted) setSandboxTasks(data)
      })
      .catch(error => { if (!controller.signal.aborted) setSandboxError(error instanceof Error ? error.message : 'Unable to load ToolSandbox scenarios.') })
      .finally(() => { if (!controller.signal.aborted) setSandboxLoading(false) })
    return () => controller.abort()
  }, [sandboxEvaluation, catalogRetry])

  const selectBenchmark = (next: BenchmarkId) => {
    view({ type: 'SET_BENCHMARK', benchmark: next })
    setSendError(undefined)
  }

  useLayoutEffect(() => {
    if (!composer.current) return
    composer.current.style.height = '0px'
    composer.current.style.height = `${Math.min(140, Math.max(48, composer.current.scrollHeight))}px`
  }, [draft, submitting, vp.w])

  const sendMessage = () => {
    const text = draft
    if (!canSend) return
    setSendError(undefined)
    view({ type: 'SET_PROMPT_DRAFT', prompt: text })
    setSubmitting(true)
    const result = command({ type: 'START_RUN', autoEnvironment: autoEnvironment,
      taskId: autoEnvironment ? candidateId || undefined : sandboxEvaluation ? sandboxTask?.id : appworldSelected ? appworldTask?.id : undefined,
      onCandidates: tasks => { setTaskCandidates(tasks); setCandidateId('') },
      files: allowFiles ? files : [], onSubmitted: error => {
      setSubmitting(false)
      if (error) setSendError(error)
      else {
        setComposerDraft(current => ({ ...current, text: '', sandboxTaskId: '', attachmentNames: allowFiles ? [] : current.attachmentNames }))
        setTaskCandidates([]); setCandidateId(''); if (allowFiles) setFiles([])
      }
    } })
    if (!result.ok) {
      setSubmitting(false)
      setSendError(result.message ?? 'Unable to start this task. Try again.')
    }
  }

  const addFiles = (selected: File[]) => {
    const next = [...files, ...selected]
    if (next.length > 20) return setSendError('Attach up to 20 files per task.')
    if (new Set(next.map(file => file.name)).size !== next.length) return setSendError('Files must have different names. Remove or rename duplicates first.')
    if (next.some(file => file.size > 10 * 1024 * 1024)) return setSendError('Each file must be at most 10 MB.')
    if (next.reduce((sum, file) => sum + file.size, 0) > 50 * 1024 * 1024) return setSendError('Attachments must total at most 50 MB.')
    setFiles(next)
    setComposerDraft(current => ({ ...current, attachmentNames: [...new Set([...current.attachmentNames, ...next.map(file => file.name)])] }))
    setSendError(undefined)
  }

  return (
    <Panel
      icon="chat"
      title="User Console"
      className="console-panel"
      bodyClassName="console-body rl-console"
      expandable={false}
      actions={run && summary && <button type="button" className="btn btn-outline btn-xs" aria-pressed={showConversation}
        onClick={() => setShowConversation(value => !value)}>{showConversation ? 'Run summary' : 'Conversation'}</button>}
    >
      <RunSkill key={run?.id} skill={run?.skill} />

      <Drawer open={showAdvanced} title="Run Settings" onClose={() => setShowAdvanced(false)} wide>
        <div className="run-settings">
          {<div className="advanced-card">
            <label className="run-setting-field">Task setup<select aria-label="Task setup" value={autoEnvironment ? 'auto' : 'manual'}
              disabled={!live || busy || submitting} onChange={event => {
                setAutoEnvironment(event.target.value === 'auto'); setSendError(undefined)
                setTaskCandidates([]); setCandidateId('')
              }}>
              <option value="auto">Automatic tools</option>
              <option value="manual">Manual benchmark</option>
            </select></label>
            {!autoEnvironment && <label className="run-setting-field">Benchmark<select aria-label="Benchmark" value={benchmark} disabled={!live || busy || submitting}
              onChange={event => selectBenchmark(event.target.value as BenchmarkId)}>
              {Object.entries(BENCHMARKS).map(([id, info]) => <option key={id} value={id}>{info.label}</option>)}
            </select></label>}
            <p className="footnote">Automatic setup chooses tools for your task. Manual setup also lets you select official AppWorld tasks or ToolSandbox scenarios.</p>
          </div>}
          <div className="advanced-card">
            <label className="trace-guidance-toggle" title="Prepare experience alongside execution.">
              <input type="checkbox" checked={!state.view.skillDraft && (busy && run ? run.config.traceGuidance !== false : state.view.configDraft.traceGuidance !== false)} disabled={!live || busy || submitting || !!state.view.skillDraft}
                onChange={e => view({ type: 'SET_TRACE_GUIDANCE', enabled: e.target.checked })} />Trace experience · MCPMark / AppWorld
            </label>
            <div className="config-tile">
              <span className="config-icon"><Icon name="brain" size={14} /></span>
              <span className="config-text"><em>Student Model</em><strong>{studentLabel(selectedStudent)}</strong></span>
            </div>
          </div>
        </div>
      </Drawer>

      {!run && !domain.messages.length ? <section className="task-welcome" aria-labelledby="task-welcome-title">
        <h3 id="task-welcome-title">{runRecovery ? 'Your draft is saved' : 'Start a task'}</h3>
        <p>{runRecovery ? runRecovery.loading
          ? 'Reconnecting to your task. You can keep editing your next task below.'
          : 'Retry to restore your task, or dismiss the notice to start a new one.'
          : 'Describe a task below or start with an example.'}</p>
        {!busy && !draft.trim() && <div className="task-examples" aria-label="Example tasks">
          {exampleLoadFailed && <button type="button" className="link-btn" onClick={() => setCatalogRetry(value => value + 1)}>Retry loading examples</button>}
          {examples.map(example => <button type="button" key={example.title} className="task-example" onClick={() => {
            setDraft(example.prompt); setAutoEnvironment(true); setTaskCandidates([]); setCandidateId(''); setSendError(undefined)
            requestAnimationFrame(() => composer.current?.focus())
          }}><strong>{example.title}</strong><span>{example.hint}</span></button>)}
        </div>}
      </section> : run && summary && !showConversation ? summary : <Conversation messages={domain.messages} runId={domain.activeRunId} studentModel={studentLabel(run?.config.studentModel ?? selectedStudent)}
        updating={isRunning && live} visible={page === 'execution'} execution={domain.backend}>
        {domain.backend?.connectionError && <p role="alert" className="warn-line">{domain.backend.connectionError}</p>}
        {runStatus === 'failed' || runStatus === 'blocked' || runStatus === 'awaiting-evidence' ? (
          <div className="live-callout live-blocked" role="alert">
            <Icon name="warning" size={13} />
            <div>
              <strong>{runStatus === 'failed' ? 'Run failed' : 'Run blocked'}</strong>
              <p>{run?.note ?? 'Execution stopped. Review the conversation for details.'}</p>
            </div>
          </div>
        ) : null}
        {runStatus === 'completed' ? (
          <div className="live-callout live-done">
            <Icon name="skill" size={13} />
            <div><strong>Run completed</strong><p>Select this run’s traces and retrieved traces to create a reusable skill.</p>
              <button type="button" className="btn btn-outline btn-xs" disabled={!live} onClick={() => navigate('skills')}>Distill a skill</button>
            </div>
          </div>
        ) : null}
      </Conversation>}

      {/* Composer */}
      {sendError && <p className="composer-error" id="composer-error" role="alert">{sendError}</p>}
      <form className="composer chat-composer" onSubmit={event => { event.preventDefault(); sendMessage() }}>
        {state.view.skillDraft ? <div className="execution-skill-chip" role="status">
          <button type="button" className="link-btn" onClick={() => navigate('skills', { skillId: state.view.skillDraft!.id })}>
            {busy ? 'Next task · ' : ''}Using skill: {state.view.skillDraft.name} · {state.view.skillDraft.followUpdates ? 'automatic version' : `v${state.view.skillDraft.version}`}
          </button>
          <button type="button" className="icon-btn" aria-label="Remove skill from next task" disabled={submitting}
            onClick={() => view({ type: 'SET_EXECUTION_SKILL' })}><Icon name="close" size={14} /></button>
        </div> : null}
        {autoEnvironment && taskCandidates.length > 0 && <div className="sandbox-scenario-picker">
          <label htmlFor="task-candidate">Choose the task data</label>
          <select id="task-candidate" value={candidateId} disabled={!live || busy || submitting}
            onChange={event => { setCandidateId(event.target.value); setSendError(undefined) }}>
            <option value="" disabled>Several tasks share this text</option>
            {taskCandidates.map(task => <option key={task.id} value={task.id}>{task.label}</option>)}
          </select>
          <p className="footnote">These tasks start with different data. Choose the one you intended, then run again.</p>
        </div>}
        {appworldSelected && <div className="sandbox-scenario-picker">
          <label htmlFor="appworld-task">AppWorld task</label>
          <select id="appworld-task" aria-label="AppWorld task" value={appworldTask?.id ?? ''}
            disabled={!live || busy || submitting || appworldLoading || !!appworldError}
            onChange={event => {
              const task = appworldTasks.find(item => item.id === event.target.value)
              setAppworldTaskId(task?.id ?? '')
              if (task) setDraft(task.description)
              setSendError(undefined)
            }}>
            <option value="" disabled>{appworldLoading ? 'Loading official tasks…' : 'Select an official task or enter a custom request'}</option>
            {(['test_normal', 'test_challenge', 'train', 'dev'] as const).map(split => <optgroup key={split} label={split}>
              {appworldTasks.filter(task => task.split === split).map(task => <option key={task.id} value={task.id}>
                {task.label} · {task.description.slice(0, 90)}{task.environmentReady ? '' : ' (setup required)'}
              </option>)}
            </optgroup>)}
          </select>
          <p className="footnote" role={appworldError ? 'alert' : 'status'}>{appworldError ?? (appworldTask
            ? 'Original task data and official scoring. Trace experience enables retrieval, distillation and checkpoint rollback.'
            : appworldMatches.length > 1 ? 'Several tasks share this instruction. Select the intended task data.'
            : 'Custom requests use the base world and have no official score. Paste an original instruction to match an official task.')}
            {appworldError && <button type="button" className="link-btn" onClick={() => setCatalogRetry(value => value + 1)}>Retry</button>}
          </p>
        </div>}
        {sandboxEvaluation && <div className="sandbox-scenario-picker">
          <label htmlFor="toolsandbox-scenario">Official scenario</label>
          <select id="toolsandbox-scenario" aria-label="ToolSandbox scenario" value={sandboxTask?.id ?? ''}
            disabled={!live || busy || submitting || sandboxLoading || !!sandboxError}
            onChange={event => {
              const task = sandboxTasks.find(item => item.id === event.target.value)
              setSandboxTaskId(task?.id ?? '')
              if (task) setDraft(current => current.trim() === task.description.trim() ? current : task.description)
              setSendError(undefined)
            }}>
            <option value="" disabled>{sandboxLoading ? 'Loading official scenarios…'
              : sandboxMatches.length > 1 ? 'Several scenarios share this text — choose one' : 'Choose a scenario or paste its opening message'}</option>
            {sandboxGroups.map(({ label, tasks }) => (
              tasks.length > 0 && <optgroup key={label} label={label}>
                {tasks.map(task => <option key={task.id} value={task.id}>
                  {task.label.replace(/_/g, ' ')}{task.environmentReady ? '' : ' (setup required)'}
                </option>)}
              </optgroup>
            ))}
          </select>
          <p className="footnote" role={sandboxError ? 'alert' : 'status'}>
            {sandboxError ?? (sandboxLoading ? 'Loading task data…'
              : sandboxTask && !sandboxTask.environmentReady ? sandboxTask.missing.join('; ')
              : draft.trim() && !sandboxMatches.length ? 'No exact original prompt found. Choose an official scenario above.'
              : sandboxMatches.length > 1 && !sandboxTask ? 'These scenarios have different initial states or follow-up requests. Select the intended one.'
              : 'Official task state and scoring. The user simulator replies automatically in the conversation.')}
            {sandboxError && <button type="button" className="link-btn" onClick={() => setCatalogRetry(value => value + 1)}>Retry</button>}
          </p>
        </div>}
        {missingAttachments.length > 0 && <div className="attachment-reminder" role="status">
          <span>Reattach files after refresh: {missingAttachments.join(', ')}</span>
          <button type="button" className="link-btn" onClick={() => setComposerDraft(current => ({ ...current, attachmentNames: files.map(file => file.name) }))}>Remove missing files</button>
        </div>}
        {allowFiles && files.length > 0 && <ul className="composer-attachments" aria-label="Attached files">
          {files.map(file => <li key={file.name} className="attachment-chip">
            <Icon name="document" size={13} />
            <span className="attachment-name" title={file.name}>{file.name}</span>
            <span className="attachment-size">{file.size < 1024 ? `${file.size} B` : file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} KB` : `${(file.size / (1024 * 1024)).toFixed(1)} MB`}</span>
            <button type="button" aria-label={`Remove ${file.name}`} disabled={submitting || !live}
              onClick={() => {
                setFiles(current => current.filter(item => item.name !== file.name))
                setComposerDraft(current => ({ ...current, attachmentNames: current.attachmentNames.filter(name => name !== file.name) }))
                setSendError(undefined)
              }}><Icon name="close" size={11} /></button>
          </li>)}
        </ul>}
        <textarea
          ref={composer}
          rows={2}
          maxLength={32000}
          placeholder={busy ? 'Draft your next task…' : sandboxEvaluation ? 'Paste an original ToolSandbox opening message…' : 'Paste a task or describe what to do…'}
          aria-label="Message"
          aria-describedby={sendError ? 'composer-error' : undefined}
          disabled={!live || submitting}
          // Retain the pending draft for failures/refresh, but clear the visible input immediately.
          value={submitting ? '' : draft}
          onChange={event => { setDraft(event.target.value); setSendError(undefined); setTaskCandidates([]); setCandidateId('') }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault()
              sendMessage()
            }
          }}
        />
        <div className="composer-actions">
          <select className="rl-model" aria-label="Student model" disabled={!live || busy || submitting || !students.length} value={selectedStudent}
            onChange={e => view({ type: 'SET_STUDENT_MODEL', model: e.target.value })}>
            {students.length ? students.map(student => <option key={student.id} value={student.id}>{student.label}</option>)
              : <option value={selectedStudent}>{studentLoadFailed ? selectedStudent : 'Loading models…'}</option>}
          </select>
          <button type="button" className="icon-btn" aria-label="Advanced settings" onClick={() => setShowAdvanced(true)}><Icon name="gear" size={16} /></button>
          {allowFiles && <>
            <input type="file" ref={filePicker} multiple hidden aria-label="Choose files" disabled={!live || submitting}
              onChange={event => { addFiles(Array.from(event.target.files ?? [])); event.target.value = '' }} />
            <button type="button" className="attach-btn" aria-label="Upload files" title="Attach files · up to 20 files, 10 MB each"
              disabled={!live || submitting} onClick={() => filePicker.current?.click()}><Icon name="paperclip" size={18} /></button>
          </>}
          <button type="submit" className="btn btn-primary btn-run composer-run-button" disabled={!canSend}
            aria-busy={submitting} aria-describedby={sendError ? 'composer-error' : undefined} title={runDisabledReason ?? 'Run task'}>
            <Icon name={submitting ? 'spinner' : 'play'} size={13} />{submitting ? 'Preparing…' : 'Run'}
          </button>
        </div>
        {studentLoadFailed && <button type="button" className="link-btn" onClick={studentCatalog.retry}>Retry loading models</button>}
      </form>
    </Panel>
  )
}
