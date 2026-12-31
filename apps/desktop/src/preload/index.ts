import { contextBridge, ipcRenderer } from 'electron'
import type { Desktop, Event } from '../bridge/api'
import type { LoginBridge } from '../bridge/account'

if (!process.contextIsolated || !process.sandboxed) throw new Error('DESKTOP_ISOLATION_REQUIRED')

const invoke = (op: keyof Desktop, ...args: unknown[]) => ipcRenderer.invoke('desktop:' + op, ...args)
const api: Desktop = {
  engineSetup: input=>invoke('engineSetup',input),
  codex: (action, id) => invoke('codex', action, id),
  sharing: (scope, action) => invoke('sharing', scope, action),
  invitation: scope => invoke('invitation', scope),
  windowsUpdate:input=>invoke('windowsUpdate',input),
  language:value=>invoke('language',value),
  ssh:(scope,input)=>invoke('ssh',scope,input),
  preferences: (scope, input) => invoke('preferences', scope, input),
  changeAbility: (key, input) => invoke('changeAbility', key, input),
  localProject: (name,requestId,scope) => invoke('localProject', name,requestId,scope),
  projectDirectory: (input,scope) => invoke('projectDirectory',input,scope),
  dataRoot: input => invoke('dataRoot',input),
  openAssistant: () => invoke('openAssistant'),
  snip: () => invoke('snip'),
  copy: text => invoke('copy', text),
  mute: (id,next) => invoke('mute',id,next),
  completionSound: (id,change) => invoke('completionSound',id,change),
  behavior: value => invoke('behavior',value),
  boot: () => invoke('boot'),
  baseline: () => invoke('baseline'),
  accountPicture: revision => invoke('accountPicture', revision),
  account: action => invoke('account', action),
  logoutImpact: () => invoke('logoutImpact'),
  directory: (scope, refresh) => invoke('directory', scope, refresh),
  selectDevices: (scope, selection) => invoke('selectDevices', scope, selection),
  projectAction: (project,input,scope) => invoke('projectAction',project,input,scope),
  projects: (cursor, scope) => invoke('projects', cursor, scope),
  sessions: (cursor, archived = false, scope) => invoke('sessions', cursor, archived, scope),
  search: (q, cursor, scope) => invoke('search', q, cursor, scope),
  control: (scope, type, cursor) => invoke('control', scope, type, cursor),
  schedule: (scope, request) => invoke('schedule', scope, request),
  automation: (scope, id, beforeRun) => invoke('automation', scope, id, beforeRun),
  automationAction: (scope, request) => invoke('automationAction', scope, request),
  repository: (scope, repository, operation) => invoke('repository', scope, repository, operation),
  inventory: (scope, id) => invoke('inventory', scope, id),
  syncTree: (scope, request) => invoke('syncTree', scope, request),
  resources: (scope, q, status, cursor, filters) => invoke('resources', scope, q, status, cursor, filters),
  resource: (scope, id, pin, before) => invoke('resource', scope, id, pin, before),
  resourceImage: (scope, pin) => invoke('resourceImage', scope, pin),
  exportVersion: (scope, id, version, revision, intent, pin) => invoke('exportVersion', scope, id, version, revision, intent, pin),
  readVersion: (scope, pin, offset, readId) => invoke('readVersion', scope, pin, offset, readId),
  editResource: (scope, input) => invoke('editResource', scope, input),
  addResource: (scope, draft) => invoke('addResource', scope, draft),
  engines: scope => invoke('engines', scope),
  tokenUsage: (days, scope) => invoke('tokenUsage', days, scope),
  health: scope => invoke('health', scope),
  cancelPair: () => invoke('cancelPair'),
  discussionCatalog: (id, scope) => invoke('discussionCatalog', id, scope),
  catalog: (id, provider, scope) => invoke('catalog', id, provider, scope),
  create: (draft, scope) => invoke('create', draft, scope),
  acknowledge: (id, through) => invoke('acknowledge', id, through),
  subscribe: id => invoke('subscribe', id),
  draftState: (id, present) => invoke('draftState', id, present),
  unsubscribe: id => invoke('unsubscribe', id),
  history: (id, anchor, around) => invoke('history', id, anchor, around),
  composer: (id, change) => invoke('composer', id, change),
  recordInteraction: (id, request) => invoke('recordInteraction', id, request),
  command: (id, command) => invoke('command', id, command),
  collaboration: (input,scope) => invoke('collaboration',input,scope),
  messageAction: (id,input) => invoke('messageAction',id,input),
  contextAction: (id,input) => invoke('contextAction',id,input),
  sessionAction: (id, action) => invoke('sessionAction', id, action),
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
  disconnectDevice: scope => invoke('disconnectDevice', scope),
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
