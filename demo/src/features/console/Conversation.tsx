import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ConsoleMessage, DomainState } from '../../domain/types'
import { Icon } from '../../components/common/Icon'
import { benchmarkInfo } from '../../runtime/benchmarks'
import './Conversation.css'

export function Conversation({ messages, runId, studentModel, updating, visible, execution, children }: {
  messages: ConsoleMessage[]
  runId?: string
  studentModel: string
  updating: boolean
  visible: boolean
  execution?: DomainState['backend']
  children?: ReactNode
}) {
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [following, setFollowing] = useState(true)
  const entries = conversationEntries(messages)
  const stopped = ['completed', 'failed', 'blocked'].includes(execution?.executionStatus ?? '')

  const inspectDetails = () => {
    follow.current = false
    setFollowing(false)
  }

  const jumpToLatest = () => {
    follow.current = true
    setFollowing(true)
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }

  useLayoutEffect(jumpToLatest, [runId])
  useLayoutEffect(() => {
    if (visible && follow.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [messages, updating, visible, execution?.executionStatus])
  useLayoutEffect(() => {
    const element = feed.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      if (follow.current && element.clientHeight) element.scrollTop = element.scrollHeight
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return <section className="conversation-section" aria-labelledby="conversation-heading">
    <div className="conversation-head">
      <h3 id="conversation-heading">Conversation ({entries.length})</h3>
      {!following ? <button type="button" className="link-btn" onClick={jumpToLatest}>Latest ↓</button>
        : updating && <span className="conversation-live"><i className="dot" /> Live</span>}
    </div>
    <div className="conversation conversation-feed" ref={feed} role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions" tabIndex={0}
      onScroll={event => {
        const element = event.currentTarget
        if (!element.clientHeight) return
        const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 32
        follow.current = atBottom
        setFollowing(atBottom)
      }}>
      {messages.length === 0 && <p className="mini-empty">Describe a task in the chat box below to begin.</p>}
      {entries.map(entry => entry.kind === 'message'
        ? <Message key={entry.message.id} message={entry.message} modelName={studentModel} />
        : <ToolActivity key={entry.messages[0].id} messages={entry.messages} modelName={studentModel}
            updating={updating && !stopped && entry.messages[0].runId === runId} inspectDetails={inspectDetails} />)}
      {updating && !stopped && execution?.pendingModel && <div className="conversation-progress" role="status">
        Generating… <span className="conversation-step">{execution.pendingModel.subtaskId ?? (execution.benchmark === 'mcpmark' ? 'Planning' : 'Conversation')}</span>
      </div>}
      {updating && !stopped && execution?.pendingUserModel && <div className="conversation-progress" role="status">User simulator responding…</div>}
      {children}
    </div>
  </section>
}

type ConversationEntry = { kind: 'message'; message: ConsoleMessage } | { kind: 'tools'; messages: ConsoleMessage[] }

function conversationEntries(messages: ConsoleMessage[]): ConversationEntry[] {
  const entries: ConversationEntry[] = []
  for (const message of messages) {
    if (message.kind !== 'tool-call' && message.kind !== 'tool-result') {
      entries.push({ kind: 'message', message })
      continue
    }
    const previous = entries[entries.length - 1]
    if (previous?.kind === 'tools' && previous.messages[0].runId === message.runId && previous.messages[0].subtaskId === message.subtaskId) previous.messages.push(message)
    else entries.push({ kind: 'tools', messages: [message] })
  }
  return entries
}

function ToolActivity({ messages, modelName, updating, inspectDetails }: {
  messages: ConsoleMessage[]
  modelName: string
  updating: boolean
  inspectDetails: () => void
}) {
  const calls = messages.filter(message => message.kind === 'tool-call').length
  const results = messages.filter(message => message.kind === 'tool-result').length
  const pending = updating && calls > results
  const stepId = messages[0].subtaskId

  return <details className="conversation-activity" data-tool-activity data-subtask-id={stepId}
    onToggle={event => { if (event.currentTarget.open) inspectDetails() }}>
    <summary>
      <span className="conversation-activity-status" role="status">{pending ? 'Calling tool…' : 'Tool activity'}</span>
      {stepId && <span className="conversation-step">{stepId}</span>}
      <span className="conversation-details-hint">View details</span>
    </summary>
    <div className="conversation-activity-details">
      {messages.map(message => <Message key={message.id} message={message} modelName={modelName} />)}
    </div>
  </details>
}

function Message({ message, modelName }: { message: ConsoleMessage; modelName: string }) {
  const tool = message.kind === 'tool-call' || message.kind === 'tool-result'
  const model = message.kind === 'model-output'
  const name = message.actor === 'user-simulator' ? `User simulator${tool ? ` · ${message.toolName ?? 'end_conversation'}` : ''}`
    : message.role === 'user' ? 'You' : model ? message.studentModel ?? modelName
    : tool ? `${message.benchmark && message.benchmark !== 'mcpmark' ? benchmarkInfo(message.benchmark).label : 'MCP'} · ${message.toolName}` : 'TraceRace Agent'
  return <div className={`msg msg-${message.role}`} data-message-kind={message.kind ?? 'status'} data-subtask-id={message.subtaskId}>
    <span className="msg-avatar">{message.role === 'user' ? 'U' : <Icon name="logo" size={16} />}</span>
    <div className="msg-body">
      <div className="conversation-message-head">
        <span className="msg-who">{name}</span>
        {(message.subtaskId || model) && <span className="conversation-step">{message.subtaskId ?? (message.benchmark === 'mcpmark' ? 'Planning' : 'Conversation')}</span>}
        {model && message.turn !== undefined && <span className="conversation-turn">Turn {message.turn}</span>}
      </div>
      {tool ? <details className={`conversation-tool${message.failed ? ' tool-failed' : ''}`}>
        <summary>{message.kind === 'tool-call' ? 'Tool call · arguments' : message.failed ? 'Tool error · result' : 'Tool result'}</summary>
        <pre>{message.text}</pre>
      </details> : <p>{message.text}</p>}
      {!!message.attachments?.length && <ul className="message-attachments" aria-label="Message attachments">
        {message.attachments.map(file => <li key={file.name}><Icon name="paperclip" size={12} /><span>{file.name}</span></li>)}
      </ul>}
    </div>
  </div>
}
