// Editing session for sidelit's own config file, as a form or as raw JSON.
import type { CoreConfig } from '@shared/contract.ts'
import { useCallback, useEffect, useState } from 'react'
import { t } from '../i18n'
import { api } from './api'
import { buildCoreJson, type CoreForm, parseCoreForm } from './coreConfig'
import { errorText } from './format'
import { useSave } from './useSave'

export function useCoreConfig(notify: (text: string) => void) {
  const [file, setFile] = useState<CoreConfig | null>(null)
  /** null while the JSON is edited directly. */
  const [form, setForm] = useState<CoreForm | null>(() => parseCoreForm(''))
  const [raw, setRaw] = useState('{}\n')

  const show = useCallback((next: CoreConfig) => {
    const text = next.exists ? next.raw : '{}\n'
    setFile(next)
    setRaw(text)
    setForm((prev) => (prev && !next.configError ? parseCoreForm(text) : null))
  }, [])

  const editor = useSave(async () => {
    if (!file) return
    show(await api.saveCoreConfig(form ? buildCoreJson(form) : raw, file.hash))
    notify(t('settings.saved'))
  })
  const { setError } = editor

  const load = useCallback(async () => {
    setError(null)
    try {
      const next = await api.coreConfig()
      show(next)
      if (next.configError) setError({ text: next.configError })
    } catch (err) {
      setFile(null)
      setError({ text: errorText(err) })
    }
  }, [show, setError])

  useEffect(() => {
    void load()
  }, [load])

  const setView = (view: 'form' | 'raw') => {
    if (view === (form ? 'form' : 'raw')) return
    const parsed = form ? null : parseCoreForm(raw)
    if (form) setRaw(buildCoreJson(form))
    setError(!form && !parsed ? { text: t('core.fixJson') } : null)
    setForm(parsed)
  }

  return { file, form, raw, editor, load, setForm, setRaw, setView }
}

export type CoreConfigEditor = ReturnType<typeof useCoreConfig>
