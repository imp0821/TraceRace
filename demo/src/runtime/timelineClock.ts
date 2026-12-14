export const EVENT_POLL_MS = 250
export const TIMELINE_BUFFER_MS = 400

/** Smooth playback within the time covered by received event batches. */
export class TimelineClock {
  private from = 0
  private through = 0
  private updatedAt?: number
  private duration = TIMELINE_BUFFER_MS

  reset(time: number) {
    this.from = this.through = time
    this.updatedAt = undefined
  }

  confirm(time: number, at = performance.now()) {
    this.from = this.read(at)
    // Leave room for ordinary response jitter before the confirmed interval ends.
    this.duration = this.updatedAt === undefined ? TIMELINE_BUFFER_MS
      : Math.max(TIMELINE_BUFFER_MS, at - this.updatedAt + 100)
    this.through = Math.max(this.through, time)
    this.updatedAt = at
  }

  read(at = performance.now()) {
    const progress = this.updatedAt === undefined ? 0 : Math.max(0, Math.min(1, (at - this.updatedAt) / this.duration))
    return this.from + (this.through - this.from) * progress
  }
}
