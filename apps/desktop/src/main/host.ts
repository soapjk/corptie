import type { Management } from '../bridge/management'
import type { Desktop, Feed, Host, Update } from '../bridge/api'

export type Channel = {
  start(): Promise<Feed>
  snapshot(): Feed
  composer: Desktop['composer']
  command: Desktop['command']
  media: Desktop['media']
  close(): void
}
export interface Source extends Pick<Desktop, 'projects' | 'sessions' | 'control' | 'catalog' | 'search' | 'create' | 'history' | 'quick' | 'receipt' | 'changeSession' | 'inspect' | 'files' | 'usage' | 'abilities' | 'initialPermissions'> {
  management: Management
  host: Host
  open(id: string, emit: (value: Update) => void): Channel
  close(): void
}
export function sessionPath(id: string) { return 'sessions/' + encodeURIComponent(id) + '/' }
