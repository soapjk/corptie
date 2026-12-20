// The same initials, 64-bit seed and eight hue families as ObjectiveAvatar.
// CSS paints two small radial gradients without a blur layer.
const spectra = [[252,224,171],[271,338,34],[228,276,323],[277,205,166],
  [338,12,46],[316,241,195],[15,326,280],[212,181,75]]
export function initials(name: string) {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? []
  return (words.length > 1 ? words.slice(0,2).map(w => [...w][0]).join('') :
    [...(words[0] || '?')].slice(0,2).join('')).toUpperCase()
}
export function avatarBackground(seed: string) {
  let hash = 14695981039346656037n
  for (const byte of new TextEncoder().encode(seed)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n)
  hash = BigInt.asUintN(64, (hash ^ (hash >> 30n)) * 0xbf58476d1ce4e5b9n)
  hash = BigInt.asUintN(64, (hash ^ (hash >> 27n)) * 0x94d049bb133111ebn)
  hash ^= hash >> 31n
  const [tail, body, tip] = spectra[Number(hash & 7n)]
  const x = hash & 256n ? 70 : 30
  const y = hash & 512n ? 12 : 88
  return 'radial-gradient(circle at ' + x + '% ' + y + '%,hsl(' + tip + ' 95% 68%),transparent 47%),' +
    'radial-gradient(circle at 50% ' + y + '%,hsl(' + body + ' 82% 53%),transparent 82%),hsl(' + tail + ' 80% 23%)'
}
