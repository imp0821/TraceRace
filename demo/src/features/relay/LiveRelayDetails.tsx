import { Panel } from '../../components/common/Panel'
import { useWorkbench } from '../../app/WorkbenchContext'
import type { DomainState, LiveGuidance } from '../../domain/types'
import { Card } from './RelayLayout'
import type { LiveStep } from './LiveRelayTimeline'

type Tool = DomainState['backend']['tools'][number]
export type FragmentRecord = NonNullable<LiveGuidance['fragments']>[number]

function score(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : '—'
}

export function FragmentTable({ fragments }: { fragments: FragmentRecord[] }) {
  return <table className="live-table live-fragments"><thead><tr><th>Teacher fragment</th><th>Relevance</th><th>Utility</th><th>Score</th></tr></thead>
    <tbody>{fragments.map(f => <tr key={f.fragmentId}><td title={f.fragmentId}>{f.title || f.fragmentId}</td>
      <td>{score(f.relevance)}</td><td>{score(f.utilityAtRetrieval)}</td><td>{score(f.rankScore)}</td></tr>)}</tbody></table>
}

function callGroups(tools: Tool[]) {
  const groups = new Map<string, { total: number; returned: number; failed: number }>()
  for (const tool of tools) {
    const group = groups.get(tool.name) ?? { total: 0, returned: 0, failed: 0 }
    group.total++
    if (tool.result !== undefined) group.returned++
    if (tool.failed) group.failed++
    groups.set(tool.name, group)
  }
  return [...groups]
}

interface RankedTrack { song_id: number; title: string; play_count: number }
interface Ranking { tracks: RankedTrack[]; uniqueTracksScanned: number }

function songRanking(tools: Tool[]): Ranking | undefined {
  const call = [...tools].reverse().find(t => t.name === 'spotify__rank_library_songs' && t.result && !t.failed)
  const data = (call?.result as { structuredContent?: Partial<Ranking> } | undefined)?.structuredContent
  if (typeof data?.uniqueTracksScanned === 'number' && Array.isArray(data.tracks)) {
    return { uniqueTracksScanned: data.uniqueTracksScanned, tracks: data.tracks }
  }
}

export function LiveRelayDetails({ step, tools, guidance }: { step: LiveStep; tools: Tool[]; guidance?: LiveGuidance }) {
  const { domain, view, setPage } = useWorkbench()
  const { subtask, attempt, verification, attempts } = step
  const fragments = guidance?.fragments ?? []
  const calls = callGroups(tools)
  const rank = songRanking(tools)
  const readback = attempt && domain.backend.playlistReadbacks?.[attempt.id]
  const titles = new Set(readback?.songs.map(song => song.id))
  const showAttempts = attempts.length > 0
  const failure = attempt?.verificationFailure ?? attempt?.executionFailure
  const statusTone = step.committed || step.status === 'Completed' ? 'ok' : step.reverted || verification?.decision === 'REJECT' || failure ? 'bad' : 'plain'
  return <Panel icon="document" title="Run Details" expandable={false} className="rl-details"
    bodyClassName="rl-details-body live-details"
    actions={<><span className="rl-stepid">{subtask.id}</span>{showAttempts && <div className="rl-seg rl-attseg" role="group" aria-label="Attempt">
      {attempts.map(a => <button key={a.id} type="button" aria-pressed={a.id === attempt?.id} className={a.id === attempt?.id ? 'is-on' : ''}
        onClick={() => view({ type: 'SELECT_ATTEMPT', subtaskId: subtask.id, attemptId: a.id })}>A{a.ordinal}</button>)}</div>}</>}>
    <Card tone="purple" title={<><span className="rl-no">1</span>Fragment Composition</>}
      tag={fragments.length > 0 && <button type="button" className="rl-graph" onClick={() => setPage('traces')}>Graph ↗</button>}>
      {fragments.length > 0 ? <>
        <div className="live-card-line"><strong>{fragments.length} retrieved fragments</strong><span>{guidance?.model}</span></div>
        <FragmentTable fragments={fragments} />
        {guidance?.sourceAttemptNumber && <p className="live-note">Reused from attempt {guidance.sourceAttemptNumber}</p>}
      </> : <p className="live-note">{guidance?.reason ?? (guidance?.phase === 'retrieving' ? 'Retrieving teacher fragments…'
        : guidance?.retrievalEndedAt !== undefined ? 'Retrieval returned no fragments.' : 'No retrieval recorded.')}</p>}
    </Card>
    <Card tone="green" title={<><span className="rl-no">2</span>Student attempt</>}
      tag={attempt ? `A${attempt.ordinal}` : undefined}>
      <div className="live-card-line"><strong>{domain.backend.studentResponseModel ?? 'Student'}</strong><span>{tools.length} tool call{tools.length === 1 ? '' : 's'}</span></div>
      {calls.length > 0 ? <ul className="live-calls">{calls.map(([name, group]) => <li key={name}>
        <code>{name}</code><span className={group.failed ? 'bad' : group.returned === group.total ? 'ok' : 'muted'}>
          {group.failed ? `${group.failed} failed` : group.returned === group.total ? '✓' : 'Running'}{group.total > 1 && ` ×${group.total}`}
        </span></li>)}</ul> : <p className="live-note">No tool calls recorded for this attempt.</p>}
      {rank && <p className="live-result"><strong>{rank.uniqueTracksScanned}</strong> unique tracks scanned · <strong>{rank.tracks.length}</strong> ranked songs returned</p>}
    </Card>
    <Card tone="orange" title={<><span className="rl-no">3</span>Validation</>} tag={verification?.decision}>
      {verification ? <>
        <div className="live-card-line"><strong>{verification.model ?? 'Verifier'}</strong>
          {verification.latencyMs !== undefined && <span>{Math.round(verification.latencyMs)} ms</span>}</div>
        {Object.entries(verification.probabilities ?? {}).map(([key, values]) =>
          <div key={key} className="live-prob" title={verification.requirements?.[key]}>
            <span>{key.replace(/_/g, ' ')} · P(accept)</span><strong>{score(values.ACCEPT ?? values.accept)}</strong>
            {verification.acceptThreshold !== undefined && <span>threshold {verification.acceptThreshold}</span>}
          </div>)}
        {verification.reason && <p className="live-note">{verification.reason.replace(/_/g, ' ')}</p>}
      </> : <p className="live-note">{failure?.reason ?? (step.gate ? 'Verification in progress…' : 'No verifier decision recorded.')}</p>}
      {readback && <><div className="live-card-line live-readback"><strong>Playlist readback</strong><span>{readback.title} · {readback.songs.length} songs</span></div>
        {rank ? <table className="live-table"><thead><tr><th>Ranked song</th><th>Plays</th><th>In playlist</th></tr></thead>
          <tbody>{rank.tracks.map(song => <tr key={song.song_id}><td>{song.title}</td><td>{song.play_count}</td>
            <td className={titles.has(song.song_id) ? 'ok' : 'bad'}>{titles.has(song.song_id) ? '✓' : '✗'}</td></tr>)}</tbody></table>
          : <ul className="live-song-list">{readback.songs.map(song => <li key={song.id}>{song.title}</li>)}</ul>}
      </>}
    </Card>
    <div className={`rl-vsum is-${statusTone}`}><span className="k">{subtask.id} outcome</span><span className="t">
      {attempt ? `A${attempt.ordinal} · ${step.status}` : 'Pending'}{step.committedAt !== undefined && ` at ${(step.committedAt / 1000).toFixed(1)}s`}
    </span></div>
  </Panel>
}
