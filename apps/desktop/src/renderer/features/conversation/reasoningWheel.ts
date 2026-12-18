import type { ModelChange, ModelSettings } from '../../../bridge/api'

// One controller per binding. A wheel burst may arrive before the initial
// catalog or a write receipt. Only the latest destination needs saving.
export function reasoningWheel(
  request: (change: ModelChange | null) => Promise<ModelSettings>,
  show: (levels: string[], value?: string) => void,
  fail: (error: unknown) => void
) {
  let settings: ModelSettings | undefined
  let pending = false, disposed = false
  let target: string | undefined
  const waiting: number[] = []
  let distance = 0, last = 0

  function move(by: number) {
    if (!settings || settings.blocked.reasoningLevel) return
    const index = settings.levels.indexOf(target ?? settings.current.reasoningLevel ?? '')
    const next = settings.levels[index + by]
    if (index >= 0 && next) target = next
  }

  async function flush() {
    if (pending || disposed) return
    pending = true
    try {
      if (!settings) {
        settings = await request(null)
        if (disposed) return
        target = settings.current.reasoningLevel
        show(settings.levels, target)
        for (const by of waiting.splice(0)) move(by)
      }
      while (!disposed && target && target !== settings.current.reasoningLevel) {
        const value = target
        show(settings.levels, value)
        settings = await request({ field: 'reasoningLevel', value, revision: settings.revision })
        if (disposed) return
        if (settings.current.reasoningLevel !== value) throw new Error('CONFIGURATION_CHANGED')
        if (settings.blocked.reasoningLevel || !settings.levels.includes(target)) target = value
        show(settings.levels, target)
      }
    } catch (error) {
      settings = undefined
      waiting.length = 0
      if (!disposed) fail(error)
    } finally { pending = false }
  }

  return {
    prepare() { if (!settings) void flush() },
    sync(value?: string) {
      if (!pending && settings && settings.current.reasoningLevel !== value) settings = undefined
    },
    dispose() { disposed = true },
    get busy() { return pending },
    wheel(event: WheelEvent) {
      if (disposed || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
          (settings && (settings.blocked.reasoningLevel || settings.levels.length < 2))) return
      event.preventDefault()
      if (event.timeStamp - last > 200 || distance * event.deltaY < 0) distance = 0
      last = event.timeStamp
      distance += event.deltaY
      if (event.deltaMode === 0 && Math.abs(distance) < 24) return
      // DOM deltaY is positive when the content moves up to the next row.
      const by = Math.sign(distance)
      distance = 0
      if (settings) {
        const previous = target
        move(by)
        if (previous === target) return
        show(settings.levels, target)
      } else if (waiting.length < 32) waiting.push(by)
      void flush()
    }
  }
}
