import { useEffect, useState, type RefObject } from 'react'

/* A row wider than its view (the Workflow cards and the race chart of a long task, e.g. Chinook's
   7 steps) keeps its widths and scrolls sideways instead of squeezing: drag it with the pointer (a
   press that barely moves stays a click), turn the wheel, or swipe. `more` says on which side content
   is hidden, drawn as a fade by the caller. Elements marked data-noscroll (the race chart's time axis,
   which seeks) never start a drag. `mounted` re-attaches when the row appears (the Workflow is empty before a run). */
export function useSideScroll(ref: RefObject<HTMLElement>, mounted: unknown = true): { l: boolean; r: boolean } {
  const [more, setMore] = useState({ l: false, r: false })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const wide = () => el.scrollWidth > el.clientWidth + 1
    const update = () => setMore(m => {
      const l = el.scrollLeft > 1, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
      return m.l === l && m.r === r ? m : { l, r }
    })
    let start: { x: number; left: number; id: number } | null = null, moved = false
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !wide() || (e.target as Element).closest('[data-noscroll]')) return
      start = { x: e.clientX, left: el.scrollLeft, id: e.pointerId }
      moved = false
    }
    const move = (e: PointerEvent) => {
      if (!start) return
      const dx = e.clientX - start.x
      if (!moved && Math.abs(dx) < 5) return
      if (!moved) { moved = true; el.setPointerCapture(start.id); el.classList.add('is-panning') }
      el.scrollLeft = start.left - dx
    }
    const up = () => { start = null; el.classList.remove('is-panning') }
    // a drag is not a click on what lies under the pointer
    const click = (e: MouseEvent) => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false } }
    const wheel = (e: WheelEvent) => {
      if (!wide() || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      el.scrollLeft += e.deltaY
      e.preventDefault()
    }
    el.addEventListener('scroll', update, { passive: true })
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
    el.addEventListener('click', click, true)
    el.addEventListener('wheel', wheel, { passive: false })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    const mo = new MutationObserver(update)
    mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['width'] })
    update()
    return () => {
      el.removeEventListener('scroll', update)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      el.removeEventListener('click', click, true)
      el.removeEventListener('wheel', wheel)
      ro.disconnect()
      mo.disconnect()
    }
  }, [ref, mounted])
  return more
}

/** scroll `el` sideways so that [x0, x1] (content coordinates) is in view, with a margin */
export function revealX(el: HTMLElement | null, x0: number, x1: number, margin = 24, smooth = true): void {
  if (!el || el.scrollWidth <= el.clientWidth + 1) return
  const view0 = el.scrollLeft, view1 = view0 + el.clientWidth
  let left = view0
  if (x1 - x0 > el.clientWidth - 2 * margin || x0 < view0 + margin) left = x0 - margin
  else if (x1 > view1 - margin) left = x1 - el.clientWidth + margin
  if (Math.abs(left - view0) > 1) el.scrollTo({ left: Math.max(0, left), behavior: smooth ? 'smooth' : 'auto' })
}
