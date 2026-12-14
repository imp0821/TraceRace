import { useEffect, useMemo, useState } from 'react'
import { liveConfig } from '../runtime/projection'

type StudentModel = { id: string; label: string }

export function useStudentModels(enabled: boolean) {
  const [models, setModels] = useState<StudentModel[]>([])
  const [failed, setFailed] = useState(false)
  const [request, setRequest] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const { signal } = controller
    setFailed(false)
    async function load() {
      try {
        const response = await fetch('/api/catalog', { signal })
        if (!response.ok) throw new Error('Model catalog unavailable')
        const { students } = await response.json()
        // A shared backend may also advertise models outside the public demo.
        const student = Array.isArray(students) && students.find(item => item?.id === liveConfig.studentModel)
        if (!student || typeof student.label !== 'string') throw new Error('Student model unavailable')
        if (!signal.aborted) setModels([student])
      } catch {
        if (signal.aborted) return
        setModels([])
        setFailed(true)
      }
    }
    void load()
    return () => controller.abort()
  }, [enabled, request])

  return useMemo(() => ({
    models, failed, retry: () => setRequest(previous => previous + 1),
  }), [models, failed])
}
