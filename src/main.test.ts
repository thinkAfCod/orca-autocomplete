import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { signatureAt } from './lsp/workspace-signature.ts'
import activate from './main.ts'
import { LspManager } from './lsp/manager.ts'

type Json = Record<string, unknown>
const asked = {
  workspaceId: null,
  path: 'a.ts',
  languageId: 'typescript',
  prefix: 'const x = ',
  suffix: ';',
  suggestion: ''
}
// Local Ollama: a provider that needs no key, so tests do not have to store one.
const baseSettings: Json = {
  enabled: true,
  format: 'openai',
  baseUrl: 'http://localhost:11434/v1',
  model: 'm',
  maxTokens: 64
}
const keyedSettings: Json = { ...baseSettings, baseUrl: 'https://api.openai.com/v1' }

/** The few `orca` members main.ts uses; `next(e)` is modelled as `{ next: e }`. */
async function mountWorker(
  initial: Json = baseSettings,
  secrets: Record<string, string> = {},
  locale = 'en-US',
  initialStorage: Json = {},
  beforeStoreSet?: (key: string, value: unknown) => Promise<void>
) {
  const settings = { ...initial }
  const store = new Map<string, unknown>([['locale', locale], ...Object.entries(initialStorage)])
  const requestContext = (id = 'editor') => ({ panel: { id }, signal: new AbortController().signal })
  const handlers = new Map<string, (input: Json, context: ReturnType<typeof requestContext>) => Promise<unknown>>()
  const commands = new Map<string, () => Promise<unknown>>()
  const statusUpdates: Json[] = []
  const posts: { event: string; payload: Json }[] = []
  const logs: string[] = []
  const disposable = { dispose() {} }
  const listeners = new Map<string, (payload: Json) => void>()
  const orca = {
    events: { on: (event: string, fn: never) => (listeners.set(event, fn), disposable) },
    panels: {
      handle: (name: string, fn: never) => (handlers.set(name, fn), disposable),
      post: (event: string, payload: Json) => void posts.push({ event, payload })
    },
    commands: { register: (name: string, fn: never) => (commands.set(name, fn), disposable) },
    host: {
      call: async (method: string, params: Json) => {
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
        }
        return method === 'editor.readTypography' ? TYPOGRAPHY : undefined
      }
    },
    settings: {
      get: async (key?: string) => (key === undefined ? settings : settings[key]),
      set: async (key: string, value: unknown) => void (settings[key] = value),
      onDidChange: (fn: never) => (listeners.set('settings.changed', fn), disposable)
    },
    storage: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        await beforeStoreSet?.(key, value)
        store.set(key, value)
      },
      delete: async (key: string) => void store.delete(key),
      onDidChange: () => disposable
    },
    secrets: {
      get: async (key: string) => secrets[key] ?? null,
      set: async (key: string, value: string) => void (secrets[key] = value),
      delete: async (key: string) => void delete secrets[key]
    },
    log: (message: string) => void logs.push(message)
  }
  await activate(orca as never)
  return {
    logs,
    secrets,
    settings,
    store,
    posts,
    lastStatus: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return statusUpdates.at(-1)
    },
    /** Asks the way the plugin's editor does; the event comes back with `suggestion` set when there is one. */
    async fire(event: Json): Promise<Json> {
      const { suggestion } = (await handlers.get('completion.ask')!(event, requestContext())) as { suggestion: string }
      return suggestion ? { ...event, suggestion } : event
    },
    request: (name: string, input: Json = {}, context = requestContext()) => handlers.get(name)!(input, context),
    emit: (event: string, payload: Json) => listeners.get(event)!(payload),
    command: (name: string) => commands.get(name)!()
  }
}

const TYPOGRAPHY = {
  fontFamily: 'Fira Code',
  cssFontFamily: '"Fira Code", monospace',
  fontSize: 15,
  fontWeight: '400',
  lineHeight: 0,
  fontLigatures: true,
  wordWrap: 'off',
  minimap: false
}

test("the editor gets Orca's typography, and each change after", async () => {
  const plugin = await mountWorker()
  assert.deepEqual(await plugin.request('editor.settings'), {
    settings: { fontFamily: '"Fira Code", monospace', fontSize: 15, fontWeight: '400', lineHeight: 0, fontLigatures: true, wordWrap: false, minimap: false }
  })
  plugin.emit('editor.typography.changed', { ...TYPOGRAPHY, fontSize: 18, wordWrap: 'on' })
  const change = plugin.posts.at(-1)!
  assert.equal(change.event, 'editor.settings.changed')
  assert.deepEqual(change.payload, { settings: { fontFamily: '"Fira Code", monospace', fontSize: 18, fontWeight: '400', lineHeight: 0, fontLigatures: true, wordWrap: true, minimap: false } })
  assert.equal(((await plugin.request('editor.settings')) as { settings: { fontSize: number } }).settings.fontSize, 18)
})

function stubFetch(status: number, body: unknown): () => void {
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status })
  return () => {
    globalThis.fetch = real
  }
}

const planProfileId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const planChoice = { profileId: planProfileId, model: 'plan-model' }

async function mountPlanWorker(active: typeof planChoice | null = null, paused: string[] = [], beforeStoreSet?: (key: string, value: unknown) => Promise<void>) {
  return mountWorker(baseSettings, {
    [`chatgpt.profile.${planProfileId}`]: JSON.stringify({
      client: 'issued-client', subject: 'signed-in-user', access: 'test-access',
      scopes: ['chatgpt.tokens.use.direct'], expires: Date.now() + 3600_000
    })
  }, 'en-US', {
    'chatgpt.profiles': [{ id: planProfileId, label: 'Signed-in ChatGPT account', ready: false }],
    chatgptPlanSelection: { active, paused }
  }, beforeStoreSet)
}

function planEvents(...events: Json[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })
}

