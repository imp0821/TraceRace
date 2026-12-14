import type { Run } from '../../domain/types'
import './skills.css'

export function RunSkill({ skill }: { skill: Run['skill'] }) {
  if (!skill) return null
  return <details className="run-skill">
    <summary>Run skill: {skill.name} · v{skill.version}</summary>
    <p className="footnote">Content saved with this run.</p>
    <pre className="skill-markdown">{skill.markdown}</pre>
  </details>
}
