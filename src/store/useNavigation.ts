// Which page is open and what is selected on it, mirrored in the URL so that links and reloads lead back.
import { useCallback, useState } from 'react'

const PAGES = ['sessions', 'usage', 'environments', 'settings'] as const
export type TabId = (typeof PAGES)[number]

interface Place {
  tab: TabId
  /** True when the user explicitly chose a tab via `?tab=` or navigation controls. */
  explicitTab: boolean
  /** A Main Session, one of its rounds, or a session ID that some round contains. */
  selectedKey: string | null
}

function placeInUrl(): Place {
  const params = new URLSearchParams(window.location.search)
  const requested = PAGES.find((page) => page === params.get('tab'))
  return {
    tab: requested ?? 'sessions',
    explicitTab: requested !== undefined,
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
    switchTab: useCallback((tab: TabId) => goTo({ tab, explicitTab: true, selectedKey }), [goTo, selectedKey]),
    selectKey: useCallback((key: string) => goTo({ tab: 'sessions', explicitTab: true, selectedKey: key }), [goTo]),
  }
}