function planAnswer(text: string): Response {
  return planEvents({ type: 'response.output_text.delta', delta: text }, { type: 'response.completed', response: { status: 'completed' } })
}

test('a ChatGPT model must pass a test before replacing the saved API provider', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: 'existingAnswer' } }] })
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-access')
    const { model, instructions } = JSON.parse(String(options.body))
    if (model === 'bad-model') return new Response(null, { status: 403 })
    return planAnswer(instructions.includes('continue a text') ? 'a prose suggestion' : 'planAnswer')
  })
  const worker = await mountPlanWorker()
  assert.equal((await worker.request('plan.activate', { ...planChoice, model: 'bad-model' }) as Json).ok, false)
  assert.equal((await worker.request('plan.status') as Json).active, null)
  assert.equal((await worker.fire(asked)).suggestion, 'existingAnswer')
  assert.equal((await worker.request('plan.activate', planChoice) as Json).ok, true)
  assert.deepEqual((await worker.request('plan.status') as Json).active, planChoice)
  assert.equal((await worker.fire(asked)).suggestion, 'planAnswer')
  assert.equal((await worker.fire({ ...asked, languageId: 'markdown', prefix: 'This is ' })).suggestion, 'a prose suggestion')
  worker.settings.nextEdit = true
  assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: null })
})

test('an account stays paused across worker restarts until a manual test succeeds', async (t) => {
  let limited = true
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => limited
    ? planEvents({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } })
    : planAnswer('restored'))
  const worker = await mountPlanWorker(planChoice)
  assert.equal((await worker.fire(asked)).suggestion, '')
  assert.deepEqual(worker.store.get('chatgptPlanSelection'), { active: planChoice, paused: [planProfileId] })
  assert.equal((await worker.request('status.get') as Json).destination, 'none')
  const reopened = await mountPlanWorker(planChoice, [planProfileId])
  assert.equal((await reopened.fire(asked)).suggestion, '')
  assert.equal(fetchMock.mock.callCount(), 1)
  assert.equal((await reopened.request('plan.activate', planChoice) as Json).ok, false)
  assert.equal((await reopened.request('plan.status') as Json).paused, true)
  limited = false
  assert.equal((await reopened.request('plan.activate', planChoice) as Json).ok, true)
  assert.equal((await reopened.request('plan.status') as Json).paused, false)
  assert.equal((await reopened.fire(asked)).suggestion, 'restored')
})

test('a failed API connection test keeps the active ChatGPT selection', async (t) => {
  let healthy = false
  t.mock.method(globalThis, 'fetch', async () => healthy
    ? Response.json({ choices: [{ message: { content: 'legacy' } }] })
    : new Response(null, { status: 503 }))
  const worker = await mountPlanWorker(planChoice)
  assert.equal((await worker.request('plan.activateApi') as Json).ok, false)
  assert.deepEqual((await worker.request('plan.status') as Json).active, planChoice)
  healthy = true
  assert.equal((await worker.request('plan.activateApi') as Json).ok, true)
  assert.equal((await worker.request('plan.status') as Json).active, null)
})

test('a superseded candidate cannot become active while its selection is being saved', async (t) => {
  const saving = Promise.withResolvers<void>()
  const allowSave = Promise.withResolvers<void>()
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/responses')
    ? planAnswer('candidate') : new Response(null, { status: 503 }))
  const worker = await mountPlanWorker(null, [], async (key, value) => {
    if (key !== 'chatgptPlanSelection' || !(value as Json).active) return
    saving.resolve()
    await allowSave.promise
  })
  const candidate = worker.request('plan.activate', planChoice)
  await saving.promise
  const newer = await worker.request('plan.activateApi') as Json
  allowSave.resolve()
  assert.equal(newer.ok, false)
  assert.equal((await candidate as Json).ok, false)
  assert.equal((await worker.request('plan.status') as Json).active, null)
  assert.deepEqual(worker.store.get('chatgptPlanSelection'), { active: null, paused: [] })
})

test('a suggestion comes from the provider answer', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    assert.deepEqual(await worker.fire(asked), { ...asked, suggestion: '42' })
  } finally {
    restore()
  }
})

// Why: the model list lets people try one model after another at the same spot of the same file;
// an answer remembered from the previous model would be shown as if the new one had given it.
test('a remembered suggestion is not reused after the model changes', async () => {
  const real = globalThis.fetch
  const answers = ['from-first', 'from-second']
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: answers.shift() } }] }))
  try {
    const worker = await mountWorker()
    assert.equal((await worker.fire(asked)).suggestion, 'from-first')
    assert.equal((await worker.fire(asked)).suggestion, 'from-first', 'same model: answered from memory')
    worker.settings.model = 'another-model'
    assert.equal((await worker.fire(asked)).suggestion, 'from-second', 'new model: asked again')
  } finally {
    globalThis.fetch = real
  }
})

const MODEL = 'localhost:11434|m'

type StatsAnswer = { model: string; summary: { display: { p50: number | null; p95: number | null; samples: number }; shown: number; accepted: number; partial: number; kept: number; undone: number; stale: number; p50: number | null; samples: number; cancelled: number; empty: number; timeout: number } }

test('each suggestion gets an id, and what the editor reports about it is counted for its model', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    const { suggestion, id } = (await worker.request('completion.ask', asked)) as { suggestion: string; id: number }
    assert.equal(suggestion, '42')
    assert.ok(id > 0)
    assert.equal(((await worker.request('stats.get')) as StatsAnswer).summary.display.samples, 0)
    await worker.request('metrics.event', { id, kind: 'shown', displayMs: 275 })
    await worker.request('metrics.event', { id, kind: 'accepted' })
    await worker.request('metrics.event', { id, kind: 'kept' })
    const { model, summary } = (await worker.request('stats.get')) as StatsAnswer
    assert.equal(model, MODEL)
    assert.deepEqual([summary.shown, summary.accepted, summary.kept, summary.undone], [1, 1, 1, 0])
    assert.equal(summary.samples, 1, 'the answer time was recorded')
    assert.deepEqual(summary.display, { p50: 275, p95: 275, samples: 1 })
  } finally {
    restore()
  }
})

