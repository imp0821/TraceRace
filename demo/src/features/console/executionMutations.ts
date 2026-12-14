import type { Attempt, BackendFile, DomainState, Subtask } from '../../domain/types'
import { attemptsForSubtask, subtasksOf } from '../../domain/selectors'

export interface InitialFileItem {
  path: string
  bytes?: number
  sizeLabel?: string
  preview?: string | null
}

export interface SavedStateEntry {
  subtaskId: string
  op: ExecutionMutation['op']
  target: string
  summary: string
}

export interface InitialStateInfo {
  checkpointLabel: string
  files: InitialFileItem[]
  savedStates: SavedStateEntry[]
  envSummary?: string
  envTable?: string
  modeLabel?: string
  modeTone?: 'speculative' | 'replay'
  depsLabel: string
}

export interface DiffLine {
  kind: 'context' | 'add' | 'del'
  text: string
}

export interface ExecutionMutation {
  id: string
  kind: 'file' | 'dir' | 'sql' | 'action'
  op: 'added' | 'modified' | 'deleted' | 'moved' | 'called'
  target: string
  detail?: string
  resultPreview?: string
  diffHunk?: string
  diffLines?: DiffLine[]
  pending?: boolean
  failed?: boolean
  reconciled?: boolean
}

export interface ExecutionReadback {
  id: string
  label: string
  preview: string
  failed?: boolean
}

export interface ExecutionSummary {
  mutations: ExecutionMutation[]
  readbacks: ExecutionReadback[]
  inspectedLabel?: string
  totalToolCalls: number
  failedCalls: number
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function shortPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned) return raw
  // Strip absolute temp/workspace prefixes down to relative path when possible.
  const workspaceMatch = cleaned.match(/(?:^|\/)(?:workspace|test|files)\/(.+)$/)
  if (cleaned.startsWith('/') && workspaceMatch) return workspaceMatch[1]
  if (cleaned.startsWith('/')) {
    const parts = cleaned.split('/').filter(Boolean)
    return parts.slice(-2).join('/') || cleaned
  }
  return cleaned
}

function fileKey(path: string): string {
  return shortPath(path).replace(/^\/+/, '')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function truncateLines(text: string, maxLines = 5, maxCharsPerLine = 96): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const sliced = lines.slice(0, maxLines).map((line) =>
    line.length > maxCharsPerLine ? `${line.slice(0, maxCharsPerLine - 1)}…` : line,
  )
  if (lines.length > maxLines) sliced.push(`… (+${lines.length - maxLines} lines)`)
  return sliced.join('\n')
}

export function extractToolResultText(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined
  if (typeof result === 'string') {
    const trimmed = result.trim()
    return trimmed ? truncateLines(trimmed, 3, 88) : undefined
  }
  const rec = asRecord(result)
  if (!rec) return undefined
  if (Array.isArray(rec.content)) {
    const texts: string[] = []
    for (const part of rec.content) {
      const item = asRecord(part)
      if (typeof item?.text === 'string' && item.text.trim()) {
        texts.push(item.text.trim())
      }
    }
    const joined = texts.join('\n').trim()
    if (joined) return truncateLines(joined, 3, 88)
  }
  if (rec.structuredContent !== undefined && rec.structuredContent !== null) {
    const serialized = typeof rec.structuredContent === 'string'
      ? rec.structuredContent
      : JSON.stringify(rec.structuredContent)
    if (serialized && serialized !== '{}' && serialized !== '[]') {
      return truncateLines(serialized, 3, 88)
    }
  }
  return undefined
}

export function computeCompactDiff(before: string, after: string, maxLines = 6): DiffLine[] {
  const oldLines = before.replace(/\r\n/g, '\n').split('\n')
  const newLines = after.replace(/\r\n/g, '\n').split('\n')
  // Strip common prefix and suffix to focus on changed lines.
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++
  }
  let oldEnd = oldLines.length - 1
  let newEnd = newLines.length - 1
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--
    newEnd--
  }
  const out: DiffLine[] = []
  for (let i = start; i <= oldEnd; i++) {
    out.push({ kind: 'del', text: oldLines[i] })
  }
  for (let i = start; i <= newEnd; i++) {
    out.push({ kind: 'add', text: newLines[i] })
  }
  if (out.length <= maxLines) return out
  const dels = out.filter((l) => l.kind === 'del')
  const adds = out.filter((l) => l.kind === 'add')
  const half = Math.max(1, Math.floor(maxLines / 2))
  const balanced: DiffLine[] = [...dels.slice(0, half), ...adds.slice(0, maxLines - Math.min(dels.length, half))]
  return balanced.slice(0, maxLines)
}

function previousFilesForSubtask(domain: DomainState, step: Subtask): BackendFile[] {
  const subtasks = subtasksOf(domain)
  const index = subtasks.findIndex((s) => s.id === step.id)
  if (index > 0) {
    for (let i = index - 1; i >= 0; i--) {
      const files = domain.backend?.subtaskFiles?.[subtasks[i].id]
      if (files) return files
    }
  }
  return []
}

