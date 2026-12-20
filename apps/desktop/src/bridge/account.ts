export type AccountDevice = {
  id: string
  deviceIcon?: string
  displayName: string
  kind: 'mac' | 'mobile'
  lastSeenAt: string
}
export type ProfileEdit = { name: string; picture: string }
export type AccountAction =
  | { op: 'restore' | 'login' }
  | { op: 'logout'; revision: string }
  | { op: 'edit'; revision: string; edit: ProfileEdit }
  | { op: 'revoke'; revision: string; id: string }
export type Account = {
  revision: string
  profile?: ProfileEdit & { email: string; verified: boolean }
  devices: AccountDevice[]
  issue?: 'offline' | 'expired' | 'restricted' | 'directory' | 'unconfirmed' | 'logout' | 'clear'
}
