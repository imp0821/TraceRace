import type { BenchmarkId } from '../domain/types'

export const BENCHMARKS = {
  mcpmark: { label: 'MCPMark', environmentId: 'mcpmark/environment' },
  toolsandbox: { label: 'ToolSandbox', environmentId: 'toolsandbox/environment' },
  appworld: { label: 'AppWorld', environmentId: 'appworld/environment' },
} satisfies Record<BenchmarkId, { label: string; environmentId: string }>

export const benchmarkInfo = (benchmark?: BenchmarkId) => BENCHMARKS[benchmark ?? 'mcpmark']
export function benchmarkFromTaskId(taskId: string): BenchmarkId {
  if (taskId.startsWith('toolsandbox/')) return 'toolsandbox'
  if (taskId.startsWith('appworld/')) return 'appworld'
  return 'mcpmark'
}
