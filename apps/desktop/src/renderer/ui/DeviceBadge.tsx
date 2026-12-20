/// <reference types="vite/client" />
import { deviceColor } from './deviceColors'

// Bundle the same vector files as SwiftPM. A host can only select a known key.
const assets = import.meta.glob<string>(
  '../../../../../packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/*/*.svg',
  { eager: true, query: '?inline', import: 'default' }
)
const icons = new Map<string, string>()
for (const [path, url] of Object.entries(assets)) {
  const key = /\/device-([a-z-]+)\.svg$/.exec(path)?.[1]
  if (key) icons.set(key, url)
}

export function DeviceBadge({ id, icon, side = 24 }: { id: string; icon?: string; side?: number }) {
  const key = icon && icons.has(icon) ? icon : 'computer'
  const tint = deviceColor(id, key)
  return <span aria-hidden="true" style={{
    display: 'grid', placeItems: 'center', flex: 'none', width: side, height: side, borderRadius: '50%',
    background: `color-mix(in srgb, ${tint} 16%, white)`, boxShadow: `inset 0 0 0 ${side * 0.10}px ${tint}`
  }}><img alt="" src={icons.get(key)} width={side * 0.70} height={side * 0.70}
    style={{ objectFit: 'contain' }} draggable={false}/></span>
}
