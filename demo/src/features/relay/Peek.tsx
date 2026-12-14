import { useEffect, useRef, useState } from 'react'

/** a text behind a small (i) button (the full prompt, the full explanation of a status): it opens
    under its container, and closes on a second click, a click elsewhere or Escape. `inline` sits in
    a line of text instead of the container's corner */
export function Peek({ text, label = 'Show the full prompt', inline = false }: { text: string; label?: string; inline?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', off)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc) }
  }, [open])
  return <span ref={ref} className="rl-peek">
    <button type="button" className={`rl-info ${inline ? 'is-inline' : ''}`} aria-label={label} aria-expanded={open} onClick={() => setOpen(o => !o)}>
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 7.3v3.9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /><circle cx="8" cy="5" r="1" fill="currentColor" /></svg>
    </button>
    {open && <span className="rl-pop" role="dialog" aria-label={label}>{text}</span>}
  </span>
}
