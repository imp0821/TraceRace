/* Keep the step description and active cards in sync with the playback clock. */

import type { StepRun } from './scenario'

export type NoteTone = 'plain' | 'work' | 'bad' | 'undo' | 'ok'
/** `short`: the status shown in the step header; `text`: the full sentence behind its (i) */
export interface Note { short: string; text: string; tone: NoteTone }

import { UNDO_DELAY } from './scenario'
export { UNDO_DELAY }

/** the sources the first attempt did not read: `album and playlist libraries`, `Customer table` */
export function missedSources(st: StepRun, spotify: boolean): string {
  // only what V holds: a source V lacks cannot be seen as missed
  const miss = st.groups.filter(g => st.inView[g.lib] && (st.a1Reads[g.lib] ?? 0) < g.n).map(g => g.lib)
  if (!miss.length) return 'some rows'
  const names = miss.length === 1 ? miss[0] : `${miss.slice(0, -1).join(', ')} and ${miss[miss.length - 1]}`
  return spotify ? `${names} ${miss.length > 1 ? 'libraries' : 'library'}` : `${names} table${miss.length > 1 ? 's' : ''}`
}

export function narrate(st: StepRun, t: number, spotify: boolean): Note {
  const ck = st.clock, rp = st.replay, v = st.v, id = st.id, next = `C${st.index + 1}`
  if (t < 0) return { short: `${id} not started`, text: `${id} starts once the step before it is committed`, tone: 'plain' }
  if (st.mode === 'off') return t < ck.a1[1]
    ? { short: 'Student alone · no check', text: `The student works on ${id} alone: no teacher traces, and nothing checks the result`, tone: 'work' }
    : { short: 'Committed · not checked', text: `${id} is committed without any check`, tone: 'plain' }
  if (st.mode === 'prompt' || !rp || !v) {
    if (t < ck.a1[0]) return { short: 'Waiting for V', text: `The student waits: first the teachers' reads are replayed to collect V`, tone: 'work' }
    return t < ck.a1[1] ? { short: 'Student on V · no check', text: `The student works on ${id} using V (${v?.rows ?? 0} rows) · nothing checks the result`, tone: 'work' }
      : { short: 'Committed · not checked', text: `${id} is committed without a check, after waiting ${st.waited}s for V`, tone: 'plain' }
  }
  const ready = ck.guard?.[1] ?? ck.replay?.[1] ?? 0, f = rp.filter
  if (t < ck.a1[1]) {
    if (rp.guard && ck.guard && t >= ck.guard[0] && t < ck.guard[1]) return { short: `${rp.guard.rows} rows dropped from V`, text: `A replayed teacher decision changed ${rp.guard.rows} rows of V · they are dropped`, tone: 'undo' }
    return t < ready || rp.early ? { short: 'Student and replay in parallel', text: `The student starts ${id} at once · in parallel, the teachers' reads are replayed to collect V`, tone: 'work' }
      : { short: `V ready · ${v.rows} rows`, text: `V is ready: ${v.rows} rows the teachers' reads return · the student is still working`, tone: 'work' }
  }
  if (t < (ck.filter ?? ck.a1[1])) return { short: 'Lightweight filtering…', text: `The student is done · a small decision model checks the attempt (${f.hit} of ${f.of} expected calls made)`, tone: 'work' }
  if (rp.early) return { short: '✓ Committed early', text: `✓ Lightweight filtering passed (${f.hit} of ${f.of} expected calls) → ${id} commits at once and the replay stops`, tone: 'ok' }
  const check = ck.check ?? ck.end
  if (t < check) return { short: 'Filtering unsure → escalate', text: `The student is done · lightweight filtering is unsure (${f.hit} of ${f.of} expected calls) → reference view validation on V`, tone: 'work' }
  if (!rp.rollback || !rp.a2 || !ck.a2) return t < ck.end
    ? { short: 'Checking on V', text: `The student's rows cover V (${rp.coverage.text}) · committing`, tone: 'work' }
    : { short: '✓ Committed', text: `✓ ${id} is committed as ${next}`, tone: 'ok' }
  const a1 = Object.values(st.a1Reads).reduce((a, b) => a + b, 0)
  if (t < check + UNDO_DELAY) return { short: `✗ Caught · read ${a1} of ${v.rows} rows`, text: `✗ Caught: the student read ${a1} of the ${v.rows} rows in V and missed the ${missedSources(st, spotify)}`, tone: 'bad' }
  if (t < ck.a2[0]) return { short: `↺ Rolled back to ${st.ckptId}`, text: `↺ Undo: the attempt's buffered writes are discarded · back to checkpoint ${st.ckptId}`, tone: 'undo' }
  if (t < ck.a2[1]) return { short: 'Redo on V · no new reads', text: `Redo ${id} on the ${rp.a2.rows} rows already fetched (the student's and V) · no new reads`, tone: 'work' }
  const attr = rp.invariance?.test.match(/permute\((\w+)\)/)?.[1]
  if (t < (ck.recheck ?? ck.end)) return { short: 'Checking the redo', text: `Checking the redo: all ${rp.view.rows} rows read${attr ? `, and perturbing ${attr} leaves the result unchanged` : ''}`, tone: 'work' }
  return { short: '✓ Committed after one redo', text: `✓ ${id} is committed as ${next} after one redo, with no new reads`, tone: 'ok' }
}

/** Run Details cards at work at local time t: 1 while V is built, 2 while an attempt runs,
    3 while validation decides and briefly when the step commits */
export function liveCards(st: StepRun, t: number): Set<number> {
  const ck = st.clock, rp = st.replay, on = new Set<number>()
  const ready = ck.guard?.[1] ?? ck.replay?.[1]
  if (st.mode !== 'off' && ck.retrieve !== undefined && t >= ck.retrieve && t < (ck.cancel ?? ready ?? 0)) on.add(1)
  if ((t >= ck.a1[0] && t < ck.a1[1]) || (ck.a2 && t >= ck.a2[0] && t < ck.a2[1])) on.add(2)
  if (st.mode === 'replay' && rp && t >= (ck.filter ?? ck.a1[1]) && t < (rp.early ? ck.end : ck.a2?.[0] ?? ck.end)) on.add(3)
  if (ck.a2 && t >= ck.a2[1] && t < ck.end) on.add(3)
  if (t >= ck.end && t < ck.end + 1.5) on.add(3)
  return on
}
