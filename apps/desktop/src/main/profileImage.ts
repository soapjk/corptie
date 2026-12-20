import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { isIPv4 } from 'node:net'
import { publicPicture, thumbnail } from './account'

export function avatarAddress(ip: string) {
  if (!isIPv4(ip)) return false
  const [a,b] = ip.split('.').map(Number)
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 0 || b === 168)) && !(a === 198 && (b === 18 || b === 19))
}

// No cookies, redirects, authorization headers or second DNS lookup. Resolve
// only the URL returned by Cloud, never a renderer-supplied preview URL.
export async function profileImage(value: string): Promise<string> {
  if (thumbnail(value)) return value
  if (!publicPicture(value)) throw new Error('INVALID_AVATAR')
  const url = new URL(value)
  if (url.port) throw new Error('INVALID_AVATAR')
  const { address } = await lookup(url.hostname, { family: 4 })
  if (!avatarAddress(address)) throw new Error('INVALID_AVATAR')
  return new Promise((resolve, reject) => {
    get(url, { agent: false, family: 4, signal: AbortSignal.timeout(8000),
      lookup: (_name, _options, done) => done(null, address, 4) }, response => {
      const type = response.headers['content-type']?.split(';')[0].toLowerCase()
      if (response.statusCode !== 200 || !type || !/^image\/(jpeg|png|webp)$/.test(type)) {
        response.destroy()
        return reject(new Error('INVALID_AVATAR'))
      }
      let length = 0
      const parts: Buffer[] = []
      response.on('error', reject)
      response.on('data', (part: Buffer) => {
        length += part.length
        if (length > 2097152) response.destroy(new Error('INVALID_AVATAR'))
        else parts.push(part)
      })
      response.on('end', () => resolve('data:' + type + ';base64,' + Buffer.concat(parts).toString('base64')))
    }).on('error', reject)
  })
}