// Why: the message comes from a page; an id the worker never gave out, or a kind it does not know, must not change anything.
test('events with an unknown id or kind are ignored', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    const { id } = (await worker.request('completion.ask', asked)) as { id: number }
    await worker.request('metrics.event', { id: id + 99, kind: 'shown' })
    await worker.request('metrics.event', { id, kind: 'bogus' })
    const { summary } = (await worker.request('stats.get')) as StatsAnswer
    assert.deepEqual([summary.shown, summary.accepted, summary.partial, summary.stale], [0, 0, 0, 0])
    // What was stored is the proof: no entry for the made-up id, and no field for the made-up kind.
    const stored = worker.store.get('stats') as { models: Record<string, Record<string, unknown>> }
    assert.deepEqual(Object.keys(stored.models), [MODEL])
    assert.equal('bogus' in stored.models[MODEL], false)
  } finally {
    restore()
  }
})

test('a request that a newer one replaced is counted as stale, and no id is given for no suggestion', async () => {
  const real = globalThis.fetch
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
    new Promise<Response>((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
      setTimeout(() => resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }))), 40)
    })) as typeof fetch
  try {
    const worker = await mountWorker()
    const first = worker.request('completion.ask', { ...asked, prefix: 'one ' }) as Promise<{ id: number }>
    const second = worker.request('completion.ask', { ...asked, prefix: 'two ' }) as Promise<{ id: number }>
    assert.equal((await first).id, 0, 'the replaced request gave nothing')
    assert.ok((await second).id > 0)
    const { summary } = (await worker.request('stats.get')) as StatsAnswer
    assert.equal(summary.stale, 1)
  } finally {
    globalThis.fetch = real
  }
})

test('split editors independently cancel their network requests and discard late responses', async (t) => {
  const worker = await mountWorker()
  const calls: Array<{ signal: AbortSignal; finish: () => void }> = []
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise<Response>((resolve) => {
    calls.push({
      signal: init.signal!,
      finish: () => resolve(Response.json({ choices: [{ message: { content: 'result' } }] }))
    })
  }))
  async function ask(panel: string, prefix: string, controller = new AbortController()) {
    const result = worker.request('completion.ask', { ...asked, prefix }, { panel: { id: panel }, signal: controller.signal })
    await new Promise<void>((resolve) => setImmediate(resolve))
    return { result, network: calls.at(-1)! }
  }
  const a = await ask('left', 'first ')
  const b = await ask('right', 'first ')
  const cursor = new AbortController()
  const replacement = await ask('left', 'second ', cursor)
  assert.equal(calls.length, 3)
  assert.ok(a.network.signal.aborted)
  cursor.abort()
  assert.ok(replacement.network.signal.aborted)
  assert.equal(b.network.signal.aborted, false)
  for (const call of calls) call.finish()
  assert.deepEqual(await a.result, { id: 0, suggestion: '' })
  assert.deepEqual(await replacement.result, { id: 0, suggestion: '' })
  assert.equal((await b.result as { suggestion: string }).suggestion, 'result')
  const { summary } = await worker.request('stats.get') as StatsAnswer
  assert.deepEqual([summary.cancelled, summary.samples, summary.timeout, summary.empty], [2, 1, 0, 0])
})

test('resetting the statistics starts them again from zero', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    const { id } = (await worker.request('completion.ask', asked)) as { id: number }
    await worker.request('metrics.event', { id, kind: 'shown' })
    await worker.request('stats.reset')
    const { summary } = (await worker.request('stats.get')) as StatsAnswer
    assert.deepEqual([summary.shown, summary.samples], [0, 0])
  } finally {
    restore()
  }
})

test('nothing is suggested when disabled', async () => {
  const worker = await mountWorker({ ...baseSettings, enabled: false })
  assert.deepEqual(await worker.fire(asked), asked)
})

test('a provider that needs a key is not called before one is saved', async () => {
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('{}')
  }
  try {
    const worker = await mountWorker(keyedSettings)
    assert.deepEqual(await worker.fire(asked), asked)
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = real
  }
})

test('a provider error offers nothing and logs the status only', async () => {
  const restore = stubFetch(500, { error: 'secret prompt echo' })
  try {
    const worker = await mountWorker()
    assert.deepEqual(await worker.fire(asked), asked)
    assert.deepEqual(worker.logs, ['completion failed: provider answered HTTP 500'])
  } finally {
    restore()
  }
})

test('key.set stores the trimmed key as a secret and status.get reports it', async () => {
  const worker = await mountWorker(keyedSettings)
  assert.equal(((await worker.request('status.get')) as Json).hasKey, false)
  assert.deepEqual(await worker.request('key.set', { key: ' sk-1 ' }), { hasKey: true })
  assert.equal(worker.secrets.apiKey, 'sk-1')
  assert.equal(((await worker.request('status.get')) as Json).hasKey, true)
  assert.deepEqual(await worker.request('key.set', { key: '' }), { hasKey: false })
  assert.equal('apiKey' in worker.secrets, false)
})

test('provider.test explains a missing setup instead of throwing', async () => {
  const worker = await mountWorker({ ...baseSettings, model: '' })
  const result = (await worker.request('provider.test')) as { ok: boolean; message: string }
  assert.equal(result.ok, false)
  assert.match(result.message, /base URL/)
})

test('provider.test asks for the key before calling a provider that needs one', async () => {
  const worker = await mountWorker(keyedSettings)
  const result = (await worker.request('provider.test')) as { ok: boolean; message: string }
  assert.equal(result.ok, false)
  assert.match(result.message, /API key/)
})

