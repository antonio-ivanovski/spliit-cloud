import { randomUUID } from 'node:crypto'

import { cimd } from '@better-auth/cimd'
import { fetchClientMetadataResource } from '@better-auth/cimd/node'
import { oauthProvider } from '@better-auth/oauth-provider'
import { getAuthenticatorName, passkey } from '@better-auth/passkey'
import { betterAuth } from 'better-auth'
import { prismaAdapter } from 'better-auth/adapters/prisma'
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
  isAPIError,
} from 'better-auth/api'
import {
  jwt,
  lastLoginMethod,
  magicLink,
  openAPI,
  type Jwk,
  type JwtOptions,
} from 'better-auth/plugins'
import { anonymous } from 'better-auth/plugins/anonymous'
import { genericOAuth } from 'better-auth/plugins/generic-oauth'

import { prisma, type User } from '@spliit/db'
import { isStrongPassword } from '@spliit/domain/password'

import { autoAcceptPendingFriendInvitationsForAccount } from '../api/friends'
import {
  env,
  getConfiguredOidcProvider,
  isEmailAuthEnabled,
  isPasskeyAuthEnabled,
  webOrigins,
} from '../env'
import {
  buildProviderPlaceholderEmail,
  isPlaceholderEmail,
} from '../invitations'
import { sendEmail } from '../mail/send'
import {
  renderMagicLinkEmail,
  renderPasswordChangedNoticeEmail,
  renderPasswordRecoveryEmail,
  renderVerificationEmail,
} from '../mail/templates'
import {
  FixedWindowLimiter,
  logRateLimitExceeded,
  resolveClientIp,
} from '../rate-limit'
import { invalidateAccountCache } from './account-cache'
import { anonymousRecovery } from './anonymous-recovery'
import { emailChange } from './email-change'
import { enforceAuthEmailRecipientLimit } from './email-rate-limit'
import { agentAuthMetadataExtension } from './oauth-agent-auth'
import { bindLegacyRefreshTokenResource } from './oauth-refresh-compat'
import { applyNativeApplicationTypeForLoopbackRegistration } from './oauth-registration'
import {
  finalizeOAuthTokenExchange,
  prepareOAuthAuthorization,
  prepareOAuthConsent,
  prepareOAuthTokenExchange,
  rearmOAuthClientAfterConsent,
  stampOAuthAuthorizationCodeValue,
  tagOAuthCodeAfterAuthorization,
} from './oauth-revocation-barrier'
import { passwordSet } from './password-set'
import { ALL_SCOPES, DEFAULT_CLIENT_SCOPES } from './scopes'
import { SESSION_FRESH_AGE_SECONDS } from './session-policy'
import {
  assertCanCreateAccount,
  captureOAuthSignupInvite,
  enforceSignupGate,
} from './signup-gate'
import { getApiBaseUrl, getPasskeyRpID, oauthAudiences } from './urls'

const oidcProvider = getConfiguredOidcProvider()
const emailAuthEnabled = isEmailAuthEnabled()
const passkeyAuthEnabled = isPasskeyAuthEnabled()

export const EMAIL_AUTH_DISABLED = 'EMAIL_AUTH_DISABLED'

// Entry points that create or complete an email-based session. Blocked when
// ENABLE_EMAIL_AUTH=false so existing email accounts cannot sign in either
// (SSO-only mode). `/verify-email` is included because
// `autoSignInAfterVerification` turns verification into a session. Magic-link
// routes are not listed: omitting the plugin below unmounts them (404).
// OAuth/social, anonymous, and session-based flows are unaffected.
// Password set/change and email change for signed-in SSO users stay enabled.
const EMAIL_AUTH_DISABLED_PATHS = new Set([
  '/sign-in/email',
  '/sign-up/email',
  '/request-password-reset',
  '/reset-password',
  '/send-verification-email',
  '/verify-email',
])

export function throwEmailAuthDisabled(): never {
  throw new APIError('FORBIDDEN', {
    message:
      'Sign-in with email is disabled on this instance. Use single sign-on instead.',
    code: EMAIL_AUTH_DISABLED,
  })
}

const anonymousSignupLimitPerHour =
  env.ANONYMOUS_SIGNUP_RATE_LIMIT_PER_HOUR ?? 10
const anonymousSignupLimiter = new FixedWindowLimiter({
  limit: Math.max(anonymousSignupLimitPerHour, 1),
  windowMs: 60 * 60 * 1000,
})

const changePasswordLimiter = new FixedWindowLimiter({
  limit: 10,
  windowMs: 60 * 60 * 1000,
})

