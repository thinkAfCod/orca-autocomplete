import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { ChatGptAuth } from './chatgpt-auth.ts'

function setup() {
  const storage = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const auth = new ChatGptAuth({
    storage: { get: async (key: string) => storage.get(key) ?? null, set: async (key: string, value: unknown) => { storage.set(key, value) } },
    secrets: {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => { secrets.set(key, value) },
      delete: async (key: string) => { secrets.delete(key) }
    }
  } as never)
  return { auth, storage, secrets }
}

test('loopback sign-in reuses the profile for the same verified account and issued client', async () => {
  const { auth, secrets } = setup()
  const original = globalThis.fetch
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }
  let nonce = ''
  let refreshes = 0
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('http://127.0.0.1:')) return original(input, init)
    if (url.endsWith('/jwks.json')) return Response.json({ keys: [jwk] })
    const body = new URLSearchParams(String(init?.body))
    assert.equal(body.get('client_id'), 'oaiapp_test')
    assert.equal(body.get('resource'), 'https://api.openai.com/v1')
    if (body.get('grant_type') === 'refresh_token') {
      refreshes++
      assert.equal(body.get('refresh_token'), 'refresh-1')
      return Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600 })
    }
    assert.equal(body.get('grant_type'), 'authorization_code')
    assert.ok(body.get('code_verifier'))
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', sub: 'same-user', aud: 'oaiapp_test', nonce, iat: Date.now() / 1000, exp: Date.now() / 1000 + 3600 })).toString('base64url')
    const data = `${header}.${payload}`
    return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct', id_token: `${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}` })
  }
  try {
    let savedProfileId: string | undefined
    for (const reconnect of [false, false, true]) {
      const start = new URL((await auth.begin(reconnect ? savedProfileId : undefined)).url)
      assert.equal(start.hostname, 'auth.openai.com')
      assert.equal(start.searchParams.get('client_id'), reconnect ? 'oaiapp_test' : 'dynamic_agent_client')
      nonce = start.searchParams.get('nonce')!
      const callback = new URL(start.searchParams.get('redirect_uri')!)
      assert.equal(callback.hostname, '127.0.0.1')
      callback.search = new URLSearchParams({
        state: start.searchParams.get('state')!,
        code: 'code',
        ...(!reconnect ? { client_id: 'oaiapp_test' } : {})
      }).toString()
      await fetch(callback)
      const result = await auth.result()
      assert.equal(result.error, undefined)
      savedProfileId ??= result.profileId
      assert.ok(savedProfileId)
      assert.equal(result.profileId, savedProfileId)
    }
    const profiles = await auth.list()
    assert.equal(profiles.length, 1)
    assert.equal(profiles[0]!.id, savedProfileId)
    assert.equal(profiles[0]!.ready, true)
    assert.equal(secrets.size, 1)
    const values = await Promise.all(Array.from({ length: 5 }, () => auth.token(profiles[0]!.id, new AbortController().signal, true)))
    assert.deepEqual(values, Array(5).fill('access-2'))
    assert.equal(refreshes, 1)
    assert.ok([...secrets.values()].some(v => v.includes('refresh-2')))
  } finally { globalThis.fetch = original; auth.cancel() }
})