test('provider.test explains a rejected key and what to do', async () => {
  const restore = stubFetch(401, {})
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'bad' })
    const result = (await worker.request('provider.test')) as { ok: boolean; message: string }
    assert.equal(result.ok, false)
    assert.match(result.message, /rejected the key/)
  } finally {
    restore()
  }
})

test('provider.test succeeds with the time it took', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: 'a + b' } }] })
  try {
    const worker = await mountWorker()
    const result = (await worker.request('provider.test')) as { ok: boolean; ms: number }
    assert.equal(result.ok, true)
    assert.equal(typeof result.ms, 'number')
  } finally {
    restore()
  }
})

test('the status item is green with the latency after a suggestion', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    await worker.fire(asked)
    const status = await worker.lastStatus()
    assert.equal(status?.tone, 'success')
    assert.match(String(status?.text), /^\d+\.\ds$/)
    assert.match(String(status?.tooltip), /1 shown/)
  } finally {
    restore()
  }
})

test('the status item is yellow and points to the panel when setup is incomplete', async () => {
  const worker = await mountWorker({ ...baseSettings, model: '' })
  const status = await worker.lastStatus()
  assert.equal(status?.tone, 'warning')
  assert.match(String(status?.tooltip), /Autocomplete panel/)
})

test('a provider that needs a key stays in setup until a key is saved', async () => {
  const worker = await mountWorker(keyedSettings)
  assert.equal((await worker.lastStatus())?.tone, 'warning')
  await worker.request('key.set', { key: 'sk-1' })
  assert.equal((await worker.lastStatus())?.tone, 'success')
})

test('the status item is grey when off and red after a failed request', async () => {
  const off = await mountWorker({ ...baseSettings, enabled: false })
  assert.equal((await off.lastStatus())?.tone, 'neutral')

  const restore = stubFetch(500, {})
  try {
    const worker = await mountWorker()
    await worker.fire(asked)
    const status = await worker.lastStatus()
    assert.equal(status?.tone, 'danger')
    assert.match(String(status?.tooltip), /HTTP 500/)
  } finally {
    restore()
  }
})

test('previous on and off choices migrate once and a saved manual choice survives restart', async () => {
  for (const enabled of [true, false]) {
    const worker = await mountWorker({ ...baseSettings, enabled })
    assert.equal(worker.settings.completionMode, enabled ? 'auto' : 'off')
    const reopened = await mountWorker({ ...worker.settings, completionMode: 'manual' })
    assert.equal(reopened.settings.completionMode, 'manual')
  }
})

test('manual-only gates automatic requests and preserves the next edit setting', async (t) => {
  const worker = await mountWorker({ ...baseSettings, completionMode: 'manual' })
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'answer' } }] }))
  assert.equal((await worker.fire(asked)).suggestion, '')
  await worker.request('edits.predict', predictInput)
  assert.equal(network.mock.callCount(), 0)
  assert.equal((await worker.fire({ ...asked, manual: true })).suggestion, 'answer')
  worker.settings.nextEdit = true
  await worker.request('edits.predict', predictInput)
  assert.equal(network.mock.callCount(), 2)
})

test('turning the mode off cancels a pending AI next edit and discards its late response', async (t) => {
  const worker = await mountWorker({ ...baseSettings, nextEdit: true })
  const started = Promise.withResolvers<AbortSignal>()
  const response = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    started.resolve(init.signal!)
    return response.promise
  })
  const result = worker.request('edits.predict', predictInput)
  const signal = await started.promise
  worker.settings.completionMode = 'off'
  worker.emit('settings.changed', { key: 'completionMode' })
  assert.ok(signal.aborted)
  response.resolve(Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] }))
  assert.deepEqual(await result, { edit: null })
})

test('the toggle command flips enabled and updates the status item', async () => {
  const worker = await mountWorker()
  assert.equal(await worker.command('toggle'), 'Autocomplete is off.')
  assert.equal(worker.settings.completionMode, 'off')
  assert.equal((await worker.lastStatus())?.tone, 'neutral')
  assert.equal(await worker.command('toggle'), 'Autocomplete is on.')
  assert.equal(worker.settings.completionMode, 'auto')
})

test('a timeout shows as slow on the status item and is not logged', async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  try {
    const worker = await mountWorker()
    assert.deepEqual(await worker.fire(asked), asked)
    const status = await worker.lastStatus()
    assert.equal(status?.tone, 'warning')
    assert.equal(status?.text, 'slow')
    assert.deepEqual(worker.logs, [])
  } finally {
    globalThis.fetch = real
  }
})

test('the next uncached completion uses the newly saved timeout for either provider', async (t) => {
  let timer: AbortController
  const deadline = t.mock.method(AbortSignal, 'timeout', () => {
    timer = new AbortController()
    return timer.signal
  })
  t.mock.method(globalThis, 'fetch', async () => {
    const error = new DOMException('Timed out', 'TimeoutError')
    timer.abort(error)
    throw error
  })
  for (const worker of [await mountWorker(), await mountPlanWorker(planChoice)]) {
    worker.settings.completionTimeoutMs = 60001
    await worker.fire(asked)
    assert.deepEqual(deadline.mock.calls.at(-1)?.arguments, [1800])

    worker.settings.completionTimeoutMs = 10000
    await worker.fire(asked)
    assert.deepEqual(deadline.mock.calls.at(-1)?.arguments, [10000])
    assert.equal((await worker.request('status.get') as Json).lastTimeoutMs, 10000)
    assert.match(String((await worker.lastStatus())?.tooltip), /within 10 s/)
  }
})

test('the same failure is logged once, not on every typing pause', async () => {
  const restore = stubFetch(500, {})
  try {
    const worker = await mountWorker()
    await worker.fire(asked)
    await worker.fire({ ...asked, prefix: 'const y = ' })
    assert.equal(worker.logs.length, 1)
  } finally {
    restore()
  }
})

