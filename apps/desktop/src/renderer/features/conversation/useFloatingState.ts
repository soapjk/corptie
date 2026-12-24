import { useEffect, useState } from 'react'

export function useFloatingState(id?: string) {
  const [state, set] = useState<{ id: string; open: boolean }>()
  useEffect(() => {
    if (!id) return
    let current = true
    const release = window.desktop.onEvent(event => {
      if (event.kind !== 'floatingChanged' || event.id !== id) return
      current = false
      set({ id, open: event.open })
    })
    void window.desktop.floatingState(id, 'read').then(open => {
      if (current) set({ id, open })
    }, () => { if (current) set(undefined) })
    return () => { current = false; release() }
  }, [id])
  return state && state.id === id ? state.open : undefined
}
