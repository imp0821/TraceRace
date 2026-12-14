import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { saveSkill, skillRequest, SkillRequestError, type EditableSkillContent, type SavedSkill } from '../../runtime/skills'
import { rememberSkillText } from './skillVersions'

const SECTIONS = [
  { key: 'when_to_use', label: 'When to use', min: 1, max: 8 },
  { key: 'preconditions', label: 'Prerequisites', min: 0, max: 10 },
  { key: 'procedure', label: 'Procedure', min: 1, max: 12 },
  { key: 'pitfalls', label: 'Pitfalls', min: 0, max: 10 },
  { key: 'checks', label: 'Completion checks', min: 1, max: 10 },
] as const

function editableContent(skill: SavedSkill): EditableSkillContent {
  const { name, description, when_to_use, preconditions, procedure, pitfalls, checks } = skill.content
  return { name, description, when_to_use: [...when_to_use], preconditions: [...preconditions],
    procedure: [...procedure], pitfalls: [...pitfalls], checks: [...checks] }
}

export function SkillEditor({ skill, onSaved, onClose }: {
  skill: SavedSkill
  onSaved: (skill: SavedSkill) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const savingRef = useRef(false)
  const [base, setBase] = useState(skill)
  const [draft, setDraft] = useState(() => editableContent(skill))
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [retry, setRetry] = useState(0)
  const dirty = JSON.stringify(draft) !== JSON.stringify(editableContent(base))

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setLoadError(''); setSaveError(''); setConflict(false)
    skillRequest<SavedSkill>(`/skills/${encodeURIComponent(skill.id)}`, { signal: controller.signal })
      .then(latest => {
        if (controller.signal.aborted) return
        setBase(latest); setDraft(editableContent(latest))
      })
      .catch(reason => {
        if (!controller.signal.aborted) setLoadError(reason instanceof Error ? reason.message : 'Unable to load this skill.')
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [skill.id, retry])

  useEffect(() => { if (!loading && !loadError) nameInput.current?.focus() }, [loading, loadError])

  useEffect(() => {
    if (!dirty && !saving) return
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty, saving])

  const close = () => {
    if (savingRef.current) return
    if (dirty && !window.confirm('Discard unsaved changes?')) return
    onClose()
  }

  const reload = () => {
    if (dirty && !window.confirm('Discard unsaved changes and load the latest version?')) return
    setRetry(value => value + 1)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (savingRef.current || loading || loadError || !dirty) return
    if (!draft.description.trim() || SECTIONS.some(section => draft[section.key].some(item => !item.trim()))) {
      setSaveError('Enter text for each field, or remove empty optional items.')
      return
    }
    savingRef.current = true; setSaving(true); setSaveError(''); setConflict(false)
    try {
      const updated = await saveSkill(base.id, base.version, draft)
      rememberSkillText(base)
      rememberSkillText(updated)
      onSaved(updated)
    }
    catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : 'Unable to save this skill. Please try again.')
      setConflict(reason instanceof SkillRequestError && reason.status === 409)
    } finally { savingRef.current = false; setSaving(false) }
  }

  return createPortal(<dialog ref={dialog} className="skill-source-dialog skill-editor-dialog" aria-labelledby="skill-edit-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <header><div><h2 id="skill-edit-title">Edit skill</h2><p>Version {base.version}</p></div>
      <button type="button" className="icon-btn" aria-label="Close skill editor" disabled={saving} onClick={close}>×</button></header>
    <form id="skill-edit-form" className="skill-source-body skill-editor-form" onSubmit={submit} aria-busy={loading || saving}>
      {loading ? <p role="status">Loading skill…</p> : null}
      {loadError ? <p className="skill-notice skill-error" role="alert">{loadError}
        <button type="button" className="skills-text-button" onClick={reload}>Retry</button></p> : null}
      <fieldset disabled={loading || saving || !!loadError} className="skill-editor-fields">
        <div className="skill-editor-field"><label htmlFor="skill-edit-name">Name</label><input id="skill-edit-name" ref={nameInput} value={draft.name} required maxLength={64}
          pattern="[a-z0-9]+(-[a-z0-9]+)*" title="Use lowercase letters, numbers, and single hyphens."
          onChange={event => setDraft(value => ({ ...value, name: event.target.value }))} /></div>
        <div className="skill-editor-field"><label htmlFor="skill-edit-description">Description</label><textarea id="skill-edit-description" value={draft.description} required maxLength={1024} rows={3}
          onChange={event => setDraft(value => ({ ...value, description: event.target.value }))} /></div>
        {SECTIONS.map(section => <fieldset className="skill-editor-section" key={section.key}>
          <legend>{section.label}</legend>
          {draft[section.key].map((item, index) => <div className="skill-editor-item" key={index}>
            <span aria-hidden="true">{index + 1}.</span>
            <textarea aria-label={`${section.label} ${index + 1}`} value={item} rows={2} required maxLength={1600}
              onChange={event => setDraft(value => ({ ...value,
                [section.key]: value[section.key].map((text, position) => position === index ? event.target.value : text) }))} />
            <button type="button" className="icon-btn" aria-label={`Remove ${section.label.toLowerCase()} ${index + 1}`}
              disabled={draft[section.key].length <= section.min}
              onClick={() => setDraft(value => ({ ...value, [section.key]: value[section.key].filter((_, position) => position !== index) }))}>×</button>
          </div>)}
          <button type="button" className="skills-text-button" disabled={draft[section.key].length >= section.max}
            onClick={() => setDraft(value => ({ ...value, [section.key]: [...value[section.key], ''] }))}>+ Add {section.key === 'procedure' ? 'step' : 'item'}</button>
        </fieldset>)}
      </fieldset>
    </form>
    <footer>
      <div className="skill-editor-feedback" aria-live="polite">
        {saveError ? <p className="skill-error" role="alert">{saveError}</p> : null}
        {conflict ? <button type="button" className="skills-text-button" disabled={saving} onClick={reload}>Load latest version</button> : null}
        {saving ? <span role="status">Saving…</span> : null}
      </div>
      <div className="skill-editor-actions"><button type="button" className="skills-button" disabled={saving} onClick={close}>Cancel</button>
        <button type="submit" form="skill-edit-form" className="skills-button skills-button-primary"
          disabled={!dirty || loading || saving || !!loadError || conflict}>{saving ? 'Saving…' : 'Save changes'}</button></div>
    </footer>
  </dialog>, document.body)
}