test('the status item and commands speak Portuguese when Orca does', async () => {
  const worker = await mountWorker({ ...baseSettings, model: '' }, {}, 'pt-BR')
  assert.match(String((await worker.lastStatus())?.tooltip), /Falta configurar/)
  assert.equal(await worker.command('toggle'), 'Autocomplete desligado.')
})

test('the panel is told about every status change', async () => {
  const worker = await mountWorker({ ...baseSettings, enabled: false })
  await worker.lastStatus()
  assert.equal(worker.posts.at(-1)?.event, 'status.changed')
  assert.equal((worker.posts.at(-1)?.payload as Json).state, 'off')
})

function stubModelsFetch(): { seen: { url: string; headers: Record<string, string> }[]; restore: () => void } {
  const real = globalThis.fetch
  const seen: { url: string; headers: Record<string, string> }[] = []
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, headers: init.headers })
    return new Response(JSON.stringify({ data: [{ id: 'b-model' }, { id: 'a-model' }, { id: 'text-embedding-3' }] }))
  }) as never
  return { seen, restore: () => void (globalThis.fetch = real) }
}

test('models.list uses the saved key when the draft is blank and lists code models sorted', async () => {
  const { seen, restore } = stubModelsFetch()
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    const result = (await worker.request('models.list', { format: 'openai', baseUrl: 'https://api.openai.com/v1', key: '' })) as { ok: boolean; models: string[] }
    assert.deepEqual(result.models, ['a-model', 'b-model'])
    assert.equal(seen[0].url, 'https://api.openai.com/v1/models')
    assert.equal(seen[0].headers.authorization, 'Bearer saved')
  } finally {
    restore()
  }
})

test('models.list prefers the key being typed, so a model can be picked before saving', async () => {
  const { seen, restore } = stubModelsFetch()
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.list', { format: 'openai', baseUrl: 'https://api.openai.com/v1', key: ' typed ' })
    assert.equal(seen[0].headers.authorization, 'Bearer typed')
    assert.equal(worker.secrets.apiKey, 'saved')
  } finally {
    restore()
  }
})

test('models.list explains a rejected key and refuses an address that is not http(s)', async () => {
  const restore = stubFetch(401, {})
  try {
    const worker = await mountWorker(keyedSettings)
    const denied = (await worker.request('models.list', { format: 'openai', baseUrl: 'https://api.openai.com/v1', key: 'bad' })) as { ok: boolean; message: string }
    assert.equal(denied.ok, false)
    assert.match(denied.message, /rejected the key/)
    const bad = (await worker.request('models.list', { format: 'openai', baseUrl: 'ftp://x', key: '' })) as { ok: boolean; message: string }
    assert.equal(bad.ok, false)
    assert.match(bad.message, /base URL/)
  } finally {
    restore()
  }
})

test('models.list never sends the saved key to a different address than the one it was saved for', async () => {
  const { seen, restore } = stubModelsFetch()
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.list', { format: 'openai', baseUrl: 'https://openrouter.ai/api/v1', key: '' })
    await worker.request('models.list', { format: 'anthropic', baseUrl: 'https://api.openai.com/v1', key: '' })
    assert.equal(seen.length, 2)
    for (const call of seen) {
      assert.equal('authorization' in call.headers, false)
      assert.equal('x-api-key' in call.headers, false)
    }
  } finally {
    restore()
  }
})

test('models.list still uses the saved key for the saved address, however it is written', async () => {
  const { seen, restore } = stubModelsFetch()
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.list', { format: 'openai', baseUrl: ' HTTPS://API.openai.com/v1/ ', key: '' })
    assert.equal(seen[0].headers.authorization, 'Bearer saved')
  } finally {
    restore()
  }
})

test('models.list sends no key at all to a server that needs none, even a typed one', async () => {
  const { seen, restore } = stubModelsFetch()
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.list', { format: 'ollama', baseUrl: 'http://localhost:11434/v1', key: 'typed' })
    assert.equal('authorization' in seen[0].headers, false)
  } finally {
    restore()
  }
})

test('a key saved for one provider is not used for another, and not even counted as saved', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker(keyedSettings)
    await worker.request('key.set', { key: 'sk-openai' })
    assert.equal(((await worker.request('status.get')) as Json).hasKey, true)
    worker.settings.baseUrl = 'https://openrouter.ai/api/v1'
    assert.equal(((await worker.request('status.get')) as Json).hasKey, false)
    assert.equal(((await worker.request('status.get')) as Json).state, 'setup')
    assert.deepEqual(await worker.fire(asked), asked)
  } finally {
    restore()
  }
})

test('a key saved before keys were pinned is adopted by the provider configured now', async () => {
  const worker = await mountWorker(keyedSettings, { apiKey: 'old' })
  await worker.lastStatus()
  assert.equal(worker.store.get('keyAddress'), 'https://api.openai.com/v1')
  assert.equal(((await worker.request('status.get')) as Json).hasKey, true)
})

type BenchResult = { model: string; ok: boolean; ms: number | null }

/** Answers by the model named in the request: a text, an HTTP error, or nothing at all. */
function stubBenchFetch(byModel: Record<string, string | number>): {
  seen: { model: string; headers: Record<string, string> }[]
  restore: () => void
} {
  const real = globalThis.fetch
  const seen: { model: string; headers: Record<string, string> }[] = []
  globalThis.fetch = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
    const model = JSON.parse(init.body).model as string
    seen.push({ model, headers: init.headers })
    const answer = byModel[model]
    if (typeof answer === 'number') {
      return new Response('{}', { status: answer })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: answer ?? '' } }] }))
  }) as never
  return { seen, restore: () => void (globalThis.fetch = real) }
}

