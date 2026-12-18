export const PLAN_BASE_URL = 'https://api.openai.com/v1'
export type PlanModel = { id: string; label: string }

// Never expose remote messages: they can contain prompts, credentials, or model output.
const SAFE_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_not_eligible', 'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported', 'subscription_sharing_invalid_user',
  'subscription_sharing_user_unavailable', 'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
  'insufficient_quota', 'rate_limit_exceeded', 'invalid_api_key', 'invalid_token',
  'token_expired', 'model_not_found', 'permission_denied', 'invalid_request_error',
  'server_error', 'authentication_error', 'response_failed', 'response_incomplete',
  'invalid_response', 'stream_interrupted', 'response_too_large', 'network_error',
  'invalid_stream_content_type', 'missing_response_body', 'invalid_stream_event',
  'invalid_output_delta', 'invalid_completion_status', 'missing_completion_status'
])
export class PlanResponseError extends Error {
  readonly code: string
  readonly status: number
  readonly requestId?: string
  constructor(code: unknown, status: number, requestId?: string) {
    const safe = typeof code === 'string' && SAFE_CODES.has(code) ? code : 'invalid_response'
    super(`ChatGPT request failed (${safe}, HTTP ${status}).`)
    this.name = 'PlanResponseError'
    this.code = safe
    this.status = status
    if (requestId && /^req_[A-Za-z0-9_-]{1,120}$/.test(requestId)) this.requestId = requestId
  }
}
const LIMIT = 1024 * 1024
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}
function parse(value: string, status: number, code = 'invalid_response'): Record<string, unknown> {
  try { return object(JSON.parse(value)) } catch { throw new PlanResponseError(code, status) }
}
async function request(path: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch, body?: unknown): Promise<Response> {
  signal.throwIfAborted()
  try {
    return await fetchImpl(`${PLAN_BASE_URL}/${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json', accept: 'text/event-stream' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  } catch {
    signal.throwIfAborted()
    throw new PlanResponseError('network_error', 0)
  }
}
async function consume(response: Response, signal: AbortSignal, onChunk: (chunk: string) => boolean): Promise<void> {
  if (!response.body) throw new PlanResponseError('missing_response_body', response.status)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) { onChunk(decoder.decode()); break }
      size += value.byteLength
      if (size > LIMIT * 8) throw new PlanResponseError('response_too_large', response.status)
      if (onChunk(decoder.decode(value, { stream: true }))) break
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof PlanResponseError) throw error
    throw new PlanResponseError('stream_interrupted', response.status)
  } finally {
    signal.removeEventListener('abort', abort)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
async function jsonBody(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  let text = ''
  await consume(response, signal, chunk => {
    text += chunk
    if (text.length > LIMIT) throw new PlanResponseError('response_too_large', response.status)
    return false
  })
  return parse(text, response.status)
}
async function check(response: Response, signal: AbortSignal): Promise<void> {
  if (response.ok) return
  let code: unknown = 'invalid_response'
  try { code = object((await jsonBody(response, signal)).error).code } catch { signal.throwIfAborted() }
  throw new PlanResponseError(code, response.status, response.headers.get('x-request-id') ?? undefined)
}
export async function listPlanModels(token: string, signal: AbortSignal, fetchImpl = fetch): Promise<PlanModel[]> {
  const response = await request('models', token, signal, fetchImpl)
  await check(response, signal)
  const payload = await jsonBody(response, signal)
  if (!Array.isArray(payload.models)) throw new PlanResponseError('invalid_response', response.status)
  return payload.models.flatMap(value => {
    const model = object(value)
    return model.visibility === 'list' && typeof model.slug === 'string' && model.slug.length > 0 && typeof model.display_name === 'string' && model.display_name.length > 0
      ? [{ id: model.slug, label: model.display_name }] : []
  })
}
export async function respondWithPlan(token: string, model: string, system: string, user: string, signal: AbortSignal, fetchImpl = fetch, onFirstText?: () => void): Promise<string> {
  const response = await request('responses', token, signal, fetchImpl, {
    model, instructions: system, input: [{ role: 'user', content: user }], store: false, stream: true
  })
  await check(response, signal)
  const advertisedSse = response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')
  // Some subscription responses carry valid SSE under another media type.
  let buffer = '', output = '', completed = false
  let sawEvent = false
  const fail = (code: unknown) => new PlanResponseError(code, response.status, response.headers.get('x-request-id') ?? undefined)
  await consume(response, signal, chunk => {
    buffer += chunk
    // Normalize CRLF only when a whole line has arrived (including split CRLF).
    let match: RegExpExecArray | null
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      if (frame.length > LIMIT) throw fail('response_too_large')
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
      if (!data) continue
      if (data === '[DONE]') throw fail('stream_interrupted')
      const event = parse(data, response.status, 'invalid_stream_event')
      sawEvent = true
      if (event.type === 'error') throw fail(event.code ?? object(event.error).code)
      if (event.type === 'response.failed') throw fail(object(object(event.response).error).code ?? 'response_failed')
      if (event.type === 'response.incomplete') throw fail('response_incomplete')
      if (event.type === 'response.output_text.delta') {
        if (typeof event.delta !== 'string') throw fail('invalid_output_delta')
        if (!output && event.delta) onFirstText?.()
        output += event.delta
        if (output.length > LIMIT) throw fail('response_too_large')
      }
      if (event.type === 'response.completed') {
        const status = object(event.response).status
        if (status === undefined || status === null) throw fail('missing_completion_status')
        if (status !== 'completed') throw fail('invalid_completion_status')
        completed = true
        return true
      }
    }
    if (buffer.length > LIMIT) throw fail('response_too_large')
    return false
  })
  signal.throwIfAborted()
  if (!completed) throw fail(advertisedSse || sawEvent ? 'stream_interrupted' : 'invalid_stream_content_type')
  return output
}
