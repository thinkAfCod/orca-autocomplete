import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listPlanModels, respondWithPlan, PlanResponseError, PLAN_BASE_URL } from './chatgpt-responses.ts'

const signal = () => new AbortController().signal
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`
const delta = (value: string) => frame({ type: 'response.output_text.delta', delta: value })
const completed = frame({ type: 'response.completed', response: { status: 'completed' } })
function stream(chunks: string[], cancel?: () => void) {
  return new Response(new ReadableStream({
    start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close() },
    cancel
  }), { headers: { 'content-type': 'text/event-stream' } })
}
const fetchResponse = (response: Response): typeof fetch => async () => response
const run = (response: Response, abortSignal = signal()) => respondWithPlan('secret', 'account-model', 'system', 'user', abortSignal, fetchResponse(response))
const errorCode = (code: string) => (error: unknown) => error instanceof PlanResponseError && error.code === code

test('catalog uses only official account model list, preserving labels and ordering', async () => {
  const controller = new AbortController()
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(url, `${PLAN_BASE_URL}/models`)
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.signal, controller.signal)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer secret')
    return Response.json({ models: [
      { slug: 'z', display_name: 'First', visibility: 'list' },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
      null, { slug: 'bad', visibility: 'list' },
      { slug: 'a', display_name: 'Second', visibility: 'list' }
    ] })
  }
  assert.deepEqual(await listPlanModels('secret', controller.signal, fetchImpl), [{ id: 'z', label: 'First' }, { id: 'a', label: 'Second' }])
  await assert.rejects(listPlanModels('secret', signal(), fetchResponse(Response.json({ data: [{ id: 'wrong' }] }))), errorCode('invalid_response'))
})

test('Responses sends only supported fields and requires completed inference across chunk boundaries', async () => {
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(url, `${PLAN_BASE_URL}/responses`)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: 'account-model', instructions: 'system', input: [{ role: 'user', content: 'user' }], store: false, stream: true
    })
    const text = `: heartbeat\r\n\r\n${delta('你')}${delta('好')}${completed}`
    return stream(Array.from(text))
  }
  assert.equal(await respondWithPlan('secret', 'account-model', 'system', 'user', signal(), fetchImpl), '你好')
})

test('HTTP quota errors preserve safe codes and request ids without remote messages', async () => {
  const response = Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'secret model output' } }, { status: 429, headers: { 'x-request-id': 'req_safe-123' } })
  await assert.rejects(run(response), error => {
    assert.ok(error instanceof PlanResponseError)
    assert.equal(error.status, 429)
    assert.equal(error.code, 'subscription_sharing_usage_limit_exceeded')
    assert.equal(error.requestId, 'req_safe-123')
    assert.ok(!String(error).includes('secret'))
    return true
  })
  await assert.rejects(run(Response.json({ error: { code: 'secret prompt', message: 'secret' } }, { status: 400 })), errorCode('invalid_response'))
})

test('a completed event stream is accepted when the response does not advertise SSE', async () => {
  for (const headers of [{}, { 'content-type': 'application/octet-stream' }]) {
    const bytes = new TextEncoder().encode(delta('suggestion') + completed)
    assert.equal(await run(new Response(bytes, { headers })), 'suggestion')
  }
  await assert.rejects(run(new Response(new TextEncoder().encode(delta('partial')))), PlanResponseError)
})

test('partial output is discarded on quota failures, incomplete, explicit errors and missing completion', async () => {
  for (const code of ['subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable']) {
    await assert.rejects(run(stream([delta('partial secret'), frame({ type: 'response.failed', response: { error: { code, message: 'secret' } } })])), errorCode(code))
  }
  await assert.rejects(run(stream([delta('partial'), frame({ type: 'response.incomplete' })])), errorCode('response_incomplete'))
  await assert.rejects(run(stream([delta('partial'), frame({ type: 'error', code: 'rate_limit_exceeded' })])), errorCode('rate_limit_exceeded'))
  for (const tail of ['', 'data: [DONE]\n\n', 'data: {bad}\n\n', 'data: {}']) {
    await assert.rejects(run(stream([delta('partial'), tail])), PlanResponseError)
  }
  await assert.rejects(run(stream([frame({ type: 'response.completed', response: { status: 'failed' } })])), errorCode('invalid_completion_status'))
})

test('bounds pending SSE frames and accumulated output', async () => {
  await assert.rejects(run(stream(['data: ' + 'x'.repeat(1024 * 1024)])), errorCode('response_too_large'))
  await assert.rejects(run(stream(Array.from({ length: 5 }, () => delta('x'.repeat(250000))).concat(completed))), errorCode('response_too_large'))
})

test('cancellation interrupts a blocked reader and cancels its body', async () => {
  let cancelled = false
  const controller = new AbortController()
  const response = new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'content-type': 'text/event-stream' } })
  const pending = run(response, controller.signal)
  setTimeout(() => controller.abort(), 0)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
  let called = false
  await assert.rejects(respondWithPlan('secret', 'model', '', '', controller.signal, async () => { called = true; return stream([]) }), { name: 'AbortError' })
  assert.equal(called, false)
})

test('transport exceptions cannot leak credentials or content', async () => {
  await assert.rejects(respondWithPlan('secret', 'model', '', '', signal(), async () => { throw new Error('secret output') }), errorCode('network_error'))
  await assert.rejects(run(Response.json({ output_text: 'not streamed' })), errorCode('invalid_stream_content_type'))
})
