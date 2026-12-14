import { useCallback, useEffect, useRef, useState } from 'react'
import { useWorkbench } from '../../app/WorkbenchContext'
import { Icon } from '../../components/common/Icon'
import { pendingSkillJob, skillRequest, type SavedSkill, type SkillJob, type SkillLibraryData } from '../../runtime/skills'
import { SkillDistillation } from './SkillDistillation'
import { SkillEditor } from './SkillEditor'
import { SkillDeleteDialog } from './SkillDeleteDialog'
import { SkillOverview } from './SkillOverview'
import { skillIcon, skillTitle } from './skillPresentation'
import { forgetSkillTexts, rememberSkillText } from './skillVersions'
import './skills.css'

function matches(skill: SavedSkill, query: string) {
  const text = `${skill.name} ${skillTitle(skill.name)} ${skill.description}`.toLowerCase()
  return text.includes(query.trim().toLowerCase())
}

export function SkillLibrary() {
  const { page, domain, selectedSkillId, setSelectedSkillId, live, view, engine } = useWorkbench()
  const [skills, setSkills] = useState<SavedSkill[]>([])
  const [supportsEvolution, setSupportsEvolution] = useState(false)
  const [search, setSearch] = useState('')
  const searchRef = useRef('')
  const updateSearch = useCallback((value: string) => {
    searchRef.current = value
    setSearch(value)
  }, [])
  const [picker, setPicker] = useState(false)
  const [job, setJob] = useState<SkillJob | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const refreshLibrary = useCallback(() => setRetry(value => value + 1), [])
  const [pollError, setPollError] = useState('')
  const [editing, setEditing] = useState<SavedSkill>()
  const [deleting, setDeleting] = useState<SavedSkill>()
  const deletedIds = useRef(new Set<string>())
  const [message, setMessage] = useState('')
  const activeRun = domain.activeRunId ? domain.runs[domain.activeRunId] : undefined
  const filtered = skills.filter(skill => matches(skill, search))
  const selected = skills.find(skill => skill.id === selectedSkillId)

  useEffect(() => {
    // A link from Execution may select a skill outside the current search.
    if (page === 'library' && selected && !matches(selected, search)) updateSearch('')
  }, [page, selected, search, updateSearch])

  useEffect(() => {
    if (page !== 'library') return
    const controller = new AbortController()
    setLoading(true); setError('')
    skillRequest<SkillLibraryData>('/skills', { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      const available = data.skills.filter(skill => !deletedIds.current.has(skill.id))
      available.forEach(rememberSkillText)
      setSkills(available)
      setSupportsEvolution(data.supportsEvolution === true)
      const visible = available.filter(skill => matches(skill, searchRef.current))
      setSelectedSkillId(current => available.some(skill => skill.id === current) ? current : visible[0]?.id)
      setJob(current => pendingSkillJob(current) ? current : data.jobs.find(pendingSkillJob) ?? data.jobs[0] ?? null)
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [page, retry, activeRun?.id, activeRun?.status, setSelectedSkillId])

  useEffect(() => {
    if (!job || !pendingSkillJob(job)) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const updated = await skillRequest<SkillJob>(`/skill-distillations/${job.id}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        setJob(updated); setPollError('')
        if (updated.status === 'completed') {
          if (updated.skillId && !deletedIds.current.has(updated.skillId)) setSelectedSkillId(updated.skillId)
          updateSearch(''); setMessage(''); setRetry(value => value + 1)
          return
        }
        if (updated.status === 'failed') return
      } catch {
        if (controller.signal.aborted) return
        setPollError('Connection interrupted. Reconnecting to skill distillation…')
      }
      timer = setTimeout(() => void poll(), 1200)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [job?.id, job?.status, setSelectedSkillId, updateSearch])

  const changeSearch = (value: string) => {
    updateSearch(value); setMessage('')
    const results = skills.filter(skill => matches(skill, value))
    setSelectedSkillId(current => results.some(skill => skill.id === current) ? current : results[0]?.id)
  }
  const removeFromLibrary = (deleted: SavedSkill) => {
    deletedIds.current.add(deleted.id)
    forgetSkillTexts(deleted.id)
    setSkills(current => current.filter(skill => skill.id !== deleted.id))
    setJob(current => current?.skillId === deleted.id ? { ...current, skillId: null } : current)
    const remaining = skills.filter(skill => !deletedIds.current.has(skill.id))
    const next = remaining.find(skill => matches(skill, search)) ?? remaining[0]
    if (next && !matches(next, search)) updateSearch('')
    setSelectedSkillId(current => current === deleted.id ? next?.id : current)
    if (engine.state.view.skillDraft?.id === deleted.id) view({ type: 'SET_EXECUTION_SKILL' })
    setMessage(`Deleted “${deleted.name}”.`); setDeleting(undefined); setRetry(value => value + 1)
  }

  return <div className="skills-workspace">
    <aside className="skills-sidebar" aria-label="Skill library">
      <h1>Skills</h1>
      <label className="skills-search"><Icon name="search" size={17} /><input type="search" aria-label="Search skills" placeholder="Search skills..."
        value={search} onChange={event => changeSearch(event.target.value)} /></label>
      <div className="skills-library-results" aria-label="Saved skills">
        {filtered.map(skill => <button type="button" className="saved-skill-row" key={skill.id} title={skill.name}
          aria-pressed={selectedSkillId === skill.id} onClick={() => { setSelectedSkillId(skill.id); setMessage('') }}>
          <Icon name={skillIcon(skill.name)} size={19} /><span>{skillTitle(skill.name)}</span>
        </button>)}
        {!filtered.length && !error && <p className="skill-muted" role="status">{loading ? 'Loading skills…' : search.trim() ? 'No matching skills.' : 'No skills yet.'}</p>}
        {search.trim() && !filtered.length && <button type="button" className="skills-text-button" onClick={() => changeSearch('')}>Clear search</button>}
      </div>
      <button type="button" className="skills-button skill-distill-button" disabled={!live} onClick={() => setPicker(true)}>
        <Icon name="plus" size={16} /> Distill from traces</button>
    </aside>
    <div className="skill-overview" key={`overview/${selected?.id ?? 'empty'}`}>
      {error && <p className="skill-notice skill-error" role="alert">{error} <button type="button" className="skills-text-button"
        onClick={() => setRetry(value => value + 1)}>Retry</button></p>}
      {job && job.status !== 'completed' && <div className={`skill-notice ${job.status === 'failed' ? 'skill-error' : ''}`} role={job.status === 'failed' ? 'alert' : 'status'}>
        {pendingSkillJob(job) ? `${job.status === 'queued' ? 'Queued' : 'Distilling'} · ${job.model} · ${job.sourceIds.length} traces` : job.error}
        {pollError && <span>{pollError}</span>}
      </div>}
      {message && <p className="skill-save-status" role="status">{message}</p>}
      {selected ? <SkillOverview key={`${selected.id}/${selected.version}`} skill={selected} supportsEvolution={supportsEvolution} onNewVersion={refreshLibrary}
        onEdit={() => { setEditing(selected); setMessage('') }} onDelete={() => { setDeleting(selected); setMessage('') }} />
        : !error && !loading && <div className="skills-empty"><Icon name="skill" size={32} />
          <h2>{skills.length ? 'No skill selected' : 'No skills yet'}</h2>
          <p>{search.trim() && !filtered.length ? 'Try a different search.' : skills.length ? 'Choose a skill from the library.' : 'Distill a skill from the traces of a completed run.'}</p></div>}
    </div>
    {picker && <SkillDistillation activeRunId={domain.activeRunId} job={job} onJob={setJob} onClose={() => setPicker(false)} />}
    {deleting && <SkillDeleteDialog key={deleting.id} skill={deleting} onClose={() => setDeleting(undefined)}
      onConflict={() => setRetry(value => value + 1)} onDeleted={removeFromLibrary} />}
    {editing && <SkillEditor key={editing.id} skill={editing} onClose={() => setEditing(undefined)} onSaved={updated => {
      setSkills(current => current.map(skill => skill.id === updated.id ? updated : skill))
      setSelectedSkillId(updated.id); updateSearch(''); setMessage(`Saved · v${updated.version}`)
      setEditing(undefined); setRetry(value => value + 1)
    }} />}
  </div>
}
