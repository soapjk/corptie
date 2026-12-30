/// <reference types="vite/client" />
import { deviceColor } from './deviceColors'

// Use the same AppleDeviceImages artwork and system SVGs as SwiftPM.
let cached: Map<string, string> | undefined
function deviceIcons() {
  if (cached) return cached
  const assets = import.meta.glob<string>(
    '../../../../../packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/*/*.{png,svg}',
    { eager: true, query: '?inline', import: 'default' }
  )
  const icons = new Map<string, string>()
  for (const [path, url] of Object.entries(assets)) {
    const key = /\/device-([a-z-]+)\.(?:png|svg)$/.exec(path)?.[1]
    if (!key) continue
    icons.set(key, url)
    if (key === 'imac') icons.set('mac', url)
    if (key === 'macbook-air') {
      icons.set('macbook', url)
      icons.set('macbook-neo', url)
    }
  }
  cached = icons
  return icons
}

export function DeviceBadge({ id, icon, side = 24 }: { id: string; icon?: string; side?: number }) {
  const icons = deviceIcons()
  const key = icon && icons.has(icon) ? icon : 'computer'
  const tint = deviceColor(id, key)
  return <span aria-hidden="true" style={{
    display: 'grid', placeItems: 'center', flex: 'none', width: side, height: side, borderRadius: '50%',
    background: `color-mix(in srgb, ${tint} 16%, white)`
  }}><img alt="" src={icons.get(key)} width={side * 0.70} height={side * 0.70}
    style={{ objectFit: 'contain' }} draggable={false}/></span>
}
