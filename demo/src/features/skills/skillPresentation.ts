import type { IconName } from '../../components/common/Icon'

const names: Record<string, string> = { postgres: 'Postgres', postgresql: 'PostgreSQL', sql: 'SQL', api: 'API', csv: 'CSV', json: 'JSON', pdf: 'PDF' }

export function skillTitle(name: string) {
  const text = name.replace(/[-_]+/g, ' ').replace(/\b\w+\b/g, word => names[word.toLowerCase()] ?? word)
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function skillIcon(name: string): IconName {
  return /\b(?:postgres(?:ql)?|sqlite|mysql|sql|database)\b/i.test(name.replace(/[-_]/g, ' ')) ? 'database' : 'document'
}

export function excerpt(value: string, limit: number) {
  const text = value.trim().replace(/\s+/g, ' ')
  if (text.length <= limit) return text
  const prefix = text.slice(0, limit)
  const sentence = prefix.match(/^.*?[.!?](?=\s)/)?.[0]
  if (sentence && sentence.length > 30) return sentence
  const words = /\s/.test(text[limit]) ? prefix.trimEnd() : prefix.replace(/\s+\S*$/, '').trimEnd()
  return (words || prefix).replace(/\s+(?:and|or|the|a|an|in|on|to|of|for|with)$/i, '') + '…'
}

// Use the author's own clauses for the preview. The reader always has the verbatim file.
export function stepSummary(step: string) {
  const text = step.replace(/\s*\(e\.g\.,?\s+[^()]*\)/gi, '').trim() || step
  const heading = /^\*\*(.+?)\*\*[\s:–—-]*(.+)$/.exec(text)
  if (heading) return { title: heading[1].replace(/:$/, ''), detail: heading[2] }
  const split = /(?:[:;]\s+|(?<=\.)\s+(?=[A-Z])|(?<=,)\s+(?=(?:re-|verify|retry|check|use|create)\b)|\s+(?=(?:to|by|using)\s+\w))/i.exec(text)
  if (split && split.index > 12 && split.index <= 88) {
    const detail = text.slice(split.index + split[0].length)
    return { title: text.slice(0, split.index).replace(/[.,:;]$/, ''), detail: detail.charAt(0).toUpperCase() + detail.slice(1) }
  }
  return { title: text.replace(/\.$/, ''), detail: '' }
}