const authMethodLabels: Record<string, string> = {
  credential: 'email and password',
  google: 'Google',
  github: 'GitHub',
  twitter: 'X',
  'magic-link': 'email sign-in link',
  ...(oidcProvider ? { [oidcProvider.id]: oidcProvider.name } : {}),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function getAuthMethodLabels(userId: string) {
  const identities = await prisma.account.findMany({
    where: { userId },
    select: { providerId: true },
    orderBy: { createdAt: 'asc' },
  })

  return Array.from(
    new Set(
      identities.map(
        (identity) =>
          authMethodLabels[identity.providerId] ?? identity.providerId,
      ),
    ),
  )
}

function buildPasswordRecoveryEmail(opts: {
  resetUrl: string
  methodLabels: string[]
}) {
  return renderPasswordRecoveryEmail(opts)
}

const beforeAuthMiddleware = createAuthMiddleware(async (ctx) => {
  if (!emailAuthEnabled && EMAIL_AUTH_DISABLED_PATHS.has(ctx.path)) {
    throwEmailAuthDisabled()
  }
  if (ctx.path === '/oauth2/token') {
    await prepareOAuthTokenExchange(ctx.request, ctx.body)
    await bindLegacyRefreshTokenResource(ctx.body)
  }
  if (ctx.path === '/oauth2/consent') {
    prepareOAuthConsent(ctx.request)
    await captureOAuthConsentStart(ctx)
  }

  if (ctx.path === '/oauth2/authorize') {
    const authorizationParams =
      ctx.method === 'POST' && isRecord(ctx.body) ? ctx.body : ctx.query
    if (isRecord(authorizationParams)) {
      if (authorizationParams.resource == null) {
        authorizationParams.resource = getApiBaseUrl()
      }
      await defaultOAuthAuthorizationScope(authorizationParams)
    }
    await captureOAuthAuthorizationStart(ctx, authorizationParams)
  }

  if (ctx.path === '/oauth2/register' && isRecord(ctx.body)) {
    applyNativeApplicationTypeForLoopbackRegistration(ctx.body)
  }

  if (ctx.path === '/sign-in/anonymous') {
    if (!env.ENABLE_ANONYMOUS_AUTH) {
      throw new APIError('FORBIDDEN', {
        message: 'Anonymous account creation is disabled.',
        code: 'ANONYMOUS_SIGNUP_DISABLED',
      })
    }
    await assertCanCreateAccount({ context: ctx, anonymous: true })
    const current = await getSessionFromCtx(ctx, { disableRefresh: true })
    if (current) {
      throw new APIError('CONFLICT', {
        message: 'Sign out before creating an anonymous account.',
        code: 'ANONYMOUS_SIGNUP_ACCOUNT_CONFLICT',
      })
    }
    const ip = resolveClientIp(ctx.headers ?? new Headers(), {
      trustProxy: env.TRUST_PROXY,
    })
    // 0 disables the brake (local iteration / e2e); otherwise enforce the
    // configured per-IP hourly budget.
    if (anonymousSignupLimitPerHour > 0) {
      const decision = anonymousSignupLimiter.hit(ip)
      if (!decision.allowed) {
        logRateLimitExceeded({
          policy: 'anonymous-signup',
          identity: ip,
          retryAfterSeconds: decision.retryAfterSeconds,
          path: ctx.path,
        })
        throw new APIError(
          'TOO_MANY_REQUESTS',
          {
            message: 'Too many anonymous accounts. Please try again later.',
            code: 'ANONYMOUS_SIGNUP_RATE_LIMITED',
          },
          { 'Retry-After': String(decision.retryAfterSeconds) },
        )
      }
    }
  }

  const password =
    ctx.path === '/sign-up/email'
      ? ctx.body?.password
      : ctx.path === '/reset-password' ||
          ctx.path === '/change-password' ||
          ctx.path === '/password/set'
        ? ctx.body?.newPassword
        : undefined

  if (ctx.path === '/change-password') {
    const session = await getSessionFromCtx(ctx, { disableRefresh: true })
    const accountId =
      session?.user && typeof session.user.id === 'string'
        ? session.user.id
        : null
    if (accountId) {
      const ip = resolveClientIp(ctx.headers ?? new Headers(), {
        trustProxy: env.TRUST_PROXY,
      })
      const decision = changePasswordLimiter.hit(`${accountId}:${ip}`)
      if (!decision.allowed) {
        logRateLimitExceeded({
          policy: 'password-change',
          identity: accountId,
          retryAfterSeconds: decision.retryAfterSeconds,
          path: ctx.path,
        })
        throw new APIError(
          'TOO_MANY_REQUESTS',
          {
            message: 'Too many attempts. Please try again later.',
            code: 'PASSWORD_RATE_LIMITED',
          },
          { 'Retry-After': String(decision.retryAfterSeconds) },
        )
      }
    }
    // Force revocation so the “other sessions have been signed out” notice is accurate
    // even for raw API callers that omit the field. The web client already sends true.
    if (isRecord(ctx.body)) {
      ctx.body.revokeOtherSessions = true
    }
  }

  if (typeof password === 'string' && !isStrongPassword(password)) {
    throw new APIError('BAD_REQUEST', {
      message:
        'Password must be at least 8 characters and include uppercase, lowercase, number, and symbol.',
      code: 'PASSWORD_POLICY_NOT_MET',
    })
  }

  await captureOAuthSignupInvite(ctx)
  await enforceSignupGate(ctx)
})

/**
 * What a client may request is separate from what the user has authorized.
 * Registrations stay broad (the provider persists the union of default and
 * allowed scopes as the capability set), so an explicit `scope` naming a manage
 * or delete scope reaches fresh consent instead of failing with `invalid_scope`
 * before it. An omitted `scope` still defaults to the read-only set here, so an
 * underspecified authorization can never widen silently into the step-up flow.
 */
async function defaultOAuthAuthorizationScope(
  authorizationParams: Record<string, unknown>,
): Promise<void> {
  const rawScope = authorizationParams.scope
  const requested =
    typeof rawScope === 'string' ? rawScope.split(' ').filter(Boolean) : []
  // An omitted `scope` still defaults to the read-only set here, so an
  // underspecified authorization can never widen silently into the step-up
  // flow. The default participates in capability widening below exactly like
  // an explicit request: clients registered while narrowing was in force keep
  // a narrow stored capability set that would otherwise reject even the
  // default read scopes with `invalid_scope`.
  const effective =
    requested.length === 0 ? [...DEFAULT_CLIENT_SCOPES] : requested
  if (requested.length === 0) {
    authorizationParams.scope = effective.join(' ')
  }
  // Clients registered while narrowing was in force keep a narrow stored
  // capability set that would still reject a step-up with `invalid_scope`.
  // Widen the stored set towards the supported scopes so the same client
  // can request more through fresh consent. Unknown scopes are left for
  // the provider to reject.
  const clientId = authorizationParams.client_id
  if (typeof clientId !== 'string' || clientId.length === 0) return
  const supportable = effective.filter((scope) =>
    (ALL_SCOPES as readonly string[]).includes(scope),
  )
  if (supportable.length === 0) return
  try {
    const client = await prisma.oauthClient.findUnique({
      where: { clientId },
      select: { scopes: true },
    })
    if (!client) return
    const missing = supportable.filter(
      (scope) => !client.scopes.includes(scope),
    )
    if (missing.length === 0) return
    await prisma.oauthClient.update({
      where: { clientId },
      data: { scopes: [...new Set([...client.scopes, ...missing])] },
    })
  } catch (error) {
    // Widening is best-effort: if it fails, the provider validates against
    // the stored set as before. A failed widening can only produce
    // `invalid_scope`, never over-granting, so the authorization keeps its
    // old shape instead of failing the whole request.
    console.warn('[oauth] failed to widen client scopes for step-up:', error)
  }
}

async function resolveOAuthSessionAccountId(ctx: {
  context?: { session?: { user?: { id?: unknown } } | null }
}): Promise<string | null> {
  try {
    const session = await getSessionFromCtx(
      ctx as Parameters<typeof getSessionFromCtx>[0],
      { disableRefresh: true },
    )
    const id = (session as { user?: { id?: unknown } } | null)?.user?.id
    return typeof id === 'string' ? id : null
  } catch {
    return null
  }
}

/** Remember the active generation when an authorization starts. */
async function captureOAuthAuthorizationStart(
  ctx: Parameters<typeof resolveOAuthSessionAccountId>[0],
  authorizationParams: unknown,
): Promise<void> {
  const request = (ctx as { request?: Request }).request
  if (!request || !isRecord(authorizationParams)) return
  const clientId = authorizationParams.client_id
  if (typeof clientId !== 'string' || clientId.length === 0) return
  const accountId = await resolveOAuthSessionAccountId(ctx)
  // Without a session the provider redirects to login and mints no code;
  // the authorize request after sign-in captures its own boundary.
  if (!accountId) return
  await prepareOAuthAuthorization(request, accountId, clientId)
}

/** Remember the active generation when a consent approval starts. */
async function captureOAuthConsentStart(
  ctx: Parameters<typeof resolveOAuthSessionAccountId>[0] & {
    body?: unknown
  },
): Promise<void> {
  const request = (ctx as { request?: Request }).request
  const body = (ctx as { body?: unknown }).body
  if (!request || !isRecord(body)) return
  const oauthQuery =
    typeof body.oauth_query === 'string' ? body.oauth_query : null
  if (!oauthQuery) return
  let clientId: string | null = null
  try {
    clientId = new URLSearchParams(oauthQuery).get('client_id')
  } catch {
    return
  }
  if (!clientId) return
  const accountId = await resolveOAuthSessionAccountId(ctx)
  if (!accountId) return
  await prepareOAuthAuthorization(request, accountId, clientId)
}

// Integration and unit tests share the local PostgreSQL database with the
// already-running development API. Persisting test signing keys there would
// replace or conflict with keys encrypted by the development secret. Keep test
// JWKS process-local while development and production continue using Better
// Auth's default database-backed adapter.
const testJwks: Jwk[] = []
const testJwtAdapter: JwtOptions['adapter'] | undefined =
  env.NODE_ENV === 'test'
    ? {
        async getJwks() {
          return [...testJwks]
        },
        async createJwk(data) {
          const key: Jwk = { ...data, id: randomUUID() }
          testJwks.push(key)
          return key
        },
      }
    : undefined

type OAuthToken = {
  accessToken?: string
}

type GitHubProfile = {
  id: number | string
  login?: string | null
  name?: string | null
  email?: string | null
  avatar_url?: string | null
}

type GitHubEmail = {
  email: string
  primary: boolean
  verified: boolean
  visibility: 'public' | 'private' | null
}

async function fetchGitHubJson<T>(url: string, accessToken: string) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'spliit-cloud',
    },
  })
  if (!response.ok) return null
  return (await response.json()) as T
}