const benchAsk = { format: 'openai', baseUrl: 'https://api.openai.com/v1', key: '' }

test('models.bench times each model and marks failures, empty answers and prose as not ok', async () => {
  const { restore } = stubBenchFetch({ good: 'a + b;', empty: '', prose: 'Sure! Here is the code', down: 500 })
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    const { results } = (await worker.request('models.bench', { ...benchAsk, models: ['good', 'empty', 'prose', 'down'] })) as { results: BenchResult[] }
    const byModel = Object.fromEntries(results.map((r) => [r.model, r]))
    assert.equal(byModel.good.ok, true)
    assert.equal(typeof byModel.good.ms, 'number')
    assert.deepEqual([byModel.empty.ok, byModel.empty.ms === null], [false, false])
    assert.deepEqual([byModel.prose.ok, byModel.prose.ms === null], [false, false])
    assert.deepEqual(byModel.down, { model: 'down', ok: false, ms: null })
  } finally {
    restore()
  }
})

test('models.bench times at most four models per request, so a client cannot fan out', async () => {
  const { seen, restore } = stubBenchFetch({})
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.bench', { ...benchAsk, models: ['a', 'b', 'c', 'd', 'e', 'f'] })
    assert.equal(seen.length, 4)
  } finally {
    restore()
  }
})

test('models.bench never sends the saved key to another address, nor any key to a server that needs none', async () => {
  const { seen, restore } = stubBenchFetch({ m: 'a + b' })
  try {
    const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
    await worker.request('models.bench', { format: 'openai', baseUrl: 'https://openrouter.ai/api/v1', key: '', models: ['m'] })
    await worker.request('models.bench', { format: 'ollama', baseUrl: 'http://localhost:11434/v1', key: 'typed', models: ['m'] })
    await worker.request('models.bench', { ...benchAsk, models: ['m'] })
    assert.equal('authorization' in seen[0].headers, false)
    assert.equal('authorization' in seen[1].headers, false)
    assert.equal(seen[2].headers.authorization, 'Bearer saved')
  } finally {
    restore()
  }
})

test('models.bench refuses an address that is not http(s)', async () => {
  const worker = await mountWorker(keyedSettings, { apiKey: 'saved' })
  const answer = (await worker.request('models.bench', { format: 'openai', baseUrl: 'ftp://x', key: '', models: ['m'] })) as { results: BenchResult[]; message: string }
  assert.deepEqual(answer.results, [])
  assert.match(answer.message, /base URL/)
})

type Usage = { usage: Record<string, { ms: number; uses: number }> }
const usageFor = (worker: Awaited<ReturnType<typeof mountWorker>>, baseUrl: string) =>
  worker.request('models.usage', { baseUrl }) as Promise<Usage>

test('real suggestions are timed per model, and models.usage answers with their median', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    for (const prefix of ['a ', 'b ', 'c ']) {
      await worker.fire({ ...asked, prefix })
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    const { usage } = await usageFor(worker, 'http://localhost:11434/v1')
    assert.equal(usage.m.uses, 3)
    assert.equal(typeof usage.m.ms, 'number')
  } finally {
    restore()
  }
})

test('models.usage only reports what was measured against the asked address', async () => {
  const restore = stubFetch(200, { choices: [{ message: { content: '42' } }] })
  try {
    const worker = await mountWorker()
    await worker.fire(asked)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual((await usageFor(worker, 'https://api.openai.com/v1')).usage, {})
    assert.equal(Object.keys((await usageFor(worker, 'http://localhost:11434/v1')).usage).length, 1)
  } finally {
    restore()
  }
})

test('a timeout is recorded as a slow sample, so a slow model never looks fast', async () => {
  const real = globalThis.fetch
  globalThis.fetch = (async (_url: string, init: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))) as never
  // Why: AbortSignal.timeout does not keep Node running, and in a test nothing else does (Orca's link does in the worker).
  const keepAlive = setInterval(() => undefined, 1000)
  try {
    const worker = await mountWorker()
    await worker.fire(asked)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const { usage } = await usageFor(worker, 'http://localhost:11434/v1')
    assert.equal(usage.m.ms, 1800)
    const { summary } = await worker.request('stats.get') as StatsAnswer
    assert.deepEqual([summary.timeout, summary.samples, summary.cancelled], [1, 0, 0])
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = real
  }
})

type Destination = { destination: string; host: string }
const destinationOf = async (settings: Json, secrets: Record<string, string> = {}): Promise<Destination> =>
  (await (await mountWorker(settings, secrets)).request('status.get')) as Destination

// Why this matters: it is the one thing a person most wants to know about a provider, so it must never be wrong.
test('the status says where the code goes: nowhere, this computer, or a server elsewhere', async () => {
  const ollamaHere = { ...baseSettings, format: 'ollama', baseUrl: 'http://localhost:11434/v1' }
  assert.equal((await destinationOf(ollamaHere)).destination, 'local')
  assert.equal((await destinationOf({ ...ollamaHere, baseUrl: 'http://127.0.0.1:11434/v1' })).destination, 'local')
  assert.equal((await destinationOf({ ...ollamaHere, baseUrl: 'http://[::1]:11434/v1' })).destination, 'local')
  // A server elsewhere on the network is not this computer.
  assert.deepEqual(await destinationOf({ ...ollamaHere, baseUrl: 'http://192.168.1.5:11434/v1' }).then((d) => [d.destination, d.host]), ['remote', '192.168.1.5:11434'])
  const openaiThere = { ...baseSettings, format: 'openai', baseUrl: 'https://api.openai.com/v1' }
  assert.equal((await destinationOf(openaiThere, { apiKey: 'k' })).destination, 'remote')
})

