// The panel as a person uses it, drawn by Orca's own runtime. Run with `npm run test:panel` (it needs the
// `orca` command line; plain `node --test` cannot draw a components panel). Orca 1.4.255 on Windows fails to
// load its test kit for a plugin folder on another drive than Orca itself; run it from a copy on that drive.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostError, mockHost, mount } from 'orca/testing'
import * as panel from './panel.tsx'

const settings = { enabled: true, format: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
const status = {
  state: 'on' as const,
  lastMs: 480,
  suggested: 120,
  reason: null,
  host: 'api.openai.com',
  model: 'gpt-4o-mini',
  hasKey: true,
  destination: 'remote' as const
}
const statistics = {
  model: 'api.openai.com|gpt-4o-mini',
  since: 1_760_000_000_000,
  summary: { shown: 120, accepted: 31, partial: 9, kept: 24, undone: 7, stale: 12, p50: 480, p95: 1210, samples: 50, display: { p50: 600, p95: 1300, samples: 39 }, firstText: null, timeout: 3, cancelled: 7, empty: 4 }
}
const requests = {
  'plan.status': { profiles: [], active: null, paused: false },
  'plan.loginStatus': { pending: false },
  'status.get': status,
  'models.list': { ok: true, message: '', models: ['gpt-4o', 'gpt-4o-mini'] },
  'models.usage': { usage: {} },
  'stats.get': statistics,
  'stats.reset': {}
}

const requested = (host: ReturnType<typeof mockHost>, name: string): number =>
  host.callsOf('plugin.request').filter((call) => (call as { name: string }).name === name).length

test('Provider settings saves a numeric timeout independently of the selected provider', async () => {
  const host = mockHost({ settings, requests })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  const input = { type: 'Input', label: 'Inline completion timeout (ms)' }
  assert.equal(drawn.valueOf(input), '1800')
  await drawn.type(input, '10000 ms', { replace: true, submit: true })
  assert.equal(host.data().settings.completionTimeoutMs, undefined)
  await drawn.type(input, '10000', { replace: true })
  await drawn.press({ type: 'Button', text: 'Save timeout' })
  assert.equal(host.data().settings.completionTimeoutMs, 10000)
  await drawn.select({ type: 'Select', label: 'Provider' }, 'chatgpt-plan')
  assert.equal(drawn.valueOf(input), '10000')
  assert.equal(requested(host, 'provider.test'), 0)
  await drawn.unmount()
})

test('the statistics read as labelled numbers, with the share of what was shown and accepted', async () => {
  const drawn = await mount(panel, { host: mockHost({ settings, requests }), locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Statistics' })
  const items = drawn.find({ type: 'KeyValue' })?.props.items as { label: string; value: unknown }[]
  assert.deepEqual(
    items.map((item) => [item.label, item.value]),
    [
      ['Suggestions shown', 120],
      ['Accepted whole', '31 (26% of those shown)'],
      ['Accepted a word or a line at a time', 9],
      ['Still there after 30 s', '24 (77% of those accepted)'],
      ['Removed or changed afterwards', 7],
      ['Arrived too late to show', 12],
      ['Complete response time', '480 ms median · 95% within 1210 ms · 50 samples'],
      ['First text delta', 'Not applicable'],
      ['Time to first display', '600 ms median · 95% within 1300 ms · 39 samples'],
      ['Timed out', 3], ['Cancelled', 7], ['Empty results', 4]
    ]
  )
  assert.deepEqual([...drawn.errors, ...drawn.warnings], [])
  await drawn.unmount()
})

// Why: clearing cannot be taken back, so one stray press must not do it.
test('clearing the statistics takes two presses', async () => {
  const host = mockHost({ settings, requests })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Statistics' })
  await drawn.press({ type: 'Button', text: 'Clear statistics' })
  assert.equal(requested(host, 'stats.reset'), 0, 'the first press only arms the button')
  await drawn.press({ type: 'Button', text: 'Press again to clear them for good' })
  assert.equal(requested(host, 'stats.reset'), 1)
  assert.ok(drawn.find({ type: 'Button', text: 'Clear statistics' }), 'the button is back to asking')
  await drawn.unmount()
})

// Why: a worker that does not answer used to leave a panel that looked empty and said nothing.
test('a worker that does not answer is said, not hidden', async () => {
  const failing = { ...requests, 'status.get': () => { throw hostError('action_failed', 'worker crashed') } }
  const drawn = await mount(panel, { host: mockHost({ settings, requests: failing }), locale: 'en-US' })
  assert.ok(drawn.find({ type: 'Callout', text: /worker crashed/ }), drawn.summary().join('\n'))
  assert.equal(drawn.find({ type: 'Skeleton' }), null, 'nothing pretends to still be loading')
  await drawn.unmount()
})

// Why: saving writes three settings one after another, and each write tells the panel "settings changed". Reading the
// saved values back at that moment used to put the old model over the one just picked, so the old one was saved again.
test('the model picked in the list is the one that is saved and tested', async () => {
  const models = { ok: true, message: '', models: ['claude-haiku-4-5', 'gpt-4o', 'gpt-4o-mini'] }
  const host = mockHost({ settings, requests: { ...requests, 'models.list': models, 'provider.test': { ok: true, message: '', ms: 300 } } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  await drawn.select({ type: 'Select', label: 'Models from your provider' }, 'claude-haiku-4-5')
  await drawn.press({ type: 'Button', text: 'Save and test' })
  assert.equal(host.data().settings.model, 'claude-haiku-4-5')
  await drawn.unmount()
})

// Why: a model picked but not saved yet must survive a setting changed elsewhere, such as the on/off switch.
test('turning suggestions off and on keeps a model that was picked and not saved yet', async () => {
  const models = { ok: true, message: '', models: ['claude-haiku-4-5', 'gpt-4o', 'gpt-4o-mini'] }
  const drawn = await mount(panel, { host: mockHost({ settings, requests: { ...requests, 'models.list': models } }), locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  const picker = { type: 'Select', label: 'Models from your provider' }
  await drawn.select(picker, 'claude-haiku-4-5')
  await drawn.select({ type: 'Select', label: 'Completion mode' }, 'off')
  assert.equal(drawn.valueOf(picker), 'claude-haiku-4-5')
  await drawn.unmount()
})

// Why: the notice of a failed test used to stay for good, saying "could not connect" over suggestions that worked.
test('a failed test stops being said once suggestions work', async () => {
  const failed = { ok: false, message: 'Rate limit reached. Wait a moment or pick another model.', ms: null }
  const drawn = await mount(panel, { host: mockHost({ settings, requests: { ...requests, 'provider.test': failed } }), locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  await drawn.press({ type: 'Button', text: 'Save and test' })
  assert.ok(drawn.find({ type: 'Callout', text: /Rate limit reached/ }))
  await drawn.post('status.changed', { ...status, state: 'error', reason: failed.message })
  assert.ok(drawn.find({ type: 'Callout', text: /Rate limit reached/ }), 'still said while it is still failing')
  await drawn.post('status.changed', status)
  assert.equal(drawn.find({ type: 'Callout', text: /Rate limit reached/ }), null)
  await drawn.unmount()
})


test('ChatGPT stays a separate account and model form and failure keeps legacy settings', async () => {
  const host = mockHost({ settings, requests: {
    ...requests,
    'plan.status': { profiles: [{ id: 'account-1', label: 'Personal', ready: true }], active: null, paused: false },
    'plan.models': { models: [{ id: 'gpt-test', label: 'Test model' }] },
    'plan.activate': { ok: false, message: 'Account unavailable', ms: null }
  } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  await drawn.select({ type: 'Select', label: 'Provider' }, 'chatgpt-plan')
  assert.equal(drawn.find({ type: 'Input', label: 'API key' }), null)
  assert.equal(drawn.find({ type: 'Input', label: 'Base URL' }), null)
  assert.ok(drawn.find({ type: 'Button', text: 'Continue with ChatGPT' }))
  await drawn.select({ type: 'Select', label: 'Model' }, 'gpt-test')
  await drawn.press({ type: 'Button', text: 'Save and test' })
  assert.equal(requested(host, 'plan.activate'), 1)
  assert.equal(requested(host, 'provider.test'), 0)
  assert.deepEqual(host.data().settings, settings)
  assert.ok(drawn.find({ type: 'Callout', text: /Account unavailable/ }))
  await drawn.unmount()
})

test('a paused ChatGPT account exposes usage management and explicit retry', async () => {
  const host = mockHost({ settings, requests: {
    ...requests,
    'plan.status': { profiles: [{ id: 'account-1', label: 'Personal', ready: true }], active: { profileId: 'account-1', model: 'gpt-test' }, paused: true },
    'plan.models': { models: [{ id: 'gpt-test', label: 'Test model' }] },
    'plan.activate': { ok: false, message: 'Limit still reached', ms: null }
  } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  assert.ok(drawn.find({ type: 'Callout', text: /paused for this account/ }))
  assert.ok(drawn.find({ type: 'Button', text: 'Manage usage' }))
  assert.equal(requested(host, 'plan.activate'), 0)
  await drawn.press({ type: 'Button', text: 'Retry and test' })
  assert.equal(requested(host, 'plan.activate'), 1)
  await drawn.unmount()
})

test('saved authorizations share one account entry and Continue reconnects the selected authorization', async () => {
  const profileId = 'personal-grant'
  const anotherGrant = 'work-grant'
  const logins: unknown[] = []
  const host = mockHost({ settings, requests: {
    ...requests,
    'plan.status': {
      profiles: [
        { id: profileId, label: 'Example · personal', accountKey: 'same-user', ready: true },
        { id: anotherGrant, label: 'Example · work', accountKey: 'same-user', ready: true }
      ],
      active: { profileId: anotherGrant, model: 'gpt-test' },
      paused: false
    },
    'plan.models': { models: [{ id: 'gpt-test', label: 'Test model' }] },
    'plan.login': (input: unknown) => {
      logins.push(input)
      return { message: 'Test login response' }
    }
  } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  const account = drawn.find({ type: 'Select', label: 'ChatGPT account' })
  assert.equal((account?.props.options as unknown[])?.length, 1)
  assert.equal(drawn.valueOf({ type: 'Select', label: 'Saved authorization' }), anotherGrant)
  await drawn.press({ type: 'Button', text: 'Continue with ChatGPT' })
  await drawn.press({ type: 'Button', text: 'Add account or workspace' })
  assert.deepEqual(logins, [{ profileId: anotherGrant }, {}])
  await drawn.unmount()
})

test('switching from a ChatGPT account tests the API before clearing the active plan', async () => {
  const host = mockHost({ settings, requests: {
    ...requests,
    'plan.status': { profiles: [{ id: 'account-1', label: 'Personal', ready: true }], active: { profileId: 'account-1', model: 'gpt-test' }, paused: false },
    'plan.models': { models: [{ id: 'gpt-test', label: 'Test model' }] },
    'plan.activateApi': { ok: false, message: 'API unavailable; ChatGPT remains active', ms: null }
  } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  await drawn.select({ type: 'Select', label: 'Provider' }, 'openai')
  await drawn.press({ type: 'Button', text: 'Save and test' })
  assert.equal(requested(host, 'plan.activateApi'), 1)
  assert.equal(requested(host, 'plan.deactivate'), 0)
  assert.equal(requested(host, 'provider.test'), 0)
  assert.ok(drawn.find({ type: 'Callout', text: /ChatGPT remains active/ }))
  await drawn.unmount()
})

test('GitHub Copilot shows the device code and tests without overwriting API settings', async () => {
  const host = mockHost({ settings, requests: {
    ...requests, 'copilot.login': { code: 'ABCD-EFGH' }, 'copilot.activate': { ok: true, ms: 123, message: '' }
  } })
  const drawn = await mount(panel, { host, locale: 'en-US' })
  await drawn.toggle({ type: 'Collapsible', label: 'Provider settings' })
  await drawn.select({ type: 'Select', label: 'Provider' }, 'copilot')
  assert.equal(drawn.find({ type: 'Select', label: 'Models from your provider' }), null)
  await drawn.press({ type: 'Button', text: 'Sign in with GitHub' })
  assert.ok(drawn.find({ type: 'Text', text: /ABCD-EFGH/ }))
  await drawn.press({ type: 'Button', text: 'Save and test' })
  assert.equal(requested(host, 'copilot.activate'), 1)
  assert.equal(requested(host, 'key.set'), 0)
  assert.equal(host.data().settings.model, settings.model)
  await drawn.unmount()
})
