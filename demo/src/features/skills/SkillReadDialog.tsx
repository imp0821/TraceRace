import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/common/Icon'

export function SkillReadDialog({ title, subtitle, onClose, children }: {
  title: string; subtitle?: string; onClose: () => void; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    return () => {
      element?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])

  return createPortal(<dialog ref={dialog} className="skill-source-dialog skill-read-dialog"
    aria-labelledby={titleId} onCancel={event => { event.preventDefault(); onClose() }}>
    <header><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
    </header>
    <div className="skill-source-body">{children}</div>
  </dialog>, document.body)
}