function summarizeCommittedMutation(subtaskId: string, m: ExecutionMutation): SavedStateEntry {
  const cleanTarget = m.kind === 'sql'
    ? m.target.replace(/^(?:UPDATE|INSERT|DELETE|CREATE|ALTER|DROP|TRUNCATE)\s+/i, '')
    : m.target
  const adds = (m.diffLines ?? []).filter((l) => l.kind === 'add').map((l) => l.text.trim()).filter(Boolean)
  const dels = (m.diffLines ?? []).filter((l) => l.kind === 'del').map((l) => l.text.trim()).filter(Boolean)

  if (m.kind === 'sql') {
    const whereMatch = m.diffHunk?.match(/^@@\s*WHERE\s+(.+?)\s*@@$/i)
    const whereHint = whereMatch?.[1]?.trim()
    if (adds.length > 0) {
      const primary = adds[0]
      // If del and add modify the same column (e.g. Title = 'IT Staff' -> Title = 'IT Specialist'), show transition.
      const eqIdx = primary.indexOf('=')
      if (eqIdx > 0 && dels.length > 0) {
        const col = primary.slice(0, eqIdx).trim()
        const matchingDel = dels.find((d) => d.startsWith(`${col} =`) || d.startsWith(`${col}=`))
        if (matchingDel) {
          const oldVal = matchingDel.slice(matchingDel.indexOf('=') + 1).trim()
          const newVal = primary.slice(eqIdx + 1).trim()
          return { subtaskId, op: m.op, target: cleanTarget, summary: `${col}: ${oldVal} → ${newVal}` }
        }
      }
      const suffix = whereHint && !primary.toLowerCase().includes(whereHint.toLowerCase()) ? ` (${whereHint})` : ''
      return { subtaskId, op: m.op, target: cleanTarget, summary: `${primary}${suffix}` }
    }
    if (dels.length > 0) {
      return { subtaskId, op: m.op, target: cleanTarget, summary: `removed ${dels[0]}` }
    }
  }

  if (m.kind === 'file' || m.kind === 'dir') {
    if (m.op === 'deleted') return { subtaskId, op: m.op, target: cleanTarget, summary: 'deleted' }
    if (adds.length > 0) {
      const line = adds[0]
      return { subtaskId, op: m.op, target: cleanTarget, summary: line.length > 52 ? `${line.slice(0, 51)}…` : line }
    }
    return { subtaskId, op: m.op, target: cleanTarget, summary: m.op === 'added' ? 'created' : m.op }
  }

  return { subtaskId, op: m.op, target: cleanTarget, summary: m.detail ?? m.op }
}

function collectPreviousSubtaskState(
  domain: DomainState,
  step: Subtask,
  attempt: Attempt | undefined,
): SavedStateEntry[] {
  const subtasks = subtasksOf(domain)
  const index = subtasks.findIndex((s) => s.id === step.id)
  let prev: Subtask | undefined
  if (attempt?.checkpointId && attempt.checkpointId !== 'initial') {
    prev = subtasks.find((s) => s.id === attempt.checkpointId)
  }
  if (!prev && step.dependsOn.length > 0) {
    prev = subtasks.find((s) => s.id === step.dependsOn[step.dependsOn.length - 1])
  }
  if (!prev && index > 0) {
    prev = subtasks[index - 1]
  }
  if (!prev) return []

  const prevAttempts = attemptsForSubtask(domain, prev.id)
  const committed = [...prevAttempts].reverse().find((a) => a.status === 'accepted' || a.status === 'completed')
    ?? (prevAttempts.length === 0
      ? undefined
      : [...prevAttempts].reverse().find((a) => a.status !== 'rolled-back' && a.status !== 'rejected' && a.status !== 'invalidated'))
  if (prevAttempts.length > 0 && !committed) return []

  const prevExec = getExecutionMutations(domain, prev, committed)
  const saved: SavedStateEntry[] = []
  for (const m of prevExec.mutations) {
    if (m.failed || m.pending) continue
    saved.push(summarizeCommittedMutation(prev.id, m))
  }
  return saved
}