/**
 * Resolve the Spliit Cloud user for a GitHub OAuth sign-in. Prefers a verified
 * email from GitHub's `/user/emails` endpoint; falls back to a synthetic
 * placeholder email (`<id>@github.placeholder.local`) when the user has no
 * verified email on file (private email, missing `user:email` scope). The
 * synthetic path is what enables "email-less accounts" — the user gets a
 * complete account and can use the app, but email-only features (magic-link
 * sign-in, password reset, notifications) skip them because the email is a
 * placeholder.
 */
export async function getVerifiedGitHubUserInfo(token: OAuthToken) {
  if (!token.accessToken) return null

  const profile = await fetchGitHubJson<GitHubProfile>(
    'https://api.github.com/user',
    token.accessToken,
  )
  if (!profile) return null

  const emails = await fetchGitHubJson<GitHubEmail[]>(
    'https://api.github.com/user/emails',
    token.accessToken,
  )

  const verifiedEmail =
    emails?.find((email) => email.primary && email.verified) ??
    emails?.find((email) => email.verified)

  const profileId = String(profile.id)
  const displayName = profile.name || profile.login || ''
  const image = profile.avatar_url ?? undefined

  if (verifiedEmail) {
    return {
      user: {
        name: displayName,
        email: verifiedEmail.email,
        image,
        emailVerified: true,
      },
      data: {
        ...profile,
        email: verifiedEmail.email,
      },
    }
  }

  // No verified email on GitHub. Synthesize a placeholder so the user
  // can still sign in. `emailVerified: false` keeps magic-link sign-in
  // and password recovery off the table for these accounts (they have
  // no real address to send to) and `isPlaceholderEmail(...)` is the
  // application-side marker to skip email-only features.
  return {
    user: {
      name: displayName,
      email: buildProviderPlaceholderEmail('github', profileId),
      image,
      emailVerified: false,
    },
    data: {
      ...profile,
      email: null,
      isPlaceholderEmail: true,
    },
  }
}

