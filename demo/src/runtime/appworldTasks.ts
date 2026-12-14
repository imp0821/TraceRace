export interface AppWorldTask {
  id: string
  label: string
  split: 'train' | 'dev' | 'test_normal' | 'test_challenge'
  description: string
  environmentReady: boolean
  missing: string[]
}

export function matchingAppWorldTasks(tasks: AppWorldTask[], prompt: string) {
  return prompt.trim() ? tasks.filter(task => task.description.trim() === prompt.trim()) : []
}

export function selectedAppWorldTask(tasks: AppWorldTask[], prompt: string, selectedId: string) {
  const matches = matchingAppWorldTasks(tasks, prompt)
  return matches.find(task => task.id === selectedId) ?? (matches.length === 1 ? matches[0] : undefined)
}
