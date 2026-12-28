import { z } from 'zod'
import type { LoginAction, LoginResult } from '../bridge/account'
import { checkCloudUpdate, cloudOrigin, cloudUpdateIssue } from './account'

const email = z.string().trim().min(3).max(320).regex(/^[^\s@]+@[^\s@]+$/)
const password = z.string().min(1).max(128)
const action = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('login'), email, password }),
  z.strictObject({ op: z.literal('register'), name: z.string().trim().min(1).max(100), email, password: password.min(8) }),
  z.strictObject({ op: z.literal('recover'), email }),
  z.strictObject({ op: z.literal('resend'), email })
])

// Renderer data may select an operation, never an address, a redirect or a cookie jar.
export async function submitLogin(input: LoginAction, recoveryOnly: boolean,
  send: (url: string, init: RequestInit) => Promise<Response>): Promise<LoginResult> {
  const parsed = action.safeParse(input)
  if (!parsed.success || (recoveryOnly && parsed.data.op !== 'recover')) return 'invalidFields'
  const { op, ...fields } = parsed.data
  const path = { login: 'sign-in/email', register: 'sign-up/email',
    recover: 'request-password-reset', resend: 'send-verification-email' }[op]
  const destination = op === 'recover' ? { redirectTo: cloudOrigin + '/auth/reset-password' }
    : op === 'login' ? {} : { callbackURL: cloudOrigin + '/auth/verified' }
  try {
    const response = await send(cloudOrigin + '/api/auth/' + path, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { Origin: cloudOrigin, Accept: 'application/json', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000), body: JSON.stringify({ ...fields, ...destination })
    })
    if (response.status === 429) return 'rateLimited'
    const reply = await response.json().catch(() => null)
    if (!response.ok) {
      checkCloudUpdate(response.status, reply)
      switch (reply?.code) {
        case 'EMAIL_NOT_VERIFIED': return 'unverified'
        case 'INVALID_EMAIL_OR_PASSWORD': case 'INVALID_PASSWORD': return 'invalidCredentials'
        case 'SIGN_UP_DISABLED': case 'EMAIL_PASSWORD_SIGN_UP_DISABLED': return 'registrationClosed'
        case 'INVALID_EMAIL': case 'PASSWORD_TOO_SHORT': case 'PASSWORD_TOO_LONG': return 'invalidFields'
        default: return 'unavailable'
      }
    }
    if (op === 'login') return reply?.signedIn === true ? 'signedIn' : 'unavailable'
    if (op === 'register') {
      if (typeof reply?.user?.id !== 'string' || !reply.user.id) return 'unavailable'
      return 'verificationSent'
    }
    if (reply?.status !== true) return 'unavailable'
    return op === 'recover' ? 'resetSent' : 'verificationSent'
  } catch (error) { return cloudUpdateIssue(error) ?? 'offline' }
}