test('nothing is said to be sent when the AI is off or cannot ask yet', async () => {
  const openaiThere = { ...baseSettings, format: 'openai', baseUrl: 'https://api.openai.com/v1' }
  assert.equal((await destinationOf({ ...openaiThere, enabled: false }, { apiKey: 'k' })).destination, 'none', 'switched off')
  assert.equal((await destinationOf(openaiThere)).destination, 'none', 'a provider that needs a key, without one')
  assert.equal((await destinationOf({ enabled: true, format: 'openai', baseUrl: '', model: '' })).destination, 'none', 'not set up')
})

// The next edit: off until the person turns it on, chat providers only, spaced out, and silent when it fails.
const predictInput = {
  path: 'a.ts',
  languageId: 'typescript',
  startLine: 1,
  text: 'const amount = 1\nreturn total',
  recent: [{ line: 1, before: 'const total = 1', after: 'const amount = 1' }]
}
const proposal = { line: 2, old: 'return total', new: 'return amount' }

function countingFetch(body: unknown): { calls: () => number; restore: () => void } {
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => (calls += 1, new Response(JSON.stringify(body)))
  return { calls: () => calls, restore: () => void (globalThis.fetch = real) }
}
const chatAnswer = (content: string) => ({ choices: [{ message: { content } }] })

test('the next edit asks nothing of the provider until the setting is turned on', async () => {
  const fetchSpy = countingFetch(chatAnswer(JSON.stringify(proposal)))
  try {
    const worker = await mountWorker()
    assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: null })
    assert.equal(fetchSpy.calls(), 0)
  } finally {
    fetchSpy.restore()
  }
})

test('with the setting on, a chat provider gives an edit that holds up', async () => {
  const fetchSpy = countingFetch(chatAnswer(JSON.stringify(proposal)))
  try {
    const worker = await mountWorker({ ...baseSettings, nextEdit: true })
    assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: proposal })
    assert.equal(fetchSpy.calls(), 1)
  } finally {
    fetchSpy.restore()
  }
})

test('the next edit is not asked of a provider that only fills in the middle', async () => {
  const fetchSpy = countingFetch({ response: JSON.stringify(proposal) })
  try {
    const worker = await mountWorker({ ...baseSettings, format: 'ollama', nextEdit: true })
    assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: null })
    assert.equal(fetchSpy.calls(), 0)
  } finally {
    fetchSpy.restore()
  }
})

test('asks are spaced out, so a burst of edits costs one request, not one per pause', async () => {
  const fetchSpy = countingFetch(chatAnswer(JSON.stringify(proposal)))
  try {
    const worker = await mountWorker({ ...baseSettings, nextEdit: true })
    await worker.request('edits.predict', predictInput)
    assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: null })
    assert.equal(fetchSpy.calls(), 1)
  } finally {
    fetchSpy.restore()
  }
})

test('a request that is not the shape it promises is turned away before anything is asked or logged', async () => {
  const fetchSpy = countingFetch(chatAnswer(JSON.stringify(proposal)))
  try {
    const worker = await mountWorker({ ...baseSettings, nextEdit: true })
    assert.deepEqual(await worker.request('edits.predict', { ...predictInput, text: 7 }), { edit: null })
    assert.equal(fetchSpy.calls(), 0)
    assert.equal(worker.logs.length, 0)
  } finally {
    fetchSpy.restore()
  }
})

test('a failing provider gives no edit, no error to the editor, and one line in the log', async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 500 })
  try {
    const worker = await mountWorker({ ...baseSettings, nextEdit: true })
    assert.deepEqual(await worker.request('edits.predict', predictInput), { edit: null })
    assert.ok(worker.logs.some((line) => line.includes('next edit failed')), 'the failure is in the log')
  } finally {
    globalThis.fetch = real
  }
})

test('only chat code sends related declarations and a changed declaration misses the cache', async (t) => {
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    bodies.push(String(options.body))
    return url.endsWith('/responses') ? planAnswer('answer') : Response.json({ choices: [{ message: { content: 'answer' } }] })
  })
  for (const worker of [await mountWorker(), await mountPlanWorker(planChoice)]) {
    bodies.length = 0
    for (const related of ['import First', 'import Second']) {
      assert.equal((await worker.fire({ ...asked, related })).suggestion, 'answer')
      assert.ok(bodies.at(-1)?.includes(related))
    }
    await worker.fire({ ...asked, related: 'import Second' })
    assert.equal(bodies.length, 2)
    await worker.fire({ ...asked, related: 'sk-' + 'a'.repeat(35) })
    assert.equal(bodies.length, 2)
    await worker.fire({ ...asked, languageId: 'markdown', related: 'import Hidden' })
    assert.equal(bodies.length, 3)
    assert.ok(!bodies[2].includes('import Hidden'))
  }
  const fim = await mountWorker({ ...baseSettings, format: 'ollama' })
  bodies.length = 0
  await fim.fire({ ...asked, related: 'sk-' + 'a'.repeat(35) })
  assert.equal(bodies.length, 1)
  assert.equal(JSON.parse(bodies[0]).prompt, asked.prefix)
})

test('only a sent request yielding no suggestion counts as empty', async (t) => {
  const worker = await mountWorker()
  const net = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [] }))
  await worker.fire({ ...asked, prefix: 'const token = "sk-abcdefghijklmnopqrstuvwxyz0123456789"' })
  await worker.fire(asked)
  assert.equal(net.mock.callCount(), 1)
  const { summary } = await worker.request('stats.get') as StatsAnswer
  assert.deepEqual([summary.empty, summary.samples, summary.timeout, summary.cancelled], [1, 0, 0, 0])
})

