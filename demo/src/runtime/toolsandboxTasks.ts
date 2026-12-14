export interface ToolSandboxTask {
  id: string
  label: string
  description: string
  categories: string[]
  environmentReady: boolean
  missing: string[]
}

// Only compare official opening messages. Identical openings can have different
// simulator instructions or initial states, so ambiguity requires a selection.
export function matchingToolSandboxTasks(tasks: ToolSandboxTask[], prompt: string) {
  if (!prompt.trim()) return []
  return tasks.filter(task => task.description.trim() === prompt.trim())
}

export function selectedToolSandboxTask(tasks: ToolSandboxTask[], prompt: string, selectedId: string) {
  const matches = matchingToolSandboxTasks(tasks, prompt)
  return matches.find(task => task.id === selectedId) ?? (matches.length === 1 ? matches[0] : undefined)
}
