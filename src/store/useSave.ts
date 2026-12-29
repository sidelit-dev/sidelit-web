// The state every save button shares: in progress, failed, or refused because someone else changed the file.
import { useState } from 'react'
import { ApiError } from './api'
import { errorText } from './format'

export interface SaveError {
  text: string
  conflict?: boolean
}

export function useSave(submit: () => Promise<void>) {
  const [error, setError] = useState<SaveError | null>(null)
  const [saving, setSaving] = useState(false)
  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await submit()
    } catch (err) {
      setError({ text: errorText(err), conflict: err instanceof ApiError && err.status === 409 })
    } finally {
      setSaving(false)
    }
  }
  return { error, setError, saving, save }
}

export type Editor = ReturnType<typeof useSave>
