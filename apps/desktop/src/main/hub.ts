import type { Feed, Update } from '../bridge/api'
import type { Channel, Source } from './host'

type Entry = { channel: Channel; readers: Set<number>; ready: Promise<Feed> }
// Each renderer displays one active thread. The last reader owns teardown.
export class Hub {
  private slots = new Map<string, Entry>()
  constructor(readonly source: Source, private deliver: (to: number, value: Update) => void) {}
  get subscriptions() { return this.slots.size }
  async watch(reader: number, id: string) {
    this.release(reader, id)
    let entry = this.slots.get(id)
    if (!entry) {
      const readers = new Set<number>()
      const channel = this.source.open(id, value => {
        for (const target of readers) this.deliver(target, value)
      })
      entry = { channel, readers, ready: channel.start() }
      this.slots.set(id, entry)
    }
    entry.readers.add(reader)
    try {
      await entry.ready
      if (this.slots.get(id) !== entry || !entry.readers.has(reader)) throw new Error('TARGET_CHANGED')
      return entry.channel.snapshot()
    } catch (err) {
      if (this.slots.get(id) === entry) this.drop(id, entry, reader)
      throw err
    }
  }
  private drop(id: string, entry: Entry, reader: number) {
    entry.readers.delete(reader)
    if (!entry.readers.size) {
      this.slots.delete(id)
      entry.channel.close()
    }
  }
  release(reader: number, keep?: string) {
    for (const [id, entry] of this.slots) if (id !== keep) this.drop(id, entry, reader)
  }
  unwatch(reader: number, id: string) {
    const entry = this.slots.get(id)
    if (entry) this.drop(id, entry, reader)
  }
  channel(reader: number, id: string) {
    const entry = this.slots.get(id)
    if (!entry?.readers.has(reader)) throw new Error('TARGET_CHANGED')
    return entry.channel
  }
  releaseAll() {
    for (const slot of this.slots.values()) {
      slot.readers.clear()
      slot.channel.close()
    }
    this.slots.clear()
  }
  close() {
    this.releaseAll()
    this.source.close()
  }
}
