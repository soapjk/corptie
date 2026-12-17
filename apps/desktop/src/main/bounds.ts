import { z } from 'zod'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { Rectangle } from 'electron'

const coordinate = z.int().min(-100000).max(100000)
const span = z.int().min(1).max(50000)
const bounds = z.object({ x: coordinate, y: coordinate, width: span, height: span })
const saved = z.object({ main: bounds.optional(), floating: bounds.optional() })

export function fitBounds(previous: Rectangle, area: Rectangle, floating: boolean) {
  const width = Math.min(area.width, Math.max(floating ? 380 : 820, previous.width))
  const height = Math.min(area.height, Math.max(520, previous.height))
  const x = Math.max(area.x, Math.min(previous.x, area.x + area.width - width))
  const y = Math.max(area.y, Math.min(previous.y, area.y + area.height - height))
  return { x, y, width, height }
}

// Only two numeric rectangles go to disk. The session mapping stays in memory.
export class WindowBounds {
  private defaults: z.infer<typeof saved> = {}
  private positions = new Map<string, Rectangle>()
  constructor(private file: string) {
    try { this.defaults = saved.parse(JSON.parse(readFileSync(file, 'utf8'))) } catch { /* first launch */ }
  }
  get(key: string | null) { return key ? this.positions.get(key) ?? this.defaults.floating : this.defaults.main }
  clearSessions() { this.positions.clear() }
  remember(key: string | null, value: Rectangle) {
    const result = bounds.safeParse(value)
    if (!result.success) return
    if (key) {
      this.positions.set(key, result.data)
      if (this.positions.size > 64) this.positions.delete(this.positions.keys().next().value!)
    }
    this.defaults[key ? 'floating' : 'main'] = result.data
    try {
      const temp = this.file + '.' + process.pid
      writeFileSync(temp, JSON.stringify(this.defaults), { mode: 0o600 })
      renameSync(temp, this.file)
    } catch { /* preferences are optional on read-only profiles */ }
  }
}
