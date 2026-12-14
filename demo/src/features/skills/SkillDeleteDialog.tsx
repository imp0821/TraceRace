import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { deleteSkill, SkillRequestError, type SavedSkill } from '../../runtime/skills'

export function SkillDeleteDialog({ skill, onDeleted, onClose, onConflict }: {
  skill: SavedSkill
  onDeleted: (skill: SavedSkill) => void
  onClose: () => void
  onConflict: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const deletingRef = useRef(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  useEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    return () => {
      element?.close()
      if (trigger instanceof HTMLElement) trigger.focus()
    }
  }, [])

  const close = () => { if (!deletingRef.current) onClose() }
  const remove = async () => {
    if (deletingRef.current || conflict) return
    deletingRef.current = true; setDeleting(true); setError('')
    try {
      await deleteSkill(skill.id, skill.version)
      onDeleted(skill)
    } catch (reason) {
      if (reason instanceof SkillRequestError && reason.status === 404) {
        onDeleted(skill)
        return
      }
      setError(reason instanceof Error ? reason.message : 'Unable to delete this skill. Please try again.')
      if (reason instanceof SkillRequestError && reason.status === 409) {
        setConflict(true); onConflict()
      }
    } finally { deletingRef.current = false; setDeleting(false) }
  }

  return createPortal(<dialog ref={dialog} className="skill-source-dialog skill-delete-dialog"
    aria-labelledby="skill-delete-title" aria-describedby="skill-delete-description" aria-busy={deleting}
    onCancel={event => { event.preventDefault(); close() }}>
    <header><h2 id="skill-delete-title">Delete skill?</h2></header>
    <div className="skill-source-body">
      <p id="skill-delete-description">Delete <strong>{skill.name}</strong> (v{skill.version}) from the library? This cannot be undone.</p>
      <p>Existing runs and source traces will be kept.</p>
      {error ? <p className="skill-error" role="alert">{error}{conflict ? ' Close this dialog to review it.' : ''}</p> : null}
    </div>
    <footer>
      <button type="button" className="skills-button" disabled={deleting} onClick={close}>Cancel</button>
      <button type="button" className="skills-button skills-button-danger" disabled={deleting || conflict} onClick={() => void remove()}>
        {deleting ? 'Deleting…' : 'Delete skill'}
      </button>
    </footer>
  </dialog>, document.body)
}
