import type { OrcaWorkerApi } from 'orca/worker'
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { createServer, type Server } from 'node:http'

const issuer = 'https://auth.openai.com'
const tokenUrl = `${issuer}/api/accounts/oauth/token`
const jwksUrl = `${issuer}/.well-known/jwks.json`
const resource = 'https://api.openai.com/v1'
const permission = 'chatgpt.tokens.use.direct'
const indexKey = 'chatgpt.profiles'
const secretKey = (id: string) => `chatgpt.profile.${id}`
export type PlanProfile = { id: string; label: string; ready: boolean; accountKey?: string }
type Registration = {
  client: string
  subject?: string
  access?: string
  refresh?: string
  identity?: string
  scopes: string[]
  expires: number
}
type Outcome = { pending: boolean; profileId?: string; error?: string }
type Attempt = {
  server: Server
  timer: ReturnType<typeof setTimeout>
  controller: AbortController
  id: string
  state: string
  nonce: string
  verifier: string
  redirect: string
  registration?: Registration
  consumed: boolean
}

export class PlanAuthError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.code = code
    this.name = 'PlanAuthError'
  }
}

function fail(code: string): never {
  throw new PlanAuthError(code)
}

const random = () => randomBytes(32).toString('base64url')
const terminal = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])
const profileIdPattern = /^[a-zA-Z0-9_-]{1,128}$/

function isReady(registration: Registration | undefined): boolean {
  return !!registration?.access && registration.scopes.includes(permission) &&
    (registration.expires > Date.now() || !!registration.refresh)
}

/** Worker-only OAuth state. The renderer receives profile summaries and opaque account keys. */
export class ChatGptAuth {
  private readonly api: Pick<OrcaWorkerApi, 'secrets' | 'storage'>
  private disconnecting = new Set<string>()
  private mutations = new Map<string | symbol, Promise<unknown>>()
  private readonly signIn = Symbol('sign-in completion')
  private beginning: Promise<unknown> = Promise.resolve()
  private attempt?: Attempt
  private outcome: Outcome = { pending: false }
  private refreshing = new Map<string, Promise<string>>()
  private epochs = new Map<string, number>()
  constructor(api: Pick<OrcaWorkerApi, 'secrets' | 'storage'>) {
    this.api = api
  }

  private async exclusive<T>(key: string | symbol, action: () => Promise<T>): Promise<T> {
    const prior = this.mutations.get(key) ?? Promise.resolve()
    const work = prior.catch(() => undefined).then(action)
    this.mutations.set(key, work)
    try {
      return await work
    } finally {
      if (this.mutations.get(key) === work) this.mutations.delete(key)
    }
  }

  private async profiles(): Promise<PlanProfile[]> {
    const value = await this.api.storage.get(indexKey)
    if (!Array.isArray(value)) return []
    return value.flatMap((profile) => {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return []
      const { id, label } = profile
      return typeof id === 'string' && profileIdPattern.test(id) && typeof label === 'string'
        ? [{ id, label, ready: false }]
        : []
    })
  }

  private async read(id: string): Promise<Registration | undefined> {
    if (typeof id !== 'string' || !profileIdPattern.test(id)) fail('profile_missing')
    const raw = await this.api.secrets.get(secretKey(id))
    if (!raw) return undefined
    try {
      const record = JSON.parse(raw) as Registration | null
      if (record && typeof record.client === 'string' && Array.isArray(record.scopes) && typeof record.expires === 'number') {
        return record
      }
    } catch {
      return undefined
    }
  }

