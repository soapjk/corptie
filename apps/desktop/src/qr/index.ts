import { parentPort, workerData } from 'node:worker_threads'
import scan from 'jsqr'

// One short-lived worker per user-selected screenshot. Never send either
// the bitmap or decoded pairing secret to a BrowserWindow.
const { pixels, width, height } = workerData
const rgba = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
// The Windows bitmap returned by nativeImage uses little-endian BGRA.
for (let offset = 0; offset < rgba.length; offset += 4) {
  const blue = rgba[offset]
  rgba[offset] = rgba[offset + 2]
  rgba[offset + 2] = blue
}
parentPort!.postMessage(scan(rgba, width, height)?.data ?? null)
