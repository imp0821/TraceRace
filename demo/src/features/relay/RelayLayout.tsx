import type { ReactNode } from 'react'
import './relay.css'

export function RelayLayout({ hidden, playing = false, console, center, details }: {
  hidden: boolean; playing?: boolean; console: ReactNode; center: ReactNode; details: ReactNode
}) {
  return <main className={`workbench workbench-execution workbench-relay ${playing ? 'rl-anim' : ''}`} id="execution-page" role="tabpanel" aria-labelledby="execution-tab" hidden={hidden}>
    <div className="col col-b">{console}</div>
    <div className="col col-c" id="col-c">{center}</div>
    <div className="col execution-details">{details}</div>
  </main>
}

export function Card({ tone, title, tag, extra, children, className = '' }: { tone: string; title: ReactNode; tag?: ReactNode; extra?: ReactNode; children?: ReactNode; className?: string }) {
  return <section className={`rl-card c-${tone} ${className}`}>
    <header className="rl-card-head">{title}{tag && <span className="rl-tag">{tag}</span>}{extra}</header>
    <div className="rl-cbody">{children}</div>
  </section>
}
