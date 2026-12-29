import { contextBridge, ipcRenderer } from 'electron'
import type { Desktop, Event } from '../bridge/api'
import type { LoginBridge } from '../bridge/account'

if (!process.contextIsolated || !process.sandboxed) throw new Error('DESKTOP_ISOLATION_REQUIRED')

const invoke = (op: keyof Desktop, ...args: unknown[]) => ipcRenderer.invoke('desktop:' + op, ...args)
const api: Desktop = {
  codex: (action, id) => invoke('codex', action, id),
  sharing: (scope, action, peerIDs) => invoke('sharing', scope, action, peerIDs),
  invitation: scope => invoke('invitation', scope),
  preferences: (scope, input) => invoke('preferences', scope, input),
  changeAbility: (key, input) => invoke('changeAbility', key, input),
  localProject: name => invoke('localProject', name),
  copy: text => invoke('copy', text),
  boot: () => invoke('boot'),
  accountPicture: revision => invoke('accountPicture', revision),
  account: action => invoke('account', action),
  directory: (scope, refresh) => invoke('directory', scope, refresh),
  selectDevices: (scope, selection) => invoke('selectDevices', scope, selection),
  projects: (cursor, scope) => invoke('projects', cursor, scope),
  sessions: (cursor, archived = false, scope) => invoke('sessions', cursor, archived, scope),
  search: (q, cursor, scope) => invoke('search', q, cursor, scope),
  control: (scope, type, cursor) => invoke('control', scope, type, cursor),
  schedule: (scope, request) => invoke('schedule', scope, request),
  automation: (scope, id) => invoke('automation', scope, id),
  automationAction: (scope, request) => invoke('automationAction', scope, request),
  inventory: (scope, id) => invoke('inventory', scope, id),
  syncTree: (scope, request) => invoke('syncTree', scope, request),
  resources: (scope, q, status, cursor) => invoke('resources', scope, q, status, cursor),
  resource: (scope, id) => invoke('resource', scope, id),
  exportVersion: (scope, id, version, revision, intent) => invoke('exportVersion', scope, id, version, revision, intent),
  readVersion: (scope, pin, offset, readId) => invoke('readVersion', scope, pin, offset, readId),
  editResource: (scope, input) => invoke('editResource', scope, input),
  addResource: (scope, draft) => invoke('addResource', scope, draft),
  engines: scope => invoke('engines', scope),
  tokenUsage: (days, scope) => invoke('tokenUsage', days, scope),
  health: scope => invoke('health', scope),
  cancelPair: () => invoke('cancelPair'),
  catalog: (id, provider, scope) => invoke('catalog', id, provider, scope),
  create: (draft, scope) => invoke('create', draft, scope),
  acknowledge: (id, through) => invoke('acknowledge', id, through),
  subscribe: id => invoke('subscribe', id),
  unsubscribe: id => invoke('unsubscribe', id),
  history: (id, anchor, around) => invoke('history', id, anchor, around),
  composer: (id, change) => invoke('composer', id, change),
  recordInteraction: (id, request) => invoke('recordInteraction', id, request),
  command: (id, command) => invoke('command', id, command),
  changeSession: (id, change) => invoke('changeSession', id, change),
  inspect: id => invoke('inspect', id),
  folder: (id, input) => invoke('folder', id, input),
  sessionFile: (id, input) => invoke('sessionFile', id, input),
  files: (id, offset) => invoke('files', id, offset),
  usage: id => invoke('usage', id),
  abilities: id => invoke('abilities', id),
  prepareVoice: id => invoke('prepareVoice', id),
  media: (id, item, kind, index) => invoke('media', id, item, kind, index),
  receipt: (id, requestId) => invoke('receipt', id, requestId),
  quick: id => invoke('quick', id),
  floatingState: (id, action) => invoke('floatingState', id, action),
  float: (id, title, project) => invoke('float', id, title, project),
  windowAction: action => invoke('windowAction', action),
  pair: () => invoke('pair'),
  connect: () => invoke('connect'),
  disconnect: () => invoke('disconnect'),
  theme: value => invoke('theme', value),
  onEvent(callback) {
    const listener = (_: Electron.IpcRendererEvent, event: Event) => callback(event)
    ipcRenderer.on('desktop:event', listener)
    return () => { ipcRenderer.removeListener('desktop:event', listener) }
  }
}
if (process.isMainFrame && (location.pathname === '/login' || location.pathname === '/recover')) {
  const login: LoginBridge = { submit: action => ipcRenderer.invoke('desktop:cloud-login', action) }
  contextBridge.exposeInMainWorld('cloudLogin', login)
} else if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktop', api)
}