  async ready(id: string): Promise<boolean> {
    return isReady(await this.read(id))
  }
  async list(): Promise<PlanProfile[]> {
    return Promise.all((await this.profiles()).map(async (profile) => {
      const registration = await this.read(profile.id)
      const subject = registration?.subject
      return {
        ...profile,
        ready: isReady(registration),
        ...(typeof subject === 'string' && subject ? { accountKey: createHash('sha256').update(`${issuer}\n${subject}`).digest('base64url') } : {})
      }
    }))
  }
  begin(profileId?: string): Promise<{ url: string }> {
    const work = this.beginning.then(() => this.start(profileId))
    this.beginning = work.catch(() => {})
    return work
  }
  private async start(profileId?: string): Promise<{ url: string }> {
    this.cancel()
    if (profileId) {
      await this.mutations.get(profileId)?.catch(() => {})
      this.epochs.set(profileId, (this.epochs.get(profileId) ?? 0) + 1)
    }
    const registration = profileId ? await this.read(profileId) : undefined
    if (profileId && !registration) fail('profile_missing')
    if (profileId && this.disconnecting.has(profileId)) fail('sign_in_pending')
    let host = await this.api.storage.get('chatgpt.host')
    if (typeof host !== 'string' || !host) {
      host = `urn:uuid:${randomUUID()}`
      await this.api.storage.set('chatgpt.host', host)
    }
    const server = createServer((req, res) => {
      const a = this.attempt
      const url = URL.parse(req.url ?? '/', 'http://127.0.0.1')
      if (!a || a.server !== server || req.method !== 'GET' || url?.pathname !== '/auth/callback') {
        res.writeHead(404).end()
        return
      }
      if (a.consumed) {
        res.writeHead(409).end()
        return
      }
      if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== a.state) {
        res.writeHead(400).end('Invalid sign-in callback.')
        return
      }
      a.consumed = true
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      void this.finish(a, url).then(() => res.end('Sign-in completed. Return to Orca.'), () => res.end('Sign-in could not be completed. Return to Orca.'))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      fail('callback_unavailable')
    }
    const a: Attempt = {
      server,
      id: profileId ?? randomUUID(),
      state: random(),
      nonce: random(),
      verifier: random(),
      redirect: `http://127.0.0.1:${address.port}/auth/callback`,
      registration,
      consumed: false,
      controller: new AbortController(),
      timer: setTimeout(() => this.cancelWith('sign_in_expired'), 600_000)
    }
    a.timer.unref()
    server.unref()
    this.attempt = a
    this.outcome = { pending: true }
    const url = new URL(`${issuer}/api/accounts/authorize`)
    url.search = new URLSearchParams({
      client_id: registration?.client ?? 'dynamic_agent_client',
      ext_agent_host_id: String(host),
      response_type: 'code',
      redirect_uri: a.redirect,
      scope: `openid profile email offline_access resource.invoke ${permission}`,
      resource,
      state: a.state,
      nonce: a.nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(a.verifier).digest('base64url')
    }).toString()
    if (!registration) url.searchParams.set('agent_name_hint', 'Orca Autocomplete')
    // Do not return an authorization URL containing a retained ID token to the renderer.
    return { url: url.toString() }
  }
  async result(): Promise<Outcome> { return { ...this.outcome } }
  cancel(): void { this.cancelWith('sign_in_cancelled') }
  private cancelWith(error: string): void {
    const a = this.attempt
    if (!a) return
    this.attempt = undefined
    clearTimeout(a.timer)
    a.controller.abort()
    a.server.close()
    a.server.closeAllConnections()
    this.outcome = { pending: false, error }
  }
  private finish(a: Attempt, url: URL): Promise<void> {
    return this.exclusive(this.signIn, () => this.complete(a, url))
  }

  private async profileForClient(client: string): Promise<string | undefined> {
    for (const profile of await this.profiles()) {
      if ((await this.read(profile.id))?.client === client) return profile.id
    }
  }

  private async saveRegistration(a: Attempt, id: string, record: Registration, email?: string): Promise<void> {
    await this.exclusive(id, async () => {
      if (this.attempt !== a || this.disconnecting.has(id)) fail('sign_in_cancelled')
      const previous = await this.read(id)
      if (previous && (previous.client !== record.client || (previous.subject && previous.subject !== record.subject))) {
        fail('identity_mismatch')
      }
      if (!record.scopes.includes(permission) && isReady(previous)) return
      const profiles = previous?.subject ? undefined : await this.profiles()
      if (this.attempt !== a || this.disconnecting.has(id)) fail('sign_in_cancelled')
      await this.api.secrets.set(secretKey(id), JSON.stringify(record))
      if (!profiles) return
      const label = `${email ?? 'ChatGPT'} · ${id.slice(0, 8)}`
      const existing = profiles.find((profile) => profile.id === id)
      if (existing) existing.label = label
      else profiles.push({ id, label, ready: false })
      try {
        await this.api.storage.set(indexKey, profiles)
      } catch (error) {
        if (previous) await this.api.secrets.set(secretKey(id), JSON.stringify(previous))
        else await this.api.secrets.delete(secretKey(id))
        throw error
      }
    })
  }

