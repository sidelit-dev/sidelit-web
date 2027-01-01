// Which page is open and what is selected on it, mirrored in the URL so that links and reloads lead back.
import { useCallback, useState } from 'react'

const PAGES = ['sessions', 'usage', 'quotas', 'settings'] as const
export type TabId = (typeof PAGES)[number]

interface Place {
  tab: TabId
  /** A Main Session, one of its rounds, or a session ID that some round contains. */
  selectedKey: string | null
}

function placeInUrl(): Place {
  const params = new URLSearchParams(window.location.search)
  const rawTab = params.get('tab')
  const normalized = rawTab === 'environments' ? 'quotas' : rawTab
  return {
    tab: PAGES.find((page) => page === normalized) ?? 'sessions',
    selectedKey: params.get('select'),
  }
}

function showInUrl({ tab, selectedKey }: Place) {
  const url = new URL(window.location.href)
  url.search = ''
  if (tab !== 'sessions') url.searchParams.set('tab', tab)
  else if (selectedKey) url.searchParams.set('select', selectedKey)
  window.history.replaceState(null, '', url)
}

export function useNavigation() {
  const [place, setPlace] = useState(placeInUrl)
  const { selectedKey } = place
  const goTo = useCallback((next: Place) => {
    setPlace(next)
    showInUrl(next)
  }, [])
  return {
    ...place,
    switchTab: useCallback((tab: TabId) => goTo({ tab, selectedKey }), [goTo, selectedKey]),
    selectKey: useCallback((key: string) => goTo({ tab: 'sessions', selectedKey: key }), [goTo]),
  }
}
