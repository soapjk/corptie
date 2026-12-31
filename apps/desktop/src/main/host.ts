import type { Management } from '../bridge/management'
import type { Catalog, Category, Control, Desktop, Draft, Feed, Hit, Host, Listing, Project, Session, Update } from '../bridge/api'

export type Channel = {
  start(): Promise<Feed>
  snapshot(): Feed
  composer: Desktop['composer']
  recordInteraction: Desktop['recordInteraction']
  command: Desktop['command']
  media: Desktop['media']
  close(): void
}
export interface Source extends Pick<Desktop, 'history' | 'quick' | 'receipt' | 'changeSession' | 'inspect' | 'files' | 'usage' | 'abilities'> {
  // The IPC layer resolves the device before calling its source.
  control(category: Category, cursor: string | null): Promise<Listing<Control>>
  projects(cursor: string | null): Promise<Listing<Project>>
  sessions(cursor: string | null, archived?: boolean): Promise<Listing<Session>>
  search(q: string, cursor: string | null): Promise<Listing<Hit>>
  catalog(project: string | null, provider?: string): Promise<Catalog>
  create(input: Draft): ReturnType<Desktop['create']>
  management: Management
  host: Host
  open(id: string, emit: (value: Update) => void): Channel
  close(): void
}
export function sessionPath(id: string) { return 'sessions/' + encodeURIComponent(id) + '/' }