type TwitterProfile = {
  data?: {
    id?: string
    name?: string | null
    username?: string | null
    profile_image_url?: string | null
    confirmed_email?: string | null
  }
}

const TWITTER_PROFILE_FETCH_TIMEOUT_MS = 8_000

async function fetchTwitterJson<T>(url: string, accessToken: string) {
  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(TWITTER_PROFILE_FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return null
    return (await response.json()) as T
  } catch {
    return null
  }
}

/**
 * Resolve the Spliit Cloud user for an X (Twitter) OAuth sign-in. Prefers the
 * confirmed email from X API v2 (`user.fields=confirmed_email`); falls back to
 * a synthetic placeholder (`<id>@twitter.placeholder.local`) when the user has
 * no confirmed email. Better Auth's default uses the X username as the email in
 * that case, which is not a real address and would break account linking and
 * email-only features.
 */
export async function getVerifiedTwitterUserInfo(token: OAuthToken) {
  if (!token.accessToken) return null

  const profile = await fetchTwitterJson<TwitterProfile>(
    'https://api.x.com/2/users/me?user.fields=profile_image_url,confirmed_email',
    token.accessToken,
  )
  const data = profile?.data
  if (!data?.id) return null

  const profileId = String(data.id)
  const displayName = data.name || data.username || ''
  const image = data.profile_image_url ?? undefined
  const confirmedEmail = data.confirmed_email?.trim()

  if (confirmedEmail) {
    return {
      user: {
        name: displayName,
        email: confirmedEmail,
        image,
        emailVerified: true,
      },
      data: {
        data: {
          ...data,
          email: confirmedEmail,
        },
      },
    }
  }

  return {
    user: {
      name: displayName,
      email: buildProviderPlaceholderEmail('twitter', profileId),
      image,
      emailVerified: false,
    },
    data: {
      data: {
        ...data,
        email: null,
      },
      isPlaceholderEmail: true,
    },
  }
}

