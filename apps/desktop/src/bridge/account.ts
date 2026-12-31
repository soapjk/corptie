export type AccountDevice = {
  id: string
  deviceIcon?: string
  displayName: string
  kind: string
  relay?: {host?: string; client?: string[]}
  formFactor?: string
  createdAt?: string
  lastSeenAt: string
}
export type ProfileEdit = { name: string; picture: string }
export type LogoutImpact = { affected: number; draftRevision: string }
export type AccountAction =
  | { op: 'restore' | 'login' }
  | { op: 'recover'; revision: string }
  | { op: 'logout'; revision: string; draftRevision: string }
  | { op: 'edit'; revision: string; edit: ProfileEdit }
  | { op: 'revoke'; revision: string; id: string }
export type Account = {
  revision: string
  profile?: ProfileEdit & { email: string; verified?: boolean; createdAt?: string }
  devices: AccountDevice[]
  issue?: 'updateClient' | 'updateCloud' | 'offline' | 'expired' | 'restricted' | 'directory' | 'unconfirmed' | 'logout' | 'clear'
}

export type LoginAction =
  | { op: 'login'; email: string; password: string }
  | { op: 'register'; name: string; email: string; password: string }
  | { op: 'recover' | 'resend'; email: string }

export type LoginResult = 'updateClient' | 'updateCloud' | 'signedIn' | 'verificationSent' | 'resetSent' | 'invalidCredentials'
  | 'unverified' | 'registrationClosed' | 'invalidFields' | 'rateLimited' | 'offline' | 'unavailable' | 'busy'

export interface LoginBridge {
  submit(action: LoginAction): Promise<LoginResult>
}
