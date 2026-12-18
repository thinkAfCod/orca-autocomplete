import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { Copilot } from './copilot.ts'

const ctx = { path: 'untitled.ts', languageId: 'typescript', prefix: 'function f() {\n  ret', suffix: ';' }

// Exercise the actual stdio framing and cancellation without network access or a signed-in account.
const fixture = `
import { RpcConnection } from './src/lsp/jsonrpc.ts'
let doc, loggedIn = false
const rpc = new RpcConnection(frame => process.stdout.write(frame), {
  onNotification(method, params) {
    if (method === 'textDocument/didOpen') doc = params.textDocument
    if (method === 'textDocument/didClose') doc = null
  },
  onRequest(method, params) {
    if (method === 'initialize') return { capabilities: {} }
    if (method === 'signIn') return loggedIn ? { user: 'ok' } : { userCode: 'TEST-CODE', command: { command: 'github.copilot.finishDeviceFlow', arguments: [] } }
    if (method === 'workspace/executeCommand') loggedIn = params.command === 'github.copilot.finishDeviceFlow'
    if (method !== 'textDocument/inlineCompletion') return null
    if (doc.uri !== params.textDocument.uri || doc.version !== params.textDocument.version || doc.text.length > 8000) throw Error()
    if (doc.text.startsWith('wait')) return new Promise(() => {})
    if (doc.text.length === 8000) return [{ insertText: 'bounded' }]
    if (params.position.line !== 1 || params.position.character !== 5 || params.context.triggerKind !== 1) throw Error()
    const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } }
    return { items: [{ insertText: 'wrong;', range }, { insertText: 'return 42;', range }] }
  }
})
process.stdin.on('data', data => rpc.feed(data))
`

test('Copilot signs in, limits context and converts only insertion-compatible ranges', async t => {
  let count = 0
  const client = new Copilot(() => {
    count++
    return spawn(process.execPath, ['--input-type=module', '-e', fixture])
  })
  t.after(() => client.dispose())
  const signal = AbortSignal.timeout(3000)
  assert.equal(await client.complete({ ...ctx, prefix: 'sk-' + 'a'.repeat(40) }, signal), '')
  assert.equal(count, 0)
  assert.equal(await client.login(), 'TEST-CODE')
  assert.equal(await client.login(), '')
  assert.equal(await client.complete({ ...ctx, manual: true }, signal), 'urn 42')
  assert.equal(await client.complete({ ...ctx, prefix: ' '.repeat(7000), suffix: ' '.repeat(3000) }, signal), 'bounded')
  assert.equal(count, 1)
})

test('cancelling one Copilot request leaves the other editor running', async t => {
  const client = new Copilot(() => spawn(process.execPath, ['--input-type=module', '-e', fixture]))
  t.after(() => client.dispose())
  const controller = new AbortController()
  const pending = client.complete({ ...ctx, prefix: 'wait' }, controller.signal)
  const other = client.complete({ ...ctx, manual: true }, AbortSignal.timeout(3000))
  assert.equal(await other, 'urn 42')
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('a missing server or cancelled startup can be retried', async t => {
  let attempts = 0
  const client = new Copilot(() => {
    attempts++
    if (attempts === 1) return spawn('orca-test-missing-copilot-executable', [])
    if (attempts === 2) return spawn(process.execPath, ['-e', 'process.stdin.resume()'])
    return spawn(process.execPath, ['--input-type=module', '-e', fixture])
  })
  t.after(() => client.dispose())
  await assert.rejects(client.login())
  await assert.rejects(client.complete(ctx, AbortSignal.timeout(50)), { name: 'TimeoutError' })
  assert.equal(await client.complete({ ...ctx, manual: true }, AbortSignal.timeout(3000)), 'urn 42')
})
