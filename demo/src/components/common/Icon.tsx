/* Icon style follows docs/TraceRace_UI_Reconstructed.svg with approved refinements —
   the confirmed design line. Do not restyle without user approval. */

import type { CSSProperties } from 'react'

export type IconName =
  | 'database' | 'document' | 'filecode' | 'layers' | 'skill' | 'chat' | 'bolt'
  | 'workflow' | 'shield' | 'shieldplain' | 'wrench' | 'search' | 'filter' | 'plus'
  | 'chevron' | 'down' | 'close' | 'spark' | 'brain' | 'calendar' | 'gear' | 'globe'
  | 'paperclip' | 'send' | 'play' | 'flag' | 'spinner' | 'robot' | 'warning'
  | 'history' | 'hex' | 'logo' | 'expand' | 'collapse'

const PATHS: Record<IconName, { d: string; fill?: 'currentColor' }[]> = {
  database: [{ d: 'M4 5v12c0 4 16 4 16 0V5M4 11c0 4 16 4 16 0' }],
  document: [{ d: 'M6 3h8l4 4v14H6zM14 3v5h4M9 11h6M9 14h5M9 17h3' }],
  filecode: [{ d: 'M6 3h8l4 4v14H6zM14 3v5h4M10 11l-2 2 2 2M14 11l2 2-2 2' }],
  layers: [{ d: 'm3 7 9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5' }],
  skill: [{ d: 'm3 6 9-4 9 4-9 4zM5 8v7l7 4 7-4V8M12 10v5' }],
  chat: [{ d: 'M6 3h13q3 0 3 3v9q0 3-3 3H8l-5 5V6q0-3 3-3z' }],
  bolt: [{ d: 'm13 1-10 13h8l-1 9 11-14h-8z' }],
  workflow: [{ d: 'M12 7v6M4 17v-3l8-3 8 3v3' }],
  shield: [{ d: 'm12 2 9 4-1 9-8 7-8-7-1-9zM8 11l3 3 5-6' }],
  shieldplain: [{ d: 'm12 2 9 4-1 9-8 7-8-7-1-9z' }],
  wrench: [{ d: 'M14 3a6 6 0 0 0-6 8L2 18a2.5 2.5 0 0 0 4 4l7-8a6 6 0 0 0 8-7l-5 5-4-4 5-5z' }],
  search: [{ d: 'm15 15 5 5' }],
  filter: [{ d: 'M3 5h18M6 10h12M10 15h4M10 19h4' }],
  plus: [{ d: 'M12 4v16M4 12h16' }],
  chevron: [{ d: 'm9 5 7 7-7 7' }],
  down: [{ d: 'm5 9 7 7 7-7' }],
  close: [{ d: 'm6 6 12 12M18 6 6 18' }],
  spark: [{ d: 'm12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5zM20 2v4M18 4h4' }],
  brain: [{ d: 'M9 4C5 2 5 7 5 7c-5 1-3 6-2 6-3 4 1 7 4 6 0 4 5 3 5 0V5c0-3-3-3-3-1M15 4c4-2 4 3 4 3 5 1 3 6 2 6 3 4-1 7-4 6 0 4-5 3-5 0M5 8l3 3-2 3M19 8l-3 3 2 3M8 17l2-3M16 17l-2-3' }],
  calendar: [{ d: 'M7 2v6M17 2v6M3 10h18' }],
  gear: [{ d: 'M9.76 5.10 10.44 2.12 13.56 2.12 14.24 5.10 A7.25 7.25 0 0 1 15.29 5.54 L17.88 3.91 20.09 6.12 18.46 8.71 A7.25 7.25 0 0 1 18.90 9.76 L21.88 10.44 21.88 13.56 18.90 14.24 A7.25 7.25 0 0 1 18.46 15.29 L20.09 17.88 17.88 20.09 15.29 18.46 A7.25 7.25 0 0 1 14.24 18.90 L13.56 21.88 10.44 21.88 9.76 18.90 A7.25 7.25 0 0 1 8.71 18.46 L6.12 20.09 3.91 17.88 5.54 15.29 A7.25 7.25 0 0 1 5.10 14.24 L2.12 13.56 2.12 10.44 5.10 9.76 A7.25 7.25 0 0 1 5.54 8.71 L3.91 6.12 6.12 3.91 8.71 5.54 A7.25 7.25 0 0 1 9.76 5.10Z' }],
  globe: [{ d: 'M3 12h18M5 7h14M5 17h14' }],
  paperclip: [{ d: 'm9 14 7-8c4-4 7 0 4 3l-9 11c-5 5-11-1-7-5l9-10c2-2 5 0 3 2l-8 9' }],
  send: [{ d: 'm3 3 19 9-19 9 4-9zM7 12h15', fill: 'currentColor' }],
  play: [{ d: 'm7 3 13 9-13 9z', fill: 'currentColor' }],
  flag: [{ d: 'M5 22V3h14l-3 5 3 5H5M5 3l0 10' }],
  spinner: [{ d: 'M8 3a9 9 0 0 0-5 7M3 15a9 9 0 0 0 5 6M15 21a9 9 0 0 0 6-6M21 9a9 9 0 0 0-6-6' }],
  robot: [{ d: 'M12 2v4M1 11v5M23 11v5M9 16h6' }],
  warning: [{ d: 'm12 2 10 19H2zM12 8v6' }],
  history: [{ d: 'M3 11a9 9 0 1 1 3 8M3 5v6h6M12 6v7l4 2' }],
  expand: [{ d: 'M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5' }],
  collapse: [{ d: 'M3 8h5V3M16 3v5h5M21 16h-5v5M8 21v-5H3' }],
  hex: [{ d: 'm12 1 10 6v11l-10 5-10-5V7zM12 6l6 3v7l-6 3-6-3V9zM9 12h6' }],
  logo: [{ d: 'M5 4h2.5c4.5 0 4.5 8 9 8H22M5 20h2.5c4.5 0 4.5-8 9-8M17 7l5 5-5 5' }],
}

/* Elements that are not plain paths (circles/ellipses/rects). */
const EXTRA: Partial<Record<IconName, JSX.Element>> = {
  database: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
    </>
  ),
  workflow: (
    <>
      <circle cx="12" cy="4" r="3" />
      <circle cx="4" cy="20" r="3" />
      <circle cx="20" cy="20" r="3" />
    </>
  ),
  search: <circle cx="10" cy="10" r="6" />,
  gear: <circle cx="12" cy="12" r="3" />,
  logo: (
    <>
      <circle cx="3" cy="4" r="1.8" fill="currentColor" stroke="none" />
      <circle cx="3" cy="20" r="1.8" fill="currentColor" stroke="none" />
    </>
  ),
  robot: (
    <>
      <rect x="4" y="6" width="16" height="14" rx="3" />
      <circle cx="8" cy="11" r="1" />
      <circle cx="16" cy="11" r="1" />
    </>
  ),
  warning: <circle cx="12" cy="17" r=".7" fill="currentColor" />,
}

export function Icon({ name, size = 16, style, className }: { name: IconName; size?: number; style?: CSSProperties; className?: string }) {
  const entries = PATHS[name] ?? []
  return (
    <svg
      width={size}
      height={size}
      viewBox="-1 -1 26 26"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={style}
      className={className}
    >
      {entries.map((e, i) => (e.d ? <path key={i} d={e.d} fill={e.fill ?? 'none'} stroke={e.fill ? 'none' : undefined} /> : null))}
      {EXTRA[name]}
    </svg>
  )
}