  private async complete(a: Attempt, url: URL): Promise<void> {
    let profileId = a.registration ? a.id : undefined
    try {
      if (url.searchParams.has('error')) fail(url.searchParams.get('error') === 'access_denied' ? 'access_denied' : 'sign_in_failed')
      const client = url.searchParams.get('client_id') ?? a.registration?.client
      if (!client || client === 'dynamic_agent_client' || (a.registration && client !== a.registration.client)) fail('invalid_client')
      const code = url.searchParams.get('code')
      if (!code || url.searchParams.getAll('code').length !== 1) fail('invalid_callback')
      profileId ??= await this.profileForClient(client)
      let tokens: Record<string, unknown>
      try {
        tokens = await this.exchange({ grant_type: 'authorization_code', client_id: client, code, code_verifier: a.verifier, redirect_uri: a.redirect, resource }, a.controller.signal)
      } catch (error) {
        // A redeemed or expired code must be retried with the same issued client ID.
        if (!profileId && error instanceof PlanAuthError && error.code === 'reauth_required' && this.attempt === a) {
          await this.saveRegistration(a, a.id, { client, scopes: [], expires: 0 })
          profileId = a.id
        }
        throw error
      }
      const identity = await this.validate(tokens.id_token, client, a.nonce, a.controller.signal)
      const record = this.credentials(tokens, { client, subject: identity.sub, scopes: [], expires: 0 })
      profileId ??= a.id
      await this.saveRegistration(a, profileId, record, identity.email)
      if (this.attempt !== a) fail('sign_in_cancelled')
      this.outcome = { pending: false, profileId, ...(record.scopes.includes(permission) ? {} : { error: 'plan_permission_required' }) }
    } catch (error) {
      if (this.attempt === a) this.outcome = { pending: false, profileId, error: error instanceof PlanAuthError ? error.code : 'sign_in_failed' }
      throw error
    } finally {
      clearTimeout(a.timer)
      a.server.close()
      if (this.attempt === a) this.attempt = undefined
    }
  }
  private async exchange(body: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await fetch(tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error' })
    const data = await response.json() as Record<string, unknown>
    if (!response.ok) fail(typeof data.error === 'string' && terminal.has(data.error) ? 'reauth_required' : data.error === 'invalid_client' ? 'invalid_client' : 'auth_unavailable')
    return data
  }
  private credentials(data: Record<string, unknown>, old: Registration): Registration {
    if (typeof data.access_token !== 'string' || !data.access_token || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || data.token_type !== 'Bearer') fail('invalid_token_response')
    const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/) : old.scopes
    return { ...old, access: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : old.refresh, identity: typeof data.id_token === 'string' ? data.id_token : old.identity, expires: Date.now() + data.expires_in * 1000, scopes }
  }
  private async validate(raw: unknown, client: string, nonce: string | undefined, signal: AbortSignal): Promise<{ sub: string; email?: string }> {
    if (typeof raw !== 'string') fail('invalid_identity')
    try {
      const parts = raw.split('.')
      if (parts.length !== 3) fail('invalid_identity')
      const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString())
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString())
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit) fail('invalid_identity')
      const response = await fetch(jwksUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error' })
      if (!response.ok) fail('auth_unavailable')
      const jwks = await response.json() as { keys: Array<{ kty?: string; n?: string; e?: string } & { kid?: string; alg?: string; use?: string }> }
      const key = jwks.keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig'))
      if (!key || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2]!, 'base64url'))) fail('invalid_identity')
      const now = Date.now() / 1000
      const audienceMatches = claims.aud === client ||
        (Array.isArray(claims.aud) && claims.aud.includes(client))
      const authorizedPartyMatches = !Array.isArray(claims.aud) ||
        claims.aud.length <= 1 || claims.azp === client
      const timesValid = typeof claims.exp === 'number' && claims.exp > now &&
        typeof claims.iat === 'number' && claims.iat <= now + 5 &&
        (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= now + 5))
      if (claims.iss !== issuer || !audienceMatches || !authorizedPartyMatches ||
          !timesValid || (nonce !== undefined && claims.nonce !== nonce) ||
          typeof claims.sub !== 'string' || !claims.sub) {
        fail('invalid_identity')
      }
      return { sub: claims.sub, ...(typeof claims.email === 'string' && claims.email_verified === true ? { email: claims.email.slice(0, 254).replace(/[\r\n\x00-\x1f]/g, '') } : {}) }
    } catch (e) { if (e instanceof PlanAuthError) throw e; return fail('invalid_identity') }
  }
  /** A rejected access token must be refreshed before the next generation attempt. */
  async expireToken(id: string, rejected: string): Promise<void> {
    await this.exclusive(id, async () => {
      const registration = await this.read(id)
      if (registration?.access === rejected) {
        await this.api.secrets.set(secretKey(id), JSON.stringify({ ...registration, expires: 0 }))
      }
    })
  }

  async token(id: string, signal: AbortSignal, force = false): Promise<string> {
    signal.throwIfAborted()
    if (this.attempt?.id === id) fail('sign_in_pending')
    if (this.disconnecting.has(id)) fail('reauth_required')
    const running = this.refreshing.get(id)
    if (running) return this.awaitToken(running, signal)
    const epoch = this.epochs.get(id) ?? 0
    const work = this.exclusive(id, () => this.getToken(id, force, epoch))
    this.refreshing.set(id, work)
    void work.finally(() => { if (this.refreshing.get(id) === work) this.refreshing.delete(id) }).catch(() => {})
    return this.awaitToken(work, signal)
  }
  private awaitToken(work: Promise<string>, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      work.then(value => { signal.removeEventListener('abort', abort); if (signal.aborted) reject(signal.reason); else resolve(value) }, error => { signal.removeEventListener('abort', abort); reject(error) })
    })
  }
  private async getToken(id: string, force: boolean, epoch: number): Promise<string> {
    const old = await this.read(id)
    if (!old?.access) fail('reauth_required')
    if (!old.scopes.includes(permission)) fail('plan_permission_required')
    if (!force && old.expires > Date.now() + 60_000) return old.access
    if (!old.refresh) fail('reauth_required')
    try {
      const data = await this.exchange({ grant_type: 'refresh_token', client_id: old.client, refresh_token: old.refresh, resource }, AbortSignal.timeout(30_000))
      if (data.id_token !== undefined) {
        const identity = await this.validate(data.id_token, old.client, undefined, AbortSignal.timeout(15_000))
        if (identity.sub !== old.subject) fail('identity_mismatch')
      }
      const next = this.credentials(data, old)
      if ((this.epochs.get(id) ?? 0) !== epoch) fail('reauth_required')
      await this.api.secrets.set(secretKey(id), JSON.stringify(next))
      if (!next.scopes.includes(permission)) fail('plan_permission_required')
      return next.access!
    } catch (error) {
      if (error instanceof PlanAuthError && error.code === 'reauth_required' && (this.epochs.get(id) ?? 0) === epoch) await this.clear(id, old)
      throw error instanceof PlanAuthError ? error : new PlanAuthError('auth_unavailable')
    }
  }
  private async clear(id: string, r: Registration): Promise<void> {
    await this.api.secrets.set(secretKey(id), JSON.stringify({ client: r.client, subject: r.subject, scopes: [], expires: 0 }))
  }
  async disconnect(id: string): Promise<void> {
    if (this.attempt?.id === id) this.cancel()
    this.disconnecting.add(id)
    try {
      await this.exclusive(id, async () => {
        this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1)
        await this.revoke(id)
      })
    } finally { this.disconnecting.delete(id) }
  }
  private async revoke(id: string): Promise<void> {
    const r = await this.read(id)
    if (!r) return
    let confirmed = !r.refresh
    try {
      if (r.refresh) {
        const discovery = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000), redirect: 'error' })
        const config = await discovery.json() as { revocation_endpoint?: string }
        const endpoint = new URL(config.revocation_endpoint ?? '')
        if (!discovery.ok || endpoint.origin !== issuer || endpoint.username || endpoint.password) fail('revocation_unconfirmed')
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: r.refresh, token_type_hint: 'refresh_token', client_id: r.client }), signal: AbortSignal.timeout(10_000), redirect: 'error' })
        confirmed = response.status === 200
      }
    } catch { confirmed = false } finally { await this.clear(id, r) }
    if (!confirmed) fail('revocation_unconfirmed')
  }
}
