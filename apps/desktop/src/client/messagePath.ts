const drive = /^[a-z]:[\\/]/i
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/iu
export function validExportName(name:string) {
  return !!name && !reserved.test(name) && !/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[. ]$/u.test(name)
}

// A destination is a reference for the message host. Only the exact item
// and binding can authorize its contents. Never launch the destination.
export function messagePath(href: string) {
  if (!href || href.length > 4096) return ''
  try {
    const uri = /^file:/i.test(href)
    if (uri && (!/^file:\/\/\//i.test(href) || new URL(href).host)) return ''
    const raw = uri ? href.slice(7) : href
    const decoded = decodeURIComponent(raw.split(/[?#]/)[0])
    if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(decoded) || /^[\\/]{2}/.test(decoded)) return ''
    const value = uri && /^\/[a-z]:[\\/]/i.test(decoded) ? decoded.slice(1) : decoded
    if (drive.test(value)) return value.slice(3).split(/[\\/]/).every(validExportName) ? value : ''
    if (value.startsWith('/') && !value.split('/').includes('..')) return value
  } catch { /* Leave malformed links as plain text. */ }
  return ''
}