test('a rejected plan generation waits for the next trigger before using a refreshed token', async (t) => {
  const worker = await mountPlanWorker(planChoice)
  const key = `chatgpt.profile.${planProfileId}`
  worker.secrets[key] = JSON.stringify({ ...JSON.parse(worker.secrets[key]), refresh: 'refresh' })
  const authorizations: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/responses')) {
      const bearer = new Headers(init.headers).get('authorization')!
      authorizations.push(bearer)
      return bearer === 'Bearer fresh' ? planAnswer('restored') : new Response(null, { status: 401 })
    }
    return Response.json({ access_token: 'fresh', expires_in: 3600, token_type: 'Bearer' })
  })
  assert.equal((await worker.fire(asked)).suggestion, '')
  assert.deepEqual(authorizations, ['Bearer test-access'])
  assert.equal((await worker.request('stats.get') as StatsAnswer).summary.samples, 0)
  assert.equal((await worker.fire(asked)).suggestion, 'restored')
  assert.deepEqual(authorizations, ['Bearer test-access', 'Bearer fresh'])
  assert.equal((await worker.request('stats.get') as StatsAnswer).summary.samples, 1)
})

test('plan timing records the first nonempty text before returning the completed suggestion', async (t) => {
  const worker = await mountPlanWorker(planChoice)
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const connected = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { connected.resolve(controller) }
  })))
  const fetchSuggestion = worker.fire(asked)
  const stream = await connected.promise
  const send = async (elapsed: number, frame: string) => {
    now = 100 + elapsed
    stream.enqueue(new TextEncoder().encode(frame + '\n\n'))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const summary = async () => (await worker.request('stats.get') as {
    summary: { firstText: { p50: number | null; p95: number | null; samples: number }; samples: number; p50: number | null }
  }).summary
  await send(10, ': heartbeat')
  await send(20, 'data: {"type":"response.output_text.delta","delta":""}')
  assert.equal((await summary()).firstText.samples, 0)
  await send(35, 'data: {"type":"response.output_text.delta","delta":" "}')
  await send(70, 'data: {"type":"response.output_text.delta","delta":"foo"}')
  assert.deepEqual((await summary()).firstText, { p50: 35, p95: 35, samples: 1 })
  assert.equal((await summary()).samples, 0)
  await send(90, 'data: {"type":"response.completed","response":{"status":"completed"}}')
  assert.equal((await fetchSuggestion).suggestion.trim(), 'foo')
  assert.equal((await summary()).p50, 90)
})

test('workspace signature lookup is opt-in and shares the one generation deadline', async (t) => {
  let signature: string | undefined = 'type Payload = number'
  let budget: AbortSignal | undefined
  const lookup = t.mock.method(LspManager.prototype, 'workspaceSignature', async (_session, _prefix, _cursor, _version, signal) => {
    budget = signal
    return signature
  })
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url, options: RequestInit) => {
    if (budget) assert.equal(options.signal, budget)
    bodies.push(String(options.body))
    return Response.json({ choices: [{ message: { content: 'answer' } }] })
  })
  const event = { ...asked, related: 'import Payload', cursor: { line: 0, character: asked.prefix.length }, modelVersion: 1 }
  await (await mountWorker()).fire(event)
  assert.equal(lookup.mock.callCount(), 0)
  const worker = await mountWorker({ ...baseSettings, workspaceSignatures: true })
  await worker.fire(event)
  assert.ok(bodies[1].includes(signature))
  signature = undefined
  await worker.fire(event)
  assert.ok(bodies[2].includes('import Payload'))
  signature = 'type Secret = "sk-' + 'a'.repeat(36) + '"'
  await worker.fire(event)
  assert.equal(bodies.length, 3)
})

test('the outgoing prompt carries the complete workspace type alias or just the same-file context', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-alias-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = join(dir, 'types.ts')
  const source = join(dir, 'use.ts')
  await writeFile(source, 'const item: Payload = ')
  const location = { uri: pathToFileURL(target).href, range: { start: { line: 0, character: 12 } } }
  t.mock.method(LspManager.prototype, 'workspaceSignature', () => signatureAt(dir, pathToFileURL(source).href, location, 'Payload'))
  const prompts: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages.at(-1).content)
    return Response.json({ choices: [{ message: { content: 'answer' } }] })
  })
  const worker = await mountWorker({ ...baseSettings, workspaceSignatures: true })
  const event = { ...asked, related: 'import Payload', cursor: { line: 0, character: asked.prefix.length }, modelVersion: 1 }
  const alias = 'export type Payload = { id: string; tags?: string[] }'
  await writeFile(target, alias)
  await worker.fire(event)
  assert.ok(prompts[0].includes(alias))
  for (const declaration of ['export type Payload = {\n id: string\n}', alias + ' const unrelated = 42', alias.padStart(501)]) {
    await writeFile(target, declaration)
    await worker.fire({ ...event, suffix: declaration.length.toString() })
    assert.ok(prompts.at(-1)?.includes('import Payload'))
    assert.ok(!prompts.at(-1)?.includes('export type Payload'))
  }
})

test('Copilot only replaces the current provider after a usable completion and survives restart', async t => {
  const { Copilot } = await import('./copilot.ts')
  let answer = ''
  t.mock.method(Copilot.prototype, 'complete', async () => answer)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'existingAnswer' } }] }))
  const worker = await mountWorker()
  assert.equal((await worker.request('copilot.activate') as Json).ok, false)
  assert.equal((await worker.fire(asked)).suggestion, 'existingAnswer')
  answer = 'fromCopilot'
  assert.equal((await worker.request('copilot.activate') as Json).ok, true)
  const reopened = await mountWorker({ ...baseSettings, nextEdit: true }, {}, 'en', Object.fromEntries(worker.store))
  assert.equal((await reopened.request('plan.status') as Json).copilot, true)
  assert.equal((await reopened.fire(asked)).suggestion, answer)
  assert.deepEqual(await reopened.request('edits.predict', predictInput), { edit: null })
  assert.equal((await reopened.request('plan.activateApi') as Json).ok, true)
  assert.equal((await reopened.fire(asked)).suggestion, 'existingAnswer')
})