/**
 * Spliit Cloud authentication is built on better-auth using its official schema
 * (User, Session, Account for provider identity records, Verification for
 * magic-link/email tokens). Physical table names are pinned with @@map
 * ("Account" for users, "AuthIdentity" for identities), so no data migration
 * was needed; see packages/db/prisma/schema.prisma.
 *
 * Email identity merging: better-auth links a new OAuth/magic-link sign-in to
 * the existing user when the verified email matches. We rely on the library's
 * `accountLinking` behaviour for that.
 */
export const auth = betterAuth({
  appName: 'Spliit Cloud',
  baseURL: getApiBaseUrl(),
  // The Hono mount point is `/auth/*`; tell better-auth so its internal
  // router strips the prefix when matching request paths. Without this,
  // basePath defaults to `/api/auth` and every endpoint (sign-in, callback,
  // social, session, …) returns 404.
  basePath: '/auth',
  // OAuth Provider mode exposes `/oauth2/token`; Better Auth's standalone JWT
  // token endpoint is redundant and must not be advertised or callable.
  // The provider's native delete-consent route only removes the consent row
  // and leaves refresh tokens alive. Account settings uses the transactional
  // Spliit Cloud revocation path instead, so keep the unsafe shortcut unreachable.
  disabledPaths: ['/token', '/oauth2/delete-consent'],
  secret: env.BETTER_AUTH_SECRET ?? 'spliit-dev-secret-change-me',
  // CORS already allows every configured WEB_ORIGINS entry; pass the full
  // list to better-auth so its trusted-origin check agrees. With only the
  // first entry here, sign-in from any additional origin would pass CORS
  // and then be rejected by better-auth.
  trustedOrigins: webOrigins,

  // Better Auth's built-in limiter is keyed by client IP. Without a trusted
  // proxy there is no safe per-client IP identity, so enabling it would put
  // every caller into one replica-wide bucket. The recipient-based email
  // limiter above remains active in either mode.
  rateLimit: {
    enabled: env.TRUST_PROXY,
  },

  database: prismaAdapter(prisma, {
    provider: 'postgresql',
  }),

  // Prisma models use better-auth's official names (User, Session, Account,
  // Verification), so no modelName overrides are needed.
  session: {
    // 180-day (6 months) rolling sessions; better-auth handles refresh/sliding expiry.
    expiresIn: 60 * 60 * 24 * 180,
    updateAge: 60 * 60 * 24,
    // 30-day freshness window for passkey enrollment, OAuth unlink, and
    // session listing (measured against session creation, which never
    // slides). See session-policy.ts.
    freshAge: SESSION_FRESH_AGE_SECONDS,
    cookieCache: {
      enabled: true,
      // Profile writes explicitly refresh the session cookie snapshot.
      maxAge: 60 * 5,
    },
  },
  account: {
    accountLinking: {
      enabled: true,
      // Generic OIDC is operator-configured and may report unverified
      // emails. Better Auth implicit-links a trusted provider even when
      // `emailVerified` is false, which would let a matching address take
      // over an existing account. Google, GitHub, and X stay trusted; OIDC
      // still links when the IdP marks the email verified.
      trustedProviders: [
        'google',
        'github',
        'twitter',
        'credential',
        'magic-link',
      ],
    },
  },
  hooks: {
    before: beforeAuthMiddleware,
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/oauth2/token') {
        const revoked = await finalizeOAuthTokenExchange(
          ctx.request,
          ctx.context.returned,
        )
        if (revoked) return revoked
      }
      if (ctx.path === '/oauth2/authorize') {
        await tagOAuthCodeAfterAuthorization(
          ctx.request,
          ctx.context.returned,
        ).catch((error) => {
          console.warn('[oauth] failed to tag authorization code:', error)
        })
      }
      if (ctx.path === '/oauth2/consent') {
        await rearmOAuthClientAfterConsent(ctx.request, ctx.context.returned)
      }
      if (ctx.path !== '/change-password') return
      let data: unknown = ctx.context.returned
      if (data instanceof Response) {
        if (data.status !== 200) return
        try {
          data = await data.clone().json()
        } catch {
          return
        }
      }
      if (isAPIError(data)) return
      if (
        !data ||
        typeof data !== 'object' ||
        !('user' in (data as Record<string, unknown>))
      )
        return
      const returnedUser = (data as { user?: { email?: string } }).user
      // Prefer returned user email (canonical after write); fall back to session
      const sessionEmail =
        returnedUser?.email ??
        (ctx.context.session?.user as { email?: string } | undefined)?.email
      if (!sessionEmail || isPlaceholderEmail(sessionEmail)) return
      try {
        const rendered = await renderPasswordChangedNoticeEmail()
        await sendEmail({ to: sessionEmail, ...rendered })
      } catch (err) {
        console.warn(
          `[password-change] failed to send notice to ${sessionEmail}:`,
          err,
        )
      }
    }),
  },

  // Reconcile pending friend-ledger invitations that target this
  // account's email immediately after the account row is created.
  // This is a one-time initialization — the hook fires on sign-up
  // (email/password, magic link, OAuth) and on programmatic account
  // creation. The function is idempotent: subsequent calls are no-ops
  // because all matching invitations are already flipped to ACCEPTED.
  databaseHooks: {
    user: {
      create: {
        before: async (user, context) => {
          await assertCanCreateAccount({
            email: user.email,
            context,
            anonymous: user.isAnonymous === true,
          })
          if (user.isAnonymous) {
            return { data: { ...user, name: user.email } }
          }
        },
        after: async (user) => {
          if (user.email) {
            await autoAcceptPendingFriendInvitationsForAccount({
              accountId: user.id,
              accountEmail: user.email,
            })
          }
        },
      },
      update: {
        after: async (user) => {
          invalidateAccountCache(user.id)
        },
      },
      delete: {
        after: async (user) => {
          invalidateAccountCache(user.id)
        },
      },
    },
    verification: {
      create: {
        // Stamp authorization codes with the generation active when their
        // authorization started (see `stampOAuthAuthorizationCodeValue`).
        // Runs inside the authorization itself, so it also covers direct
        // authorizations whose thrown redirect never reaches the after-hook.
        before: async (verification, context) =>
          stampOAuthAuthorizationCodeValue(
            verification as unknown as Record<string, unknown>,
            (context as unknown as { request?: Request | null } | null) ?? null,
          ),
      },
    },
    // Note: no `databaseHooks.passkey` here. The passkey plugin issues
    // passkey writes through the raw adapter (`ctx.context.adapter`), which
    // bypasses database hooks, so create/delete hooks on this model would be
    // dead code. Cache invalidation for passkey changes instead happens
    // explicitly in the `account.deletePasskey` / `account.afterPasskeyChange`
    // tRPC mutations, which the web client calls after add/remove.
  },

  emailAndPassword: {
    enabled: emailAuthEnabled,
    requireEmailVerification: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    // One-hour window between requesting the reset and clicking the link.
    // Long enough to read the email, short enough that a leaked link is
    // unlikely to still be useful to an attacker.
    resetPasswordTokenExpiresIn: 60 * 60,
    // Cut off any other sessions for this account when the password is
    // changed. Standard recovery-flow hygiene: if a stolen session cookie
    // outlived the user noticing the breach, the reset kicks it out.
    revokeSessionsOnPasswordReset: true,
    async sendResetPassword({ user, url }) {
      if (isPlaceholderEmail(user.email)) return
      enforceAuthEmailRecipientLimit(user.email, '/request-password-reset')
      // Best-effort: a failed send must not break the forgot-password flow.
      // better-auth already created the verification token in the DB, so the
      // user can retry from the forgot-password page and a fresh token will
      // be issued on the next request. Mirrors the swallow-and-warn pattern
      // used for verification emails and magic links above.
      try {
        const methodLabels = await getAuthMethodLabels(user.id)
        const email = await buildPasswordRecoveryEmail({
          resetUrl: url,
          methodLabels,
        })
        await sendEmail({
          to: user.email,
          ...email,
        })
      } catch (err) {
        console.warn(
          `[password-reset] failed to send reset email to ${user.email}:`,
          err,
        )
      }
    },
  },

  emailVerification: {
    // Verification should complete the sign-up by creating a session before
    // redirecting back to the web app.
    autoSignInAfterVerification: true,
    async sendVerificationEmail({ user, url }) {
      if (isPlaceholderEmail(user.email)) return
      enforceAuthEmailRecipientLimit(user.email, '/send-verification-email')
      // Best-effort: a failed send must not break the sign-up flow.
      // better-auth already created the verification token in the DB, so the
      // user can retry from the sign-in page and a fresh token will be issued.
      // Mirrors the swallow-and-warn pattern used for magic links.
      try {
        const rendered = await renderVerificationEmail({
          verificationUrl: url,
        })
        await sendEmail({
          to: user.email,
          ...rendered,
        })
      } catch (err) {
        console.warn(
          `[email-verification] failed to send verification email to ${user.email}:`,
          err,
        )
      }
    },
  },

  socialProviders: (() => {
    const providers: Record<
      string,
      {
        clientId: string
        clientSecret: string
        getUserInfo?:
          | typeof getVerifiedGitHubUserInfo
          | typeof getVerifiedTwitterUserInfo
      }
    > = {}
    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
      providers.google = {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      }
    }
    if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
      providers.github = {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
        getUserInfo: getVerifiedGitHubUserInfo,
      }
    }
    if (env.TWITTER_CLIENT_ID && env.TWITTER_CLIENT_SECRET) {
      providers.twitter = {
        clientId: env.TWITTER_CLIENT_ID,
        clientSecret: env.TWITTER_CLIENT_SECRET,
        getUserInfo: getVerifiedTwitterUserInfo,
      }
    }
    return Object.keys(providers).length > 0 ? providers : undefined
  })(),

  plugins: [
    anonymous({
      disableDeleteAnonymousUser: true,
      generateRandomEmail: () =>
        `guest-${randomUUID()}@anonymous.placeholder.local`,
    }),
    anonymousRecovery(),
    emailChange(),
    passwordSet(),
    ...(oidcProvider
      ? [
          genericOAuth({
            config: [
              {
                providerId: oidcProvider.id,
                clientId: oidcProvider.clientId,
                clientSecret: oidcProvider.clientSecret,
                discoveryUrl: oidcProvider.discoveryUrl,
                scopes: ['openid', 'email', 'profile'],
              },
            ],
          }),
        ]
      : []),
    // The OAuth provider is no longer gated behind ENABLE_MCP. The MCP app is
    // one client among others: any programmatic client (scripts, agents) needs
    // the same authorization server, and gating it made the API unreachable
    // whenever the assistant was disabled.
    oauthProvider({
      loginPage: `${webOrigins[0]}/oauth/login`,
      consentPage: `${webOrigins[0]}/oauth/consent`,
      scopes: [...ALL_SCOPES],
      // The API is the default protected resource. Keep the MCP resource
      // registered while configured so existing assistant clients can still
      // request tokens for it explicitly.
      resources: oauthAudiences(),
      clientRegistrationDefaultResources: [getApiBaseUrl()],
      clientRegistrationAllowedResources: oauthAudiences(),
      // Existing clients predate the 1.7 client-resource join table. Keep the
      // global resource allowlist authoritative until those registrations can
      // be backfilled without breaking their refresh flow.
      enforcePerClientResources: false,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      allowPublicClientPrelogin: true,
      silenceWarnings: { oauthAuthServerConfig: true },
      extensions: [agentAuthMetadataExtension],
      grantTypes: ['authorization_code', 'refresh_token'],
      // Registering without asking for anything specific grants read-only
      // access. Manage and delete must be requested explicitly, so an
      // underspecified client fails safely into the step-up flow.
      clientRegistrationDefaultScopes: [...DEFAULT_CLIENT_SCOPES],
      clientRegistrationAllowedScopes: [...ALL_SCOPES],
      customAccessTokenClaims: ({ user }) => ({
        account_id: user?.id,
      }),
    }),
    // MCP 2026-07-28 prefers URL-based Client ID Metadata Documents over
    // dynamic client registration; the registration endpoint stays enabled
    // above as the fallback for clients that do not host a metadata document.
    cimd({
      // Resolve once and pin validated public addresses for client-supplied URLs.
      fetchClientMetadataResource,
      metadataProfile: 'mcp-2026-07-28',
    }),
    jwt({
      // OAuth access tokens are minted by the OAuth Provider flow. Adding a
      // JWT header to every cookie-session response is unnecessary and makes
      // ordinary `/get-session` reads depend on the OAuth signing key.
      disableSettingJwtHeader: true,
      adapter: testJwtAdapter,
    }),
    // Tracks the most recent sign-in method in a JS-readable cookie
    // (`better-auth.last_used_login_method`) so the web login panel can show
    // a "Last used" hint. Cookie-only: no database field. The default
    // resolver covers email, OAuth callbacks (`/callback/:id`), and magic
    // link; `customResolveMethod` adds anonymous guest sign-in and passkey
    // sign-in, which the plugins do not detect on their own.
    lastLoginMethod({
      customResolveMethod: (ctx) => {
        if (ctx.path === '/sign-in/anonymous') return 'anonymous'
        if (
          ctx.path === '/sign-in/passkey' ||
          ctx.path === '/passkey/verify-authentication'
        )
          return 'passkey'
        return null
      },
    }),
    // Passkey/WebAuthn passwordless sign-in. Session-only registration
    // (`requireSession:true`, the default): signed-in users add a passkey in
    // account settings, then sign in later with it. Works for every account
    // type — email, social/OIDC (including placeholder emails), and anonymous
    // (no email needed, WebAuthn is keyed by user id). Omit entirely when
    // ENABLE_PASSKEY_AUTH=false so `/passkey/*` + `/sign-in/passkey`
    // unmount (404), mirroring the magic-link gating above.
    ...(passkeyAuthEnabled
      ? [
          passkey({
            rpID: getPasskeyRpID(),
            rpName: 'Spliit Cloud',
            origin: [...webOrigins],
            registration: {
              afterVerification: async ({ verification }) => ({
                name: getAuthenticatorName(
                  verification.registrationInfo?.aaguid,
                ),
              }),
            },
          }),
        ]
      : []),
    // Magic-link sign-in is part of email auth. Omit the plugin entirely
    // when ENABLE_EMAIL_AUTH=false so `/sign-in/magic-link` and
    // `/magic-link/verify` are unmounted (404) instead of relying on the
    // middleware path list above.
    ...(emailAuthEnabled
      ? [
          magicLink({
            disableSignUp: false,
            sendMagicLink: async ({ email, url }) => {
              if (isPlaceholderEmail(email)) return
              enforceAuthEmailRecipientLimit(email, '/sign-in/magic-link')
              // Best-effort: a failed send must not break the magic-link sign-in
              // flow. better-auth already created the verification token in the DB,
              // so the user can retry from the sign-in page and a fresh token will
              // be issued on the next request. Mirrors the swallow-and-warn pattern
              // used in lib/invitations.ts.
              try {
                const rendered = await renderMagicLinkEmail({
                  signInUrl: url,
                })
                await sendEmail({
                  to: email,
                  ...rendered,
                })
              } catch (err) {
                console.warn(
                  `[magic-link] failed to send magic link email to ${email}:`,
                  err,
                )
              }
            },
          }),
        ]
      : []),
    // Exposes `auth.api.generateOpenAPISchema()` so the build-time spec
    // generator in `apps/api/scripts/generate-openapi.ts` can introspect
    // every endpoint (core + magic-link) and emit accurate paths, request
    // bodies, and responses — replacing hand-maintained auth paths that
    // drifted from the real routes. `disableDefaultReference` keeps
    // better-auth from mounting its own Scalar UI at `/auth/reference`;
    // we already serve a unified `/docs` page that merges tRPC + auth.
    //
    // Gated to non-production: the runtime schema endpoint
    // (`GET /auth/open-api/generate-schema`) leaks the auth API surface
    // and is not needed once the spec has been generated. The build
    // script runs with `NODE_ENV=` (empty), so the plugin is always
    // available at build time.
    ...(process.env.NODE_ENV === 'production'
      ? []
      : [openAPI({ disableDefaultReference: true })]),
  ],

  advanced: {
    // Use secure, HTTP-only cookies. The web client already runs on the same
    // origin in production and CORS is configured to allow credentials, so we
    // can rely on first-party cookies without exposing tokens to JS.
    useSecureCookies: process.env.NODE_ENV === 'production',
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
    ipAddress: {
      disableIpTracking: !env.TRUST_PROXY,
      // The public deployment is origin-locked behind Cloudflare. Prefer its
      // single-value client header, with conventional proxy headers retained
      // for supported self-hosted gateways. The Hono adapter strips all three
      // before calling Better Auth when TRUST_PROXY is disabled.
      ipAddressHeaders: ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for'],
    },
  },
})

export type AuthAccount = User
export type AuthInstance = typeof auth