export function getInitialStateInfo(
  domain: DomainState,
  step: Subtask,
  attempt: Attempt | undefined,
): InitialStateInfo {
  const subtasks = subtasksOf(domain)
  const index = subtasks.findIndex((s) => s.id === step.id)
  let checkpointLabel = 'ckpt: Initial'
  if (attempt?.checkpointId) {
    checkpointLabel = attempt.checkpointId === 'initial'
      ? 'ckpt: Initial'
      : `ckpt: After ${attempt.checkpointId}`
  } else if (step.dependsOn.length > 0) {
    checkpointLabel = `ckpt: After ${step.dependsOn[step.dependsOn.length - 1]}`
  } else if (index > 0) {
    checkpointLabel = `ckpt: After ${subtasks[index - 1].id}`
  } else if (domain.backend?.resumeFrom?.subtaskId) {
    checkpointLabel = `ckpt: After ${domain.backend.resumeFrom.subtaskId}`
  }

  const priorFiles = previousFilesForSubtask(domain, step)
  const files: InitialFileItem[] = priorFiles.map((file) => ({
    path: shortPath(file.path),
    bytes: file.bytes,
    sizeLabel: formatBytes(file.bytes),
    preview: file.preview,
  }))

  // Include user-uploaded attachments if no prior subtask snapshot files exist yet.
  if (files.length === 0) {
    const runId = domain.activeRunId
    const seen = new Set<string>()
    for (const msg of domain.messages) {
      if (msg.role !== 'user' || (runId && msg.runId && msg.runId !== runId)) continue
      for (const att of msg.attachments ?? []) {
        const key = fileKey(att.name)
        if (seen.has(key)) continue
        seen.add(key)
        files.push({ path: shortPath(att.name), bytes: att.size, sizeLabel: formatBytes(att.size) })
      }
    }
  }

  // Fallback: check prior committed snapshot changes for created files if subtaskFiles is absent.
  if (files.length === 0 && index > 0) {
    const seen = new Set<string>()
    for (let i = 0; i < index; i++) {
      const snap = domain.backend?.snapshots?.[subtasks[i].id]
      if (!snap || snap.kind === 'appworld-native') continue
      for (const change of snap.changes) {
        const p = shortPath(change.path)
        if (change.operation === 'deleted') {
          seen.delete(p)
        } else if (change.after?.type !== 'directory') {
          seen.add(p)
        }
      }
    }
    for (const p of seen) files.push({ path: p })
  }

  let envSummary: string | undefined
  let envTable: string | undefined
  if (files.length === 0) {
    const taskId = domain.activeRunId ? domain.runs[domain.activeRunId]?.taskId ?? '' : ''
    const benchmark = domain.backend?.benchmark
    if (taskId.startsWith('mcpmark/postgres/')) envSummary = 'PostgreSQL database'
    else if (taskId.startsWith('mcpmark/notion/')) envSummary = 'Notion workspace'
    else if (benchmark === 'appworld') envSummary = 'AppWorld state'
    else if (benchmark === 'toolsandbox') envSummary = 'ToolSandbox state'
    else envSummary = 'Clean workspace'

    // Extract primary SQL table touched in this step (or earlier steps) for concise DB context.
    const allTools = domain.backend?.tools ?? []
    const orderedTools = [
      ...allTools.filter((t) => t.subtaskId === step.id),
      ...allTools.filter((t) => t.subtaskId !== step.id),
    ]
    for (const tool of orderedTools) {
      const parsed = parseSqlTool(tool.name, asRecord(tool.arguments))
      if (!parsed) continue
      if (parsed.table) {
        envTable = parsed.table
        break
      }
      const fromMatch = parsed.sql?.match(/\bFROM\s+["`]?([a-zA-Z0-9_.-]+)["`]?/i)
      if (fromMatch?.[1]) {
        envTable = fromMatch[1]
        break
      }
    }
  }

  const modeTone: InitialStateInfo['modeTone'] = attempt
    ? (attempt.kind === 'replay' ? 'replay' : 'speculative')
    : undefined
  const modeLabel = attempt
    ? (attempt.kind === 'replay'
      ? `↺ Restored · Replay A${attempt.ordinal}`
      : `Speculative · A${attempt.ordinal}`)
    : undefined
  const depsLabel = step.dependsOn.length > 0
    ? `Deps: ${step.dependsOn.join(', ')}`
    : 'Entry step'

  const savedStates = collectPreviousSubtaskState(domain, step, attempt)

  return { checkpointLabel, files, savedStates, envSummary, envTable, modeLabel, modeTone, depsLabel }
}

const MUTATING_SQL_RE = /^\s*(?:--[^\n]*\n\s*)*(?:\/\*[\s\S]*?\*\/\s*)*(?:WITH\b[\s\S]+?\b)?(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|MERGE|UPSERT|COPY)\b/i

function parseSqlTool(name: string, args: Record<string, unknown> | undefined): {
  readOnly: boolean
  verb?: string
  table?: string
  target?: string
  sql?: string
} | null {
  const lower = name.toLowerCase()
  const isSqlTool = lower === 'query' || lower === 'execute_sql' || lower === 'run_query'
    || lower === 'execute_query' || lower.endsWith('_query') || lower.includes('sql')
  const sql = typeof args?.sql === 'string' ? args.sql : typeof args?.query === 'string' ? args.query : undefined
  if (!isSqlTool || !sql) return null
  const match = sql.match(MUTATING_SQL_RE)
  if (!match) return { readOnly: true, verb: 'query', sql }
  const verb = match[1].toUpperCase()
  const tableMatch = sql.match(/\b(?:INTO|UPDATE|FROM|TABLE|INDEX|VIEW|SCHEMA|POLICY|ROLE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["`]?([a-zA-Z0-9_.-]+)["`]?/i)
  const table = tableMatch?.[1]
  const target = table ? `${verb} ${table}` : verb
  return { readOnly: false, verb, table, target, sql }
}

function splitTopLevel(input: string, delimiter = ','): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      current += ch
      if (ch === quote) {
        if (input[i + 1] === quote) {
          current += input[++i]
        } else {
          quote = null
        }
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === '(') {
      depth++
      current += ch
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      current += ch
    } else if (depth === 0 && ch === delimiter) {
      if (current.trim()) parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

function cleanSqlIdentifier(raw: string): string {
  return raw.trim().replace(/^["`]|["`]$/g, '')
}

function normalizeSqlScalar(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function formatSqlValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const str = String(value)
  return `'${str.length > 48 ? `${str.slice(0, 47)}…` : str}'`
}

function extractRawResultText(result: unknown): string | undefined {
  if (typeof result === 'string') return result
  const rec = asRecord(result)
  if (!rec) return undefined
  if (Array.isArray(rec.content)) {
    const texts: string[] = []
    for (const part of rec.content) {
      const item = asRecord(part)
      if (typeof item?.text === 'string' && item.text.trim()) texts.push(item.text.trim())
    }
    if (texts.length > 0) return texts.join('\n')
  }
  if (rec.structuredContent !== undefined && rec.structuredContent !== null) {
    return typeof rec.structuredContent === 'string'
      ? rec.structuredContent
      : JSON.stringify(rec.structuredContent)
  }
  return undefined
}

function extractRowsFromResult(result: unknown): Record<string, unknown>[] {
  const raw = extractRawResultText(result)
  if (!raw) return []
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return []
  try {
    const parsed = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Record<string, unknown> => !!asRecord(item))
    }
    const rec = asRecord(parsed)
    if (rec) {
      if (Array.isArray(rec.rows)) {
        return rec.rows.filter((item): item is Record<string, unknown> => !!asRecord(item))
      }
      return [rec]
    }
  } catch {
    return []
  }
  return []
}

function findRowField(row: Record<string, unknown>, colName: string): { key: string; value: unknown } | undefined {
  const target = colName.toLowerCase()
  for (const [k, v] of Object.entries(row)) {
    if (k.toLowerCase() === target) return { key: k, value: v }
  }
  return undefined
}

function extractWherePredicates(whereClause: string): { col: string; rawVal: string; normVal: string }[] {
  const predicates: { col: string; rawVal: string; normVal: string }[] = []
  const re = /["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*=\s*('(?:''|[^'])*'|"[^"]*"|-?\d+(?:\.\d+)?|TRUE|FALSE)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(whereClause)) !== null) {
    predicates.push({
      col: cleanSqlIdentifier(m[1]),
      rawVal: m[2].trim(),
      normVal: normalizeSqlScalar(m[2]),
    })
  }
  return predicates
}

function formatWhereHunk(whereClause: string): string {
  const compact = whereClause.replace(/\s+/g, ' ').replace(/["`]/g, '').trim()
  const clipped = compact.length > 42 ? `${compact.slice(0, 41)}…` : compact
  return `@@ WHERE ${clipped} @@`
}

function buildSqlDiff(
  verb: string,
  sql: string,
  priorRows: Record<string, unknown>[],
): { diffHunk?: string; diffLines: DiffLine[] } {
  const cleanSql = sql.replace(/^\s*(?:--[^\n]*\n\s*)+/, '').trim().replace(/;\s*$/, '')

  if (verb === 'UPDATE') {
    const updateMatch = cleanSql.match(/\bSET\s+([\s\S]+?)(?:\s+\bWHERE\s+([\s\S]+?))?(?:\s+\bRETURNING\b[\s\S]*)?$/i)
    if (updateMatch) {
      const setPart = updateMatch[1].trim()
      const wherePart = updateMatch[2]?.trim()
      const assignments = splitTopLevel(setPart, ',')
        .map((part) => {
          const eqIdx = part.indexOf('=')
          if (eqIdx === -1) return null
          const col = cleanSqlIdentifier(part.slice(0, eqIdx))
          const val = part.slice(eqIdx + 1).trim()
          return col && val ? { col, val } : null
        })
        .filter((item): item is { col: string; val: string } => item !== null)

      if (assignments.length > 0) {
        const wherePreds = wherePart ? extractWherePredicates(wherePart) : []
        const matchingRows = wherePreds.length > 0
          ? priorRows.filter((row) =>
            wherePreds.every((pred) => {
              const field = findRowField(row, pred.col)
              return field !== undefined && String(field.value ?? '').toLowerCase() === pred.normVal.toLowerCase()
            }),
          )
          : []

        const diffLines: DiffLine[] = []
        for (const { col, val } of assignments.slice(0, 4)) {
          const whereSameCol = wherePreds.find((p) => p.col.toLowerCase() === col.toLowerCase())
          if (whereSameCol) {
            diffLines.push({ kind: 'del', text: `${col} = ${whereSameCol.rawVal}` })
            diffLines.push({ kind: 'add', text: `${col} = ${val}` })
            continue
          }
          const priorOldValues = Array.from(
            new Set(
              matchingRows
                .map((row) => findRowField(row, col)?.value)
                .filter((v) => v !== undefined)
                .map((v) => formatSqlValue(v)),
            ),
          )
          if (priorOldValues.length > 0) {
            for (const oldVal of priorOldValues.slice(0, 2)) {
              if (normalizeSqlScalar(oldVal) !== normalizeSqlScalar(val)) {
                diffLines.push({ kind: 'del', text: `${col} = ${oldVal}` })
              }
            }
            diffLines.push({ kind: 'add', text: `${col} = ${val}` })
          } else {
            diffLines.push({ kind: 'add', text: `${col} = ${val}` })
          }
        }
        return {
          diffHunk: wherePart ? formatWhereHunk(wherePart) : '@@ SET @@',
          diffLines: diffLines.slice(0, 8),
        }
      }
    }
  }

  if (verb === 'INSERT') {
    const insertMatch = cleanSql.match(/\bINTO\s+["`]?[a-zA-Z0-9_.-]+["`]?\s*(?:\(([^)]+)\))?\s*VALUES\s*\(([\s\S]+?)\)\s*$/i)
    if (insertMatch) {
      const cols = insertMatch[1] ? splitTopLevel(insertMatch[1], ',').map(cleanSqlIdentifier) : []
      const vals = splitTopLevel(insertMatch[2], ',')
      if (cols.length > 0 && cols.length === vals.length) {
        return {
          diffHunk: '@@ +1 row @@',
          diffLines: cols.slice(0, 6).map((col, idx) => ({ kind: 'add' as const, text: `${col} = ${vals[idx]}` })),
        }
      }
      if (vals.length > 0) {
        return {
          diffHunk: '@@ +1 row @@',
          diffLines: [{ kind: 'add', text: vals.join(', ').slice(0, 88) }],
        }
      }
    }
  }

  if (verb === 'DELETE') {
    const whereMatch = cleanSql.match(/\bWHERE\s+([\s\S]+?)(?:\s+\bRETURNING\b[\s\S]*)?$/i)
    const wherePart = whereMatch?.[1]?.trim()
    const wherePreds = wherePart ? extractWherePredicates(wherePart) : []
    const matchingRows = wherePreds.length > 0
      ? priorRows.filter((row) =>
        wherePreds.every((pred) => {
          const field = findRowField(row, pred.col)
          return field !== undefined && String(field.value ?? '').toLowerCase() === pred.normVal.toLowerCase()
        }),
      )
      : []
    if (matchingRows.length > 0) {
      const diffLines: DiffLine[] = matchingRows.slice(0, 4).map((row) => {
        const preview = Object.entries(row).slice(0, 3).map(([k, v]) => `${k}=${formatSqlValue(v)}`).join(', ')
        return { kind: 'del', text: preview }
      })
      return {
        diffHunk: wherePart ? formatWhereHunk(wherePart) : '@@ DELETE @@',
        diffLines,
      }
    }
    if (wherePreds.length > 0) {
      return {
        diffHunk: wherePart ? formatWhereHunk(wherePart) : '@@ DELETE @@',
        diffLines: wherePreds.slice(0, 4).map((p) => ({ kind: 'del' as const, text: `${p.col} = ${p.rawVal}` })),
      }
    }
  }

  const lineKind: DiffLine['kind'] = verb === 'DELETE' || verb === 'DROP' || verb === 'TRUNCATE' ? 'del' : 'add'
  const lines = truncateLines(cleanSql, 4, 84).split('\n')
  return {
    diffHunk: `@@ ${verb} @@`,
    diffLines: lines.map((text) => ({ kind: lineKind, text })),
  }
}

function formatReadbackPreview(result: unknown, fallback: string): string {
  const rows = extractRowsFromResult(result)
  if (rows.length > 0) {
    const row = rows[0]
    const pairs = Object.entries(row)
      .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
      .slice(0, 6)
      .map(([k, v]) => {
        const s = String(v).trim()
        return `${k}: ${s.length > 26 ? `${s.slice(0, 25)}…` : s}`
      })
    const lines: string[] = []
    for (let i = 0; i < pairs.length; i += 2) {
      lines.push(pairs.slice(i, i + 2).join(' · '))
    }
    if (rows.length > 1) lines.push(`… (+${rows.length - 1} more ${rows.length - 1 === 1 ? 'row' : 'rows'})`)
    if (lines.length > 0) return lines.slice(0, 3).join('\n')
  }
  return fallback
}

function isTrivialSqlResult(preview: string | undefined): boolean {
  if (!preview) return true
  const norm = preview.trim().toLowerCase()
  return norm === 'no results' || norm === '[]' || norm === '{}' || norm === 'ok' || norm === 'null'
}

function classifyReadOnly(name: string): string | null {
  const lower = name.toLowerCase()
  if (lower === 'discover_environment_tools' || lower.includes('discover')) return 'discover'
  if (lower === 'read_file' || lower === 'read_text_file' || lower === 'read_media_file' || lower === 'read_multiple_files') return 'read'
  if (lower === 'list_directory' || lower === 'list_directory_with_sizes' || lower === 'directory_tree' || lower === 'list_allowed_directories') return 'list'
  if (lower === 'search_files' || lower === 'grep' || lower === 'find_files' || lower === 'api-post-search') return 'search'
  if (lower === 'get_file_info' || lower === 'stat_file') return 'inspect'
  if (lower === 'api-post-database-query' || lower.startsWith('api-get-') || lower.startsWith('api-retrieve-')) return 'read'
  if (/^(?:get|list|read|search|find|fetch|show|describe|inspect|view|count|check|retrieve)_/.test(lower)) {
    if (lower.startsWith('list_')) return 'list'
    if (lower.startsWith('search_') || lower.startsWith('find_')) return 'search'
    return 'read'
  }
  return null
}

function inferActionOp(name: string): ExecutionMutation['op'] {
  const lower = name.toLowerCase()
  if (/(delete|remove|drop|archive|cancel|unfollow)/.test(lower)) return 'deleted'
  if (/(create|add|insert|post|new|mkdir|append|send|write|place)/.test(lower)) return 'added'
  if (/(move|rename)/.test(lower)) return 'moved'
  if (/(update|edit|patch|set|put|modify|replace)/.test(lower)) return 'modified'
  return 'called'
}

function summarizeActionArgs(args: Record<string, unknown> | undefined, rawArgs: unknown): string | undefined {
  if (!args) {
    if (typeof rawArgs === 'string' && rawArgs.trim()) return truncateLines(rawArgs.trim(), 2, 72)
    return undefined
  }
  const preferredKeys = ['path', 'title', 'name', 'page_id', 'block_id', 'database_id', 'id', 'to', 'subject', 'message', 'text', 'content', 'code']
  const parts: string[] = []
  for (const key of preferredKeys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      const compact = val.replace(/\s+/g, ' ').trim()
      parts.push(compact.length > 64 ? `${compact.slice(0, 63)}…` : compact)
      if (parts.length >= 2) break
    }
  }
  if (parts.length > 0) return parts.join(' · ')
  const keys = Object.keys(args)
  if (keys.length === 0) return undefined
  return truncateLines(JSON.stringify(args), 2, 72)
}

function extractAttemptWrittenContents(
  tools: DomainState['backend']['tools'],
  subtaskId: string,
  attemptId: string,
): Map<string, string> {
  const contents = new Map<string, string>()
  for (const tool of tools) {
    if (tool.subtaskId !== subtaskId || tool.attemptId !== attemptId) continue
    if (tool.failed) continue
    const args = asRecord(tool.arguments)
    const lower = tool.name.toLowerCase()
    if (lower === 'write_file' && typeof args?.path === 'string' && typeof args?.content === 'string') {
      contents.set(fileKey(args.path), args.content)
    }
  }
  return contents
}

export function getExecutionMutations(
  domain: DomainState,
  step: Subtask,
  attempt: Attempt | undefined,
): ExecutionSummary {
  const allTools = domain.backend?.tools ?? []
  const kev = !!domain.backend?.kevVerification
  const tools = allTools.filter((tool) =>
    tool.subtaskId === step.id && (!kev || !attempt || !tool.attemptId || tool.attemptId === attempt.id),
  )

  const initialContent = new Map<string, string>()
  for (const file of previousFilesForSubtask(domain, step)) {
    if (typeof file.preview === 'string') {
      initialContent.set(fileKey(file.path), file.preview)
    }
  }

  // On replay attempts (e.g. A2), collect written files from the previous attempt so we can diff A1 vs A2.
  let prevAttemptContent = new Map<string, string>()
  if (attempt && attempt.ordinal > 1) {
    const previousId = attempt.replayOf
      ?? attemptsForSubtask(domain, step.id).find((a) => a.ordinal === attempt.ordinal - 1)?.id
    if (previousId) {
      prevAttemptContent = extractAttemptWrittenContents(allTools, step.id, previousId)
    }
  }

  const mutations: ExecutionMutation[] = []
  const readbacks: ExecutionReadback[] = []
  const indexByKey = new Map<string, number>()
  const readCounts = new Map<string, number>()
  let failedCalls = 0

  const upsert = (key: string, mutation: ExecutionMutation) => {
    const existingIdx = indexByKey.get(key)
    if (existingIdx !== undefined) {
      mutations[existingIdx] = mutation
    } else {
      indexByKey.set(key, mutations.length)
      mutations.push(mutation)
    }
  }

  // Collect rows returned by earlier SELECT queries across the run to enrich SQL UPDATE/DELETE diffs with real before-values.
  const priorSqlRows: Record<string, unknown>[] = []
  const subtasks = subtasksOf(domain)
  const currentStepIndex = subtasks.findIndex((s) => s.id === step.id)
  for (const tool of allTools) {
    if (tool.failed || tool.result === undefined) continue
    const toolStepIndex = subtasks.findIndex((s) => s.id === tool.subtaskId)
    if (toolStepIndex === -1 || toolStepIndex >= currentStepIndex) continue
    const parsed = parseSqlTool(tool.name, asRecord(tool.arguments))
    if (parsed?.readOnly) {
      priorSqlRows.push(...extractRowsFromResult(tool.result))
    }
  }

  for (const tool of tools) {
    if (tool.failed) failedCalls++
    const args = asRecord(tool.arguments)
    const lower = tool.name.toLowerCase()
    const pending = tool.result === undefined
    const resultPreview = extractToolResultText(tool.result)

    // 1. Filesystem write_file
    if (lower === 'write_file' && typeof args?.path === 'string') {
      const target = shortPath(args.path)
      const key = `file:${fileKey(target)}`
      const content = typeof args.content === 'string' ? args.content : ''
      const existedInitially = initialContent.has(fileKey(target))
      const compareBase = prevAttemptContent.get(fileKey(target)) ?? initialContent.get(fileKey(target))
      const computedDiff = compareBase !== undefined && compareBase !== content
        ? computeCompactDiff(compareBase, content, 6)
        : undefined
      const addedDiffLines: DiffLine[] | undefined = !computedDiff && content.trim()
        ? truncateLines(content, 5, 84).split('\n').map((text) => ({ kind: 'add' as const, text }))
        : undefined
      const diffLines = computedDiff ?? addedDiffLines
      const delCount = diffLines?.filter((l) => l.kind === 'del').length ?? 0
      const addCount = diffLines?.filter((l) => l.kind === 'add').length ?? 0
      upsert(key, {
        id: tool.id,
        kind: 'file',
        op: existedInitially ? 'modified' : 'added',
        target,
        detail: computedDiff ? undefined : truncateLines(content, 5, 88),
        resultPreview: tool.failed ? resultPreview : undefined,
        diffHunk: diffLines ? (delCount > 0 ? `@@ -${delCount} +${addCount} @@` : `@@ -0,0 +1,${addCount} @@`) : undefined,
        diffLines,
        pending,
        failed: tool.failed,
      })
      continue
    }

    // 2. Filesystem edit_file
    if (lower === 'edit_file' && typeof args?.path === 'string') {
      if (args.dryRun === true) {
        readCounts.set('inspect', (readCounts.get('inspect') ?? 0) + 1)
        continue
      }
      const target = shortPath(args.path)
      const key = `file:${fileKey(target)}`
      const edits = Array.isArray(args.edits) ? args.edits : []
      const diffLines: DiffLine[] = []
      for (const rawEdit of edits) {
        const edit = asRecord(rawEdit)
        if (!edit) continue
        if (typeof edit.oldText === 'string' && edit.oldText.length > 0) {
          for (const line of edit.oldText.replace(/\r\n/g, '\n').split('\n').slice(0, 3)) {
            diffLines.push({ kind: 'del', text: line })
          }
        }
        if (typeof edit.newText === 'string' && edit.newText.length > 0) {
          for (const line of edit.newText.replace(/\r\n/g, '\n').split('\n').slice(0, 3)) {
            diffLines.push({ kind: 'add', text: line })
          }
        }
        if (diffLines.length >= 6) break
      }
      const sliced = diffLines.slice(0, 6)
      const delCount = sliced.filter((l) => l.kind === 'del').length
      const addCount = sliced.filter((l) => l.kind === 'add').length
      upsert(key, {
        id: tool.id,
        kind: 'file',
        op: 'modified',
        target,
        diffHunk: sliced.length > 0 ? `@@ -${delCount} +${addCount} @@` : undefined,
        diffLines: sliced.length > 0 ? sliced : undefined,
        detail: sliced.length === 0 ? 'Edited file content' : undefined,
        resultPreview: tool.failed ? resultPreview : undefined,
        pending,
        failed: tool.failed,
      })
      continue
    }

    // 3. Filesystem create_directory
    if (lower === 'create_directory' && typeof args?.path === 'string') {
      const target = `${shortPath(args.path).replace(/\/$/, '')}/`
      upsert(`dir:${fileKey(target)}`, {
        id: tool.id,
        kind: 'dir',
        op: 'added',
        target,
        diffLines: [{ kind: 'add', text: target }],
        resultPreview: tool.failed ? resultPreview : undefined,
        pending,
        failed: tool.failed,
      })
      continue
    }

    // 4. Filesystem move_file
    if (lower === 'move_file' && (typeof args?.destination === 'string' || typeof args?.source === 'string')) {
      const dest = typeof args.destination === 'string' ? shortPath(args.destination) : shortPath(String(args.source))
      const src = typeof args.source === 'string' ? shortPath(args.source) : undefined
      upsert(`file:${fileKey(dest)}`, {
        id: tool.id,
        kind: 'file',
        op: 'moved',
        target: dest,
        detail: src ? `Moved from ${src}` : undefined,
        diffHunk: src ? '@@ rename @@' : undefined,
        diffLines: src ? [{ kind: 'del', text: src }, { kind: 'add', text: dest }] : undefined,
        resultPreview: tool.failed ? resultPreview : undefined,
        pending,
        failed: tool.failed,
      })
      continue
    }

    // 5. Filesystem delete_file / remove_file
    if ((lower === 'delete_file' || lower === 'remove_file') && typeof args?.path === 'string') {
      const target = shortPath(args.path)
      const oldText = initialContent.get(fileKey(target))
      const diffLines: DiffLine[] = oldText
        ? truncateLines(oldText, 4, 84).split('\n').map((text) => ({ kind: 'del' as const, text }))
        : [{ kind: 'del', text: target }]
      upsert(`file:${fileKey(target)}`, {
        id: tool.id,
        kind: 'file',
        op: 'deleted',
        target,
        diffHunk: `@@ -${diffLines.length} +0,0 @@`,
        diffLines,
        resultPreview: tool.failed ? resultPreview : undefined,
        pending,
        failed: tool.failed,
      })
      continue
    }

    // 6. SQL queries (distinguish SELECT vs INSERT/UPDATE/DELETE/DDL)
    const sqlInfo = parseSqlTool(tool.name, args)
    if (sqlInfo) {
      if (sqlInfo.readOnly) {
        readCounts.set('query', (readCounts.get('query') ?? 0) + 1)
        if (!tool.failed && tool.result !== undefined) {
          priorSqlRows.push(...extractRowsFromResult(tool.result))
        }
        if (resultPreview && !isTrivialSqlResult(resultPreview)) {
          const tableMatch = sqlInfo.sql?.match(/\bFROM\s+["`]?([a-zA-Z0-9_.-]+)["`]?/i)
          readbacks.push({
            id: tool.id,
            label: tableMatch ? `SELECT ${tableMatch[1]}` : 'SQL query',
            preview: formatReadbackPreview(tool.result, resultPreview),
            failed: tool.failed,
          })
        }
      } else {
        const op: ExecutionMutation['op'] = sqlInfo.verb === 'DELETE' || sqlInfo.verb === 'DROP' || sqlInfo.verb === 'TRUNCATE'
          ? 'deleted'
          : sqlInfo.verb === 'INSERT' || sqlInfo.verb === 'CREATE'
            ? 'added'
            : 'modified'
        const sqlDiff = sqlInfo.sql && sqlInfo.verb
          ? buildSqlDiff(sqlInfo.verb, sqlInfo.sql, priorSqlRows)
          : undefined
        mutations.push({
          id: tool.id,
          kind: 'sql',
          op,
          target: sqlInfo.target ?? tool.name,
          detail: sqlInfo.sql ? truncateLines(sqlInfo.sql.trim(), 4, 88) : undefined,
          diffHunk: sqlDiff?.diffHunk,
          diffLines: sqlDiff?.diffLines,
          resultPreview: tool.failed || !isTrivialSqlResult(resultPreview) ? resultPreview : undefined,
          pending,
          failed: tool.failed,
        })
      }
      continue
    }

    // 7. Read-only tools (weakened into footer summary + capture informative readbacks)
    const readBucket = classifyReadOnly(tool.name)
    if (readBucket) {
      readCounts.set(readBucket, (readCounts.get(readBucket) ?? 0) + 1)
      if (readBucket !== 'discover' && resultPreview) {
        const pathArg = typeof args?.path === 'string' ? shortPath(args.path) : undefined
        readbacks.push({
          id: tool.id,
          label: pathArg ? `${readBucket} ${pathArg}` : tool.name.replace(/^API-/, ''),
          preview: resultPreview,
          failed: tool.failed,
        })
      }
      continue
    }

    // 8. Generic mutating tool call (Notion, AppWorld, ToolSandbox, etc.)
    const detail = summarizeActionArgs(args, tool.arguments)
    mutations.push({
      id: tool.id,
      kind: 'action',
      op: inferActionOp(tool.name),
      target: tool.name.replace(/^API-/, ''),
      detail,
      resultPreview,
      pending,
      failed: tool.failed,
    })
  }

  // Reconcile with final snapshot changes once this attempt is committed/completed.
  const canReconcileSnapshot = !attempt
    || attempt.status === 'accepted'
    || attempt.status === 'completed'
  const snapshot = canReconcileSnapshot ? domain.backend?.snapshots?.[step.id] : undefined
  if (snapshot && snapshot.changes.length > 0 && snapshot.kind !== 'appworld-native') {
    const afterFiles = new Map<string, BackendFile>()
    for (const file of domain.backend?.subtaskFiles?.[step.id] ?? []) {
      afterFiles.set(fileKey(file.path), file)
    }
    for (const change of snapshot.changes) {
      const target = shortPath(change.path)
      const isDir = change.after?.type === 'directory' || change.before?.type === 'directory'
      const normalizedTarget = isDir ? `${target.replace(/\/$/, '')}/` : target
      const key = `${isDir ? 'dir' : 'file'}:${fileKey(normalizedTarget)}`
      const afterFile = afterFiles.get(fileKey(target))
      const existingIdx = indexByKey.get(key)
      if (existingIdx !== undefined) {
        const existing = mutations[existingIdx]
        mutations[existingIdx] = {
          ...existing,
          op: change.operation,
          pending: false,
          reconciled: true,
          detail: existing.detail ?? (existing.diffLines ? undefined : (afterFile?.preview ? truncateLines(afterFile.preview, 5, 88) : undefined)),
        }
      } else {
        const beforeText = prevAttemptContent.get(fileKey(target)) ?? initialContent.get(fileKey(target))
        const afterText = afterFile?.preview ?? undefined
        const diffLines = beforeText !== undefined && afterText !== undefined && beforeText !== afterText
          ? computeCompactDiff(beforeText, afterText, 6)
          : undefined
        upsert(key, {
          id: `snapshot:${change.path}`,
          kind: isDir ? 'dir' : 'file',
          op: change.operation,
          target: normalizedTarget,
          detail: diffLines ? undefined : (afterText ? truncateLines(afterText, 5, 88) : undefined),
          diffLines,
          reconciled: true,
        })
      }
    }
  }

  const readParts = Array.from(readCounts.entries()).map(([verb, count]) => `${verb} ${count}`)
  const inspectedLabel = readParts.length > 0 ? `Inspected: ${readParts.join(', ')}` : undefined

  return {
    mutations,
    readbacks: readbacks.slice(-2),
    inspectedLabel,
    totalToolCalls: tools.length,
    failedCalls,
  }
}