test('verified account grouping preserves separate issued clients and rejects a changed subject', async (t) => {
  const { auth, secrets, storage } = setup()
  const original = globalThis.fetch
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }
  let nonce = ''
  let subject = 'test-account'
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('http://127.0.0.1:')) return original(input, init)
    if (url.endsWith('/jwks.json')) return Response.json({ keys: [jwk] })
    const client = new URLSearchParams(String(init?.body)).get('client_id')
    const time = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      iss: 'https://auth.openai.com', sub: subject, aud: client, nonce, iat: time, exp: time + 3600,
      email: 'same-address@example.invalid', email_verified: true
    })).toString('base64url')
    const data = `${header}.${payload}`
    return Response.json({
      access_token: `${client}:${subject}`, token_type: 'Bearer', expires_in: 3600,
      scope: 'openid chatgpt.tokens.use.direct', id_token: `${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`
    })
  }
  async function add(client: string, nextSubject: string) {
    subject = nextSubject
    const start = new URL((await auth.begin()).url)
    nonce = start.searchParams.get('nonce')!
    const callback = new URL(start.searchParams.get('redirect_uri')!)
    callback.search = new URLSearchParams({ state: start.searchParams.get('state')!, code: 'code', client_id: client }).toString()
    await fetch(callback)
    return auth.result()
  }
  try {
    const personal = await add('oaiapp_personal', 'test-account')
    const workspace = await add('oaiapp_workspace', 'test-account')
    const separate = await add('oaiapp_separate', 'other-account')
    assert.notEqual(personal.profileId, workspace.profileId)
    assert.notEqual(personal.profileId, separate.profileId)
    const profiles = await auth.list()
    assert.equal(profiles.length, 3)
    assert.match(profiles[0]!.accountKey ?? '', /^[\w-]{43}$/)
    assert.equal(profiles[0]!.accountKey, profiles[1]!.accountKey)
    assert.notEqual(profiles[0]!.accountKey, profiles[2]!.accountKey)
    assert.ok(profiles.every(p => p.ready))
    const storedPersonal = secrets.get(`chatgpt.profile.${personal.profileId}`)
    const wrongAccount = await add('oaiapp_personal', 'other-account')
    assert.equal(wrongAccount.error, 'identity_mismatch')
    assert.equal(secrets.get(`chatgpt.profile.${personal.profileId}`), storedPersonal)
    assert.deepEqual(await auth.list(), profiles)
    const write = t.mock.method(storage, 'set', () => { throw new Error('index unavailable') })
    const failed = await add('oaiapp_failed', 'test-account')
    assert.equal(failed.error, 'sign_in_failed')
    assert.equal(secrets.size, 3)
    assert.deepEqual(await auth.list(), profiles)
    write.mock.restore()
    assert.equal((await add('oaiapp_failed', 'test-account')).error, undefined)
    assert.equal((await auth.list()).length, 4)
  } finally { globalThis.fetch = original; auth.cancel() }
})

test('invalid callback state never exchanges a code and errors expose no OAuth contents', async () => {
  const { auth } = setup()
  const original = globalThis.fetch
  let exchanges = 0
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('http://127.0.0.1:')) return original(input, init)
    exchanges++; throw new Error('secret diagnostic')
  }
  try {
    const start = new URL((await auth.begin()).url)
    const callback = new URL(start.searchParams.get('redirect_uri')!)
    callback.search = 'state=wrong&code=secret&error_description=secret'
    await fetch(callback)
    assert.equal((await auth.result()).pending, true)
    assert.equal(exchanges, 0)
    assert.deepEqual(await auth.list(), [])
  } finally { globalThis.fetch = original; auth.cancel() }
})

test('terminal refresh clears credentials but retains registration, transient errors preserve tokens', async () => {
  const { auth, storage, secrets } = setup()
  storage.set('chatgpt.profiles', [{ id: 'profile-1', label: 'Saved account', ready: false }])
  const record = { client: 'oaiapp_saved', subject: 'user', access: 'old-access', refresh: 'old-refresh', scopes: ['chatgpt.tokens.use.direct'], expires: 1 }
  secrets.set('chatgpt.profile.profile-1', JSON.stringify(record))
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => Response.json({ error: 'temporarily_unavailable', error_description: 'secret' }, { status: 503 })
    await assert.rejects(auth.token('profile-1', new AbortController().signal), { code: 'auth_unavailable' })
    assert.equal(JSON.parse(secrets.get('chatgpt.profile.profile-1')!).refresh, 'old-refresh')
    globalThis.fetch = async () => Response.json({ error: 'invalid_grant', error_description: 'secret' }, { status: 400 })
    await assert.rejects(auth.token('profile-1', new AbortController().signal), { code: 'reauth_required' })
    assert.deepEqual(JSON.parse(secrets.get('chatgpt.profile.profile-1')!), { client: 'oaiapp_saved', subject: 'user', scopes: [], expires: 0 })
    assert.equal((await auth.list())[0]!.label, 'Saved account')
    assert.equal(await auth.ready('profile-1'), false)
  } finally { globalThis.fetch = original }
})

test('disconnect clears tokens and reports unconfirmed remote revocation', async () => {
  const { auth, secrets } = setup()
  secrets.set('chatgpt.profile.profile-1', JSON.stringify({ client: 'oaiapp_saved', subject: 'user', access: 'access', refresh: 'refresh', scopes: ['chatgpt.tokens.use.direct'], expires: Date.now() + 3600_000 }))
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('network diagnostic secret') }
  try {
    await assert.rejects(auth.disconnect('profile-1'), { code: 'revocation_unconfirmed' })
    const saved = JSON.parse(secrets.get('chatgpt.profile.profile-1')!)
    assert.equal(saved.client, 'oaiapp_saved')
    assert.equal(saved.access, undefined)
    assert.equal(saved.refresh, undefined)
    assert.equal(saved.identity, undefined)
  } finally { globalThis.fetch = original }
})
