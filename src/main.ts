import { Copilot } from './copilot.ts'
import type { OrcaEditorSettings, PlanChoice, PluginEvents } from 'orca'
import type { Activate, OrcaWorkerApi } from 'orca/worker'
import { ChatGptAuth, PlanAuthError } from './chatgpt-auth.ts'
import { PLAN_BASE_URL, PlanResponseError, listPlanModels, respondWithPlan } from './chatgpt-responses.ts'
import { complete, completeWithPlan, RELATED_MAX_CHARS, isChatFormat, isProse, parseFormat, type CompletionContext, type Provider, type ProviderFormat } from './complete.ts'
import { asPredictInput, predictEdit } from './nextedit.ts'
import { errorMessage, explainFailure, hostOf, isLoopbackHost } from './explain.ts'
import { pickLocale, translator, type Translate } from './i18n.ts'
import { LspManager } from './lsp/manager.ts'
import { BENCH_BATCH_SIZE, isExpectedAnswer, listModels, median } from './models.ts'
import { presetFor, sameAddress } from './presets.ts'
import { completionMode, type CompletionMode, completionTimeout, DEFAULT_COMPLETION_TIMEOUT_MS, STATE_TONES, type State } from './status.ts'
import { bump, emptyStats, EVENT_KINDS, isStats, summarize, withTime, withOutcome, type Stats as Metrics } from './metrics.ts'

const SECRET_KEY = 'apiKey'
const LOCALE_KEY = 'locale'
// The address the saved key belongs to: a key is never used for any other provider.
const KEY_ADDRESS = 'keyAddress'
const PLAN_SELECTION = 'chatgptPlanSelection'
const STATUS_ITEM = 'status'
const CACHE_SIZE = 50
// The next edit is not typed over, so it can take a little longer than a suggestion; but it costs a request
// each time, so asks are spaced out.
const NEXT_EDIT_TIMEOUT_MS = 4000
const NEXT_EDIT_MIN_GAP_MS = 1500
const TEST_TIMEOUT_MS = 15_000
const MODELS_TIMEOUT_MS = 10_000
// Give the speed test time to measure slower models too.
const BENCH_TIMEOUT_MS = 6000
const BENCH_MAX_TOKENS = 32
// The same small request for "Test connection" and for timing models, so the numbers compare.
const TEST_EVENT = {
  path: 'test.ts',
  languageId: 'typescript',
  prefix: 'function add(a: number, b: number) {\n  return ',
  suffix: '\n}'
}
const ERROR_TEXT_CHARS = 120
const LOG_REPEAT_MS = 60_000
// Real suggestion latencies per provider and model: enough samples for a median, few enough to stay small.
const USAGE_KEY = 'usage'
const USAGE_SAMPLES = 9
const USAGE_MODELS = 40
// How suggestions did in real use (shown, accepted, kept ...), kept on this computer only.
const STATS_KEY = 'stats'
// A suggestion is judged for about half a minute after it is shown; its id is only needed that long.
const SUGGESTION_IDS_KEPT = 200

type Usage = Record<string, number[]>

function isUsage(value: unknown): value is Usage {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((v) => Array.isArray(v) && v.every((n) => typeof n === 'number'))
  )
}

/** Where usage and statistics of a model are kept: the provider's host and the model. */
const modelKey = (baseUrl: string, model: string): string => `${hostOf(baseUrl)}|${model}`

type Suggestion = { text: string; model: string }
const NO_SUGGESTION: Suggestion = { text: '', model: '' }

type ApiConfig = { copilot?: never; workspaceSignatures: boolean; mode: CompletionMode; completionTimeoutMs: number; provider: Provider; plan?: never }
type PlanConfig = {
  copilot?: never
  workspaceSignatures: boolean
  mode: CompletionMode
  completionTimeoutMs: number
  provider: Pick<Provider, 'baseUrl' | 'model'>
  plan: PlanChoice
  ready: boolean
  paused: boolean
  blocked: boolean
}
type CopilotConfig = Pick<PlanConfig, 'mode' | 'completionTimeoutMs' | 'provider' | 'workspaceSignatures'> & { copilot: true; plan?: never }
type Config = ApiConfig | PlanConfig | CopilotConfig
type PlanSelection = { copilot?: boolean; active: PlanChoice | null; paused: string[] }

const PLAN_LIMIT = 'subscription_sharing_usage_limit_exceeded'

function validPlanChoice(value: unknown): value is PlanChoice {
  if (typeof value !== 'object' || value === null) return false
  const { profileId, model } = value as Partial<PlanChoice>
  return typeof profileId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(profileId) &&
    typeof model === 'string' && Boolean(model.trim()) && model.length <= 256
}

function planSelection(value: unknown): PlanSelection {
  if (typeof value !== 'object' || value === null) return { active: null, paused: [] }
  const { active, paused, copilot } = value as Partial<PlanSelection>
  return {
    ...(copilot === true && !validPlanChoice(active) && { copilot: true }),
    active: validPlanChoice(active) ? active : null,
    paused: Array.isArray(paused) ? paused.filter((id) => typeof id === 'string') : []
  }
}

function planModelKey(config: Config): string {
  return config.plan ? `chatgpt-plan|${config.plan.profileId}|${config.plan.model}` : modelKey(config.provider.baseUrl, config.provider.model)
}

function explainPlanFailure(error: unknown, t: Translate, timeoutMs: number): string {
  if (error instanceof PlanAuthError) {
    switch (error.code) {
      case 'plan_permission_required': return t('plan.error.permission')
      case 'access_denied':
      case 'sign_in_cancelled': return t('plan.error.cancelled')
      case 'auth_unavailable': return t('plan.error.unavailable')
      case 'revocation_unconfirmed': return t('plan.error.revocation')
      default: return t('plan.error.auth')
    }
  }
  if (error instanceof PlanResponseError) {
    switch (error.code) {
      case PLAN_LIMIT: return t('plan.error.quota')
      case 'subscription_sharing_user_not_eligible': return t('plan.error.ineligible')
      case 'subscription_sharing_usage_unavailable': return t('plan.error.unavailable')
    }
    if (error.status === 401) return t('plan.error.auth')
    return t('plan.error.request')
  }
  return explainFailure(error, t, hostOf(PLAN_BASE_URL), timeoutMs)
}
type Stats = {
  suggested: number
  lastMs: number | null
  lastError: string | null
  lastTimeoutMs: number | null
}
/** The saved key, but only for the provider it was saved for. */
async function savedKey(orca: OrcaWorkerApi, baseUrl: string): Promise<string> {
  const [key, pinned] = await Promise.all([orca.secrets.get(SECRET_KEY).then((value) => value ?? ''), orca.storage.get(KEY_ADDRESS)])
  const foreign = typeof pinned === 'string' && pinned !== '' && !sameAddress(pinned, baseUrl)
  return key && !foreign ? key : ''
}

async function readConfig(orca: OrcaWorkerApi): Promise<ApiConfig | null> {
  const settings = await orca.settings.get()
  const baseUrl = String(settings.baseUrl ?? '').trim()
  const model = String(settings.model ?? '').trim()
  if (!/^https?:\/\//i.test(baseUrl) || !model) {
    return null
  }
  const format = parseFormat(settings.format)
  return {
    workspaceSignatures: settings.workspaceSignatures === true && settings.languageServers !== false,
    mode: completionMode(settings),
    completionTimeoutMs: completionTimeout(settings.completionTimeoutMs),
    provider: {
      format,
      baseUrl,
      model,
      apiKey: await savedKey(orca, baseUrl),
      maxTokens: Math.max(1, Math.floor(Number(settings.maxTokens) || 96))
    }
  }
}

function keyMissing(config: ApiConfig | CopilotConfig): boolean {
  if (config.copilot) return false
  return presetFor(config.provider.format, config.provider.baseUrl).keyKind === 'required' && !config.provider.apiKey
}

/** Whether any code leaves the computer, and if so where: what the person most wants to know about a provider. */
function destinationOf(config: Config | null): 'none' | 'local' | 'remote' {
  if (!config || config.mode === 'off' || (config.plan ? !config.ready || config.paused || config.blocked : keyMissing(config))) {
    return 'none'
  }
  return isLoopbackHost(hostOf(config.provider.baseUrl)) ? 'local' : 'remote'
}

function stateOf(config: Config | null, stats: Stats): State {
  if (!config) {
    return 'setup'
  }
  if (config.mode === 'off') {
    return 'off'
  }
  if (config.plan ? !config.ready : keyMissing(config)) {
    return 'setup'
  }
  if (config.plan && (config.paused || config.blocked)) return 'error'
  if (stats.lastTimeoutMs !== null) {
    return 'slow'
  }
  return stats.lastError ? 'error' : 'on'
}

function tooltipOf(state: State, config: Config | null, stats: Stats, t: Translate): string {
  const where = config ? `${hostOf(config.provider.baseUrl)} · ${config.provider.model}` : ''
  switch (state) {
    case 'setup':
      return t('tip.setup')
    case 'off':
      return t('tip.off')
    case 'slow':
      return t('tip.slow', { seconds: (stats.lastTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS) / 1000, where })
    case 'error':
      return t('tip.error', { reason: stats.lastError ?? '' })
    default:
      return stats.lastMs === null
        ? t('tip.onFresh', { where })
        : t('tip.on', { where, ms: stats.lastMs, count: stats.suggested })
  }
}

// The language servers belong to the running worker; deactivate stops them with it.
let lspManager: LspManager | null = null
let stopPlan: (() => void) | null = null

export function deactivate(): void {
  lspManager?.dispose()
  lspManager = null
  stopPlan?.()
  stopPlan = null
}

type Typography = PluginEvents['editor.typography.changed']

/** Orca's answer as the editor takes it: the full CSS font stack, as Orca's own editor renders it. */
export function fromTypography(typography: Typography): OrcaEditorSettings {
  return {
    fontFamily: typography.cssFontFamily,
    fontSize: typography.fontSize,
    fontWeight: typography.fontWeight,
    lineHeight: typography.lineHeight,
    fontLigatures: typography.fontLigatures,
    wordWrap: typography.wordWrap === 'on',
    minimap: typography.minimap
  }
}

const WORKSPACE_ROOTS_CACHE_MS = 5000

/** Orca names this computer's own host `local` (older builds leave the host out). Remote hosts are out of reach. */
const isLocalHost = (hostId: string | null): boolean => hostId === null || hostId === 'local'

const activate: Activate = async (orca) => {
  const previous = await orca.settings.get()
  if (!previous.completionMode) await orca.settings.set('completionMode', completionMode(previous))
  // ponytail: insertion-ordered Map as LRU; swap for a real cache only if hit rate matters.
  const cache = new Map<string, string>()
  const stats: Stats = { suggested: 0, lastMs: null, lastError: null, lastTimeoutMs: null }
  let lastLog = { message: '', at: 0 }
  const inflight = new Map<string, AbortController>()
  const copilot = new Copilot()
  copilot.onMessage = message => orca.panels.post('copilot.message', { message })
  const auth = new ChatGptAuth(orca)
  let selection = orca.storage.get(PLAN_SELECTION).then(planSelection)
  let selectionWrites = Promise.resolve()
  let selectionRevision = 0
  let activationTest: AbortController | null = null
  const planBackoff = new Map<string, { until: number; delay: number }>()
  const blockedPlans = new Set<string>()
  const quotaPauses = new Set<string>()
  stopPlan = () => {
    copilot.dispose()
    auth.cancel()
    activationTest?.abort()
    for (const request of inflight.values()) request.abort()
  }

  function updateSelection(change: (previous: PlanSelection) => PlanSelection, signal?: AbortSignal): Promise<void> {
    const write = selectionWrites.then(async () => {
      const previous = await selection
      signal?.throwIfAborted()
      const next = change(previous)
      if (next === previous) return
      await orca.storage.set(PLAN_SELECTION, next)
      if (signal?.aborted) {
        // Keep the stored selection in step with the last committed choice before the next writer runs.
        await orca.storage.set(PLAN_SELECTION, previous)
        signal.throwIfAborted()
      }
      selection = Promise.resolve(next)
      if (previous.copilot && !next.copilot) copilot.dispose()
    })
    selectionWrites = write.catch(() => undefined)
    return write
  }

  async function readRuntimeConfig(): Promise<Config | null> {
    const { active, paused, copilot: useCopilot } = await selection
    if (useCopilot) {
      const settings = await orca.settings.get()
      return {
        copilot: true, workspaceSignatures: false, mode: completionMode(settings),
        completionTimeoutMs: completionTimeout(settings.completionTimeoutMs),
        provider: { baseUrl: 'https://github.com', model: 'Copilot' }
      }
    }
    if (!active) return readConfig(orca)
    const [settings, ready] = await Promise.all([orca.settings.get(), auth.ready(active.profileId)])
    return {
      workspaceSignatures: settings.workspaceSignatures === true && settings.languageServers !== false,
      mode: completionMode(settings),
      completionTimeoutMs: completionTimeout(settings.completionTimeoutMs),
      provider: { baseUrl: PLAN_BASE_URL, model: active.model },
      plan: active,
      ready,
      paused: paused.includes(active.profileId) || quotaPauses.has(active.profileId),
      blocked: blockedPlans.has(active.profileId)
    }
  }

  function publishPlan(): void {
    orca.panels.post('plan.changed', {})
    void refreshStatus()
  }

  function resetSuggestionState(): void {
    selectionRevision += 1
    nextEditAbort?.abort()
    for (const request of inflight.values()) request.abort()
    orca.panels.post('completion.invalidated', {})
    cache.clear()
    stats.lastMs = null
    stats.lastError = null
    stats.lastTimeoutMs = null
  }

  async function translate(): Promise<Translate> {
    // The panel stores Orca's UI language; before it ever opened, fall back to the OS language.
    const stored = await orca.storage.get(LOCALE_KEY)
    const tag = typeof stored === 'string' ? stored : Intl.DateTimeFormat().resolvedOptions().locale
    return translator(pickLocale(tag))
  }

  // Why: a provider that is down would otherwise log on every typing pause.
  function logFailure(message: string): void {
    const now = Date.now()
    if (message === lastLog.message && now - lastLog.at < LOG_REPEAT_MS) {
      return
    }
    lastLog = { message, at: now }
    orca.log(`completion failed: ${message}`)
  }

  async function snapshot(known?: Config | null) {
    const config = known === undefined ? await readRuntimeConfig() : known
    const state = stateOf(config, stats)
    return {
      state,
      lastMs: stats.lastMs,
      ...(stats.lastTimeoutMs !== null ? { lastTimeoutMs: stats.lastTimeoutMs } : {}),
      suggested: stats.suggested,
      reason: config?.plan && config.paused ? (await translate())('plan.error.quota') : stats.lastError,
      host: config ? hostOf(config.provider.baseUrl) : '',
      model: config?.provider.model ?? '',
      destination: destinationOf(config),
      // Why not just the config's key: with no model chosen yet there is no config, and a key may still be saved.
      hasKey: Boolean(config && !config.plan && !config.copilot ? config.provider.apiKey : await savedKey(orca, String((await orca.settings.get('baseUrl')) ?? '')))
    }
  }

  async function readUsage(): Promise<Usage> {
    const stored = await orca.storage.get(USAGE_KEY)
    return isUsage(stored) ? stored : {}
  }

  // ponytail: read-modify-write without a lock; two overlapping suggestions may drop one sample.
  async function recordUsage(baseUrl: string, model: string, ms: number): Promise<void> {
    const key = modelKey(baseUrl, model)
    const usage = await readUsage()
    const { [key]: previous = [], ...rest } = usage
    // Why: re-inserting puts this model last, so the oldest ones are the ones dropped.
    const next = { ...rest, [key]: [...previous, ms].slice(-USAGE_SAMPLES) }
    const keys = Object.keys(next)
    for (const old of keys.slice(0, Math.max(0, keys.length - USAGE_MODELS))) {
      delete next[old]
    }
    await orca.storage.set(USAGE_KEY, next)
  }

  // Statistics: events arrive close together and each one is a read-modify-write, so they go one at a time.
  let statsQueue: Promise<void> = Promise.resolve()
  function updateStats(change: (metrics: Metrics) => Metrics): void {
    statsQueue = statsQueue
      .then(async () => {
        const stored = await orca.storage.get(STATS_KEY)
        await orca.storage.set(STATS_KEY, change(isStats(stored) ? stored : emptyStats(Date.now())))
      })
      .catch(() => undefined)
  }

  // Which model a suggestion on screen came from, so what the editor reports about it lands on that model.
  const suggestionModels = new Map<number, string>()
  let lastSuggestionId = 0
  function remember(model: string): number {
    lastSuggestionId += 1
    suggestionModels.set(lastSuggestionId, model)
    if (suggestionModels.size > SUGGESTION_IDS_KEPT) {
      suggestionModels.delete(suggestionModels.keys().next().value as number)
    }
    return lastSuggestionId
  }

  async function refreshStatus(): Promise<void> {
    const [config, t] = await Promise.all([readRuntimeConfig(), translate()])
    const state = stateOf(config, stats)
    const text =
      state === 'on' && stats.lastMs !== null
        ? `${(stats.lastMs / 1000).toFixed(1)}s`
        : state === 'on'
          ? t('state.on')
          : t(`bar.${state}` as 'bar.off')
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_ITEM,
        tone: STATE_TONES[state],
        text,
        tooltip: tooltipOf(state, config, config?.plan && config.paused ? { ...stats, lastError: t('plan.error.quota') } : stats, t)
      })
    } catch (error) {
      // Why: an Orca without status bar support must not break completion.
      orca.log(`status bar update failed: ${errorMessage(error)}`)
    }
    orca.panels.post('status.changed', await snapshot(config))
  }

  /**
   * The key to send when listing models. The typed key may go anywhere the person points it, but
   * the saved one only goes back to the provider it was saved for, and servers that need no key
   * never get one.
   */
  async function keyForListing(format: ProviderFormat, url: string, typed: string): Promise<string> {
    if (presetFor(format, url).keyKind === 'none') {
      return ''
    }
    if (typed) {
      return typed
    }
    const saved = await orca.settings.get()
    const savedFormat = parseFormat(saved.format)
    const sameProvider =
      savedFormat === format && sameAddress(String(saved.baseUrl ?? ''), url)
    return sameProvider ? await savedKey(orca, url) : ''
  }

  async function runTest(): Promise<{ ok: boolean; message: string; ms: number | null }> {
    const [config, t] = await Promise.all([readRuntimeConfig(), translate()])
    if (config?.plan) return testPlan(config.plan)
    if (config?.copilot) return testCopilot(false)
    return testApi(config, t, AbortSignal.timeout(TEST_TIMEOUT_MS))
  }

  async function testApi(config: ApiConfig | null, t: Translate, signal: AbortSignal) {
    if (!config) {
      return { ok: false, message: t('test.needsSetup'), ms: null }
    }
    if (keyMissing(config)) {
      return { ok: false, message: t('setup.withKey'), ms: null }
    }
    const startedAt = Date.now()
    try {
      await complete(config.provider, TEST_EVENT, signal)
      return { ok: true, message: '', ms: Date.now() - startedAt }
    } catch (error) {
      const host = hostOf(config.provider.baseUrl)
      return { ok: false, message: explainFailure(error, t, host, TEST_TIMEOUT_MS, config.provider.format), ms: null }
    }
  }

  async function withPlanToken<T>(profileId: string, signal: AbortSignal, use: (token: string) => Promise<T>): Promise<T> {
    try {
      return await use(await auth.token(profileId, signal))
    } catch (error) {
      if (!(error instanceof PlanResponseError) || error.status !== 401) throw error
      return use(await auth.token(profileId, signal, true))
    }
  }

  function testPlanCompletion(choice: PlanChoice, context: CompletionContext, signal: AbortSignal): Promise<string> {
    return completeWithPlan(context, (system, user) => withPlanToken(choice.profileId, signal, (token) =>
      respondWithPlan(token, choice.model, system, user, signal)))
  }

  function completeInlinePlan(choice: PlanChoice, context: CompletionContext, signal: AbortSignal, fetchImpl: typeof fetch, onFirstText: () => void): Promise<string> {
    return completeWithPlan(context, async (system, user) => {
      const token = await auth.token(choice.profileId, signal)
      try {
        return await respondWithPlan(token, choice.model, system, user, signal, fetchImpl, onFirstText)
      } catch (error) {
        if (error instanceof PlanResponseError && error.status === 401) {
          await auth.expireToken(choice.profileId, token)
        }
        throw error
      }
    })
  }

  async function handlePlanFailure(profileId: string, error: unknown): Promise<void> {
    if (!(error instanceof PlanResponseError)) return
    if (error.code === 'subscription_sharing_user_not_eligible') blockedPlans.add(profileId)
    if (error.status === 503 || error.code === 'subscription_sharing_usage_unavailable') {
      const delay = Math.min(30_000, (planBackoff.get(profileId)?.delay ?? 1000) * 2)
      planBackoff.set(profileId, { until: Date.now() + delay, delay })
    }
    if (error.code !== PLAN_LIMIT) return
    if (quotaPauses.has(profileId)) return
    quotaPauses.add(profileId)
    await updateSelection((current) => {
      if (current.paused.includes(profileId)) return current
      return { ...current, paused: [...current.paused, profileId] }
    }).catch(() => logFailure('could not persist the ChatGPT plan usage pause'))
    publishPlan()
  }

  async function testPlan(choice: PlanChoice, activateChoice = false): Promise<{ ok: boolean; message: string; ms: number | null }> {
    activationTest?.abort()
    const controller = new AbortController()
    activationTest = controller
    const t = await translate()
    try {
      const startedAt = Date.now()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TEST_TIMEOUT_MS)])
      const answer = await testPlanCompletion(choice, TEST_EVENT, signal)
      signal.throwIfAborted()
      if (!answer.trim()) return { ok: false, message: t('plan.error.empty'), ms: null }
      const ms = Date.now() - startedAt
      await updateSelection((current) => ({
        active: activateChoice ? choice : current.active,
        paused: current.paused.filter((id) => id !== choice.profileId)
      }), controller.signal)
      quotaPauses.delete(choice.profileId)
      planBackoff.delete(choice.profileId)
      blockedPlans.delete(choice.profileId)
      resetSuggestionState()
      publishPlan()
      return { ok: true, message: '', ms }
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, message: t('plan.error.cancelled'), ms: null }
      if (error instanceof PlanResponseError) {
        orca.log(`ChatGPT plan connection test: ${error.code} (HTTP ${error.status})${error.requestId ? `, request ${error.requestId}` : ''}`)
      }
      if (error instanceof PlanResponseError && error.status === 401) blockedPlans.add(choice.profileId)
      await handlePlanFailure(choice.profileId, error)
      return { ok: false, message: explainPlanFailure(error, t, TEST_TIMEOUT_MS), ms: null }
    } finally {
      if (activationTest === controller) activationTest = null
    }
  }

  /** One suggestion for the text around a cursor; '' when there is none. */
  async function suggest(event: CompletionContext & { manual?: boolean; modelVersion?: number; cursor?: { line: number; character: number } }, sessionId: string, request: AbortSignal): Promise<Suggestion> {
    const revision = selectionRevision
    const config = await readRuntimeConfig()
    if (revision !== selectionRevision || !config || config.mode === 'off' || (config.mode === 'manual' && !event.manual) || (config.plan ? !config.ready || config.paused || config.blocked : keyMissing(config))) {
      return NO_SUGGESTION
    }
    if (config.plan && (planBackoff.get(config.plan.profileId)?.until ?? 0) > Date.now()) return NO_SUGGESTION
    const model = planModelKey(config)
    if (request.aborted) {
      updateStats((metrics) => bump(metrics, model, 'stale'))
      return NO_SUGGESTION
    }
    // Why the provider is in the key: after switching model, the old model's answers must not come back.
    const providerKey = config.plan ? model : `${config.provider.baseUrl}|${config.provider.model}`
    const startedAt = Date.now()
    let modelStarted: number | undefined
    const generationFetch: typeof fetch = (input, init) => {
      modelStarted = performance.now()
      return fetch(input, init)
    }
    const onFirstText = () => {
      const elapsed = performance.now() - modelStarted!
      updateStats((metrics) => withTime(metrics, model, 'firstTextMs', elapsed))
    }
    const timeoutMs = config.completionTimeoutMs
    try {
      const signal = AbortSignal.any([request, AbortSignal.timeout(timeoutMs)])
      const supportsContext = !config.copilot && !isProse(event.languageId) && (config.plan || isChatFormat(config.provider.format))
      let related = supportsContext ? event.related : undefined
      if (supportsContext && config.workspaceSignatures && event.cursor) {
        const signature = await lsp.workspaceSignature(sessionId, event.prefix, event.cursor, event.modelVersion, signal)
        signal.throwIfAborted()
        if (signature) {
          const combined = related ? related + '\n' + signature : signature
          if (combined.length <= RELATED_MAX_CHARS) related = combined
        }
      }
      const context = { ...event, related }
      const key = `${sessionId}\n${providerKey}\n${event.path}\n${event.prefix.slice(-300)}\n${event.suffix.slice(0, 100)}\n${context.languageId}\n${context.related ?? ''}`
      const cached = cache.get(key)
      if (cached !== undefined) {
        cache.delete(key)
        cache.set(key, cached)
        return { text: cached, model }
      }
      const suggestion = config.copilot
        ? await copilot.complete(context, signal, () => { modelStarted = performance.now() })
        : config.plan
          ? await completeInlinePlan(config.plan, context, signal, generationFetch, onFirstText)
          : await complete(config.provider, context, signal, generationFetch)
      signal.throwIfAborted()
      if (revision !== selectionRevision) return NO_SUGGESTION
      if (config.plan) planBackoff.delete(config.plan.profileId)
      const latency = Date.now() - startedAt
      stats.lastMs = latency
      stats.lastError = null
      stats.lastTimeoutMs = null
      if (!config.plan) void recordUsage(config.provider.baseUrl, config.provider.model, stats.lastMs).catch(() => undefined)
      if (modelStarted !== undefined) {
        const elapsed = performance.now() - modelStarted
        updateStats((metrics) => suggestion ? withTime(metrics, model, 'completeMs', elapsed) : withOutcome(metrics, model, 'empty'))
      }
      if (!suggestion) {
        void refreshStatus()
        return NO_SUGGESTION
      }
      stats.suggested += 1
      void refreshStatus()
      cache.set(key, suggestion)
      if (cache.size > CACHE_SIZE) {
        cache.delete(cache.keys().next().value as string)
      }
      return { text: suggestion, model }
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      if (modelStarted !== undefined && (timedOut || request.aborted)) {
        updateStats((metrics) => withOutcome(metrics, model, timedOut ? 'timeout' : 'cancelled'))
      }
      if (revision !== selectionRevision) return NO_SUGGESTION
      if (timedOut) {
        // Why: slowness is expected with some providers and is shown on the status item, not logged.
        stats.lastTimeoutMs = timeoutMs
        // Why: a timeout is a real data point; leaving it out would make a slow model look fast.
        if (!config.plan) void recordUsage(config.provider.baseUrl, config.provider.model, timeoutMs).catch(() => undefined)
        void refreshStatus()
      } else if (request.aborted) {
        // A newer keystroke asked again, so this answer was never going to be shown.
        updateStats((metrics) => bump(metrics, model, 'stale'))
      } else {
        if (config.plan) await handlePlanFailure(config.plan.profileId, error)
        logFailure(config.copilot ? 'Copilot request failed' : errorMessage(error))
        const host = hostOf(config.provider.baseUrl)
        const t = await translate()
        if (revision !== selectionRevision) return NO_SUGGESTION
        stats.lastError = (config.copilot ? t('copilot.error') : config.plan ? explainPlanFailure(error, t, timeoutMs) :
          explainFailure(error, t, host, timeoutMs, config.provider.format)).slice(
          0,
          ERROR_TEXT_CHARS
        )
        stats.lastTimeoutMs = null
        void refreshStatus()
      }
      return NO_SUGGESTION
    }
  }

  // Workspace folders on this computer: a language server needs a project folder, and a remote one is out of reach.
  let roots: { at: number; paths: string[] } = { at: 0, paths: [] }
  async function workspaceRoots(): Promise<string[]> {
    if (Date.now() - roots.at < WORKSPACE_ROOTS_CACHE_MS) {
      return roots.paths
    }
    try {
      const { workspaces } = await orca.host.call('workspace.list', {})
      roots = { at: Date.now(), paths: workspaces.filter((w) => isLocalHost(w.hostId)).map((w) => w.path) }
    } catch (error) {
      orca.log(`workspace list unavailable: ${errorMessage(error)}`)
      roots = { at: Date.now(), paths: [] }
    }
    return roots.paths
  }

  lspManager = new LspManager({
    workspaceRoots,
    post: ((event: 'lsp.diagnostics' | 'lsp.status', payload: never) => orca.panels.post(event, payload)) as never,
    log: (message) => orca.log(message)
  })
  const lsp = lspManager

  orca.panels.handle('lsp.attach', async (input, { panel }) => {
    if ((await orca.settings.get('languageServers')) === false) {
      return { status: { state: 'off' as const } }
    }
    return { status: await lsp.attach(input, panel.id) }
  })
  orca.panels.handle('lsp.sync', async ({ docId, text, modelVersion }) => {
    lsp.sync(docId, text, modelVersion)
    return {}
  })
  orca.panels.handle('lsp.request', async ({ docId, method, params }) => {
    if (!lsp.has(docId)) {
      return { result: null, detached: true }
    }
    try {
      return { result: await lsp.request(docId, method, params) }
    } catch (error) {
      return { result: null, error: errorMessage(error) }
    }
  })
  orca.panels.handle('lsp.detach', async ({ docId }) => {
    lsp.detach(docId)
    return {}
  })

  // How Orca's own editor looks right now (font, size, wrap, minimap ...), as Orca itself reports it, so
  // the plugin's editor can match it and follow every change. null when it cannot be read: the plugin's
  // own settings apply then.
  let editorLook: OrcaEditorSettings | null = null
  // Why the event first: it can arrive while the first read is on its way, and it is the newer value.
  orca.events.on('editor.typography.changed', (typography) => {
    editorLook = fromTypography(typography)
    orca.panels.post('editor.settings.changed', { settings: editorLook })
  })
  const firstLook = orca.host
    .call('editor.readTypography', {})
    .then((typography) => {
      editorLook ??= fromTypography(typography)
    })
    .catch(() => undefined)
  orca.panels.handle('editor.settings', async () => {
    await firstLook
    return { settings: editorLook }
  })

  orca.panels.handle('completion.ask', async (event, { panel, signal }) => {
    inflight.get(panel.id)?.abort()
    const controller = new AbortController()
    inflight.set(panel.id, controller)
    try {
      const { text, model } = await suggest(event, panel.id, AbortSignal.any([controller.signal, signal]))
      return { suggestion: text, id: text ? remember(model) : 0 }
    } finally {
      if (inflight.get(panel.id) === controller) inflight.delete(panel.id)
    }
  })

  // The next edit, asked of the model only when the person turned it on and the provider is a chat one. It
  // sits apart from suggestions: it never touches their statistics, latency or status, and a failure is silent.
  let nextEditAbort: AbortController | null = null
  let nextEditAskedAt = 0
  orca.panels.handle('edits.predict', async (raw) => {
    const none = { edit: null }
    const revision = selectionRevision
    const input = asPredictInput(raw)
    if (!input || (await orca.settings.get('nextEdit')) !== true || Date.now() - nextEditAskedAt < NEXT_EDIT_MIN_GAP_MS) {
      return none
    }
    const config = await readRuntimeConfig()
    // Why no format check here: predictEdit answers nothing for a provider that only fills in the middle.
    if (revision !== selectionRevision || !config || config.mode === 'off' || config.plan || config.copilot || keyMissing(config)) {
      return none
    }
    nextEditAskedAt = Date.now()
    nextEditAbort?.abort()
    const controller = new AbortController()
    nextEditAbort = controller
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(NEXT_EDIT_TIMEOUT_MS)])
      const edit = await predictEdit(config.provider, input, signal)
      return { edit: signal.aborted ? null : edit }
    } catch (error) {
      // A newer ask or a slow answer is expected; anything else is worth a line in the log.
      if (!controller.signal.aborted && !(error instanceof Error && error.name === 'TimeoutError')) {
        logFailure(`next edit failed: ${errorMessage(error)}`)
      }
      return none
    } finally {
      if (nextEditAbort === controller) {
        nextEditAbort = null
      }
    }
  })

  orca.panels.handle('metrics.event', async ({ id, kind, displayMs }) => {
    const model = suggestionModels.get(id)
    // Why check: the message comes from a page, so an unknown id or kind is ignored rather than trusted.
    if (model && EVENT_KINDS.includes(kind)) {
      updateStats((metrics) => {
        const counted = bump(metrics, model, kind)
        return kind === 'shown' && displayMs !== undefined && Number.isFinite(displayMs) && displayMs >= 0
          ? withTime(counted, model, 'displayMs', displayMs)
          : counted
      })
    }
    return {}
  })

  orca.panels.handle('stats.get', async () => {
    const config = await readRuntimeConfig()
    const model = config ? planModelKey(config) : ''
    await statsQueue
    const stored = await orca.storage.get(STATS_KEY)
    const metrics = isStats(stored) ? stored : emptyStats(Date.now())
    return { model, since: metrics.since, summary: summarize(metrics, model, Boolean(config?.plan)) }
  })

  orca.panels.handle('stats.reset', async () => {
    statsQueue = statsQueue.then(() => orca.storage.delete(STATS_KEY)).catch(() => undefined)
    await statsQueue
    return {}
  })

  orca.panels.handle('status.get', () => snapshot())

  orca.panels.handle('plan.status', async () => {
    const [{ active, paused, copilot }, profiles] = await Promise.all([selection, auth.list()])
    return { ...(copilot && { copilot }), active, profiles, paused: active !== null && (paused.includes(active.profileId) || quotaPauses.has(active.profileId)) }
  })

  orca.panels.handle('plan.login', async ({ profileId }) => {
    try {
      reportedLogin = undefined
      return await auth.begin(profileId)
    } catch (error) {
      return { message: explainPlanFailure(error, await translate(), TEST_TIMEOUT_MS) }
    }
  })

  let reportedLogin: string | undefined
  orca.panels.handle('plan.loginStatus', async () => {
    const { pending, profileId, error } = await auth.result()
    if (pending) reportedLogin = undefined
    if (!pending && profileId && profileId !== reportedLogin) {
      reportedLogin = profileId
      if (!error) {
        blockedPlans.delete(profileId)
        if ((await selection).active?.profileId === profileId) resetSuggestionState()
      }
      publishPlan()
    }
    return { pending, ...(profileId ? { profileId } : {}), ...(error ? { message: explainPlanFailure(new PlanAuthError(error), await translate(), TEST_TIMEOUT_MS) } : {}) }
  })

  orca.panels.handle('plan.cancelLogin', async () => {
    auth.cancel()
    return {}
  })

  orca.panels.handle('plan.disconnect', async ({ profileId }) => {
    activationTest?.abort()
    if ((await selection).active?.profileId === profileId) resetSuggestionState()
    try {
      await auth.disconnect(profileId)
      return {}
    } catch (error) {
      return { message: explainPlanFailure(error, await translate(), TEST_TIMEOUT_MS) }
    } finally {
      publishPlan()
    }
  })

  orca.panels.handle('plan.models', async ({ profileId }) => {
    const signal = AbortSignal.timeout(MODELS_TIMEOUT_MS)
    try {
      return { models: await withPlanToken(profileId, signal, (token) => listPlanModels(token, signal)) }
    } catch (error) {
      return { models: [], message: explainPlanFailure(error, await translate(), MODELS_TIMEOUT_MS) }
    }
  })

  orca.panels.handle('plan.activate', async (choice) => {
    if (!validPlanChoice(choice)) return { ok: false, message: (await translate())('plan.error.model'), ms: null }
    return testPlan({ profileId: choice.profileId, model: choice.model.trim() }, true)
  })

  orca.panels.handle('copilot.login', async () => {
    try {
      return { code: await copilot.login() }
    } catch {
      return { message: (await translate())('copilot.error') }
    }
  })

  async function testCopilot(activateChoice: boolean) {
    activationTest?.abort()
    const controller = new AbortController()
    activationTest = controller
    const t = await translate()
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TEST_TIMEOUT_MS)])
      const start = Date.now()
      const answer = await copilot.complete({ ...TEST_EVENT, manual: true }, signal)
      signal.throwIfAborted()
      if (!answer.trim()) return { ok: false, message: t('copilot.empty'), ms: null }
      if (activateChoice) {
        await updateSelection(({ paused }) => ({ paused, active: null, copilot: true }), controller.signal)
        resetSuggestionState()
        publishPlan()
      }
      return { ok: true, message: '', ms: Date.now() - start }
    } catch {
      return { ok: false, message: t('copilot.error'), ms: null }
    } finally {
      if (activationTest === controller) activationTest = null
    }
  }

  orca.panels.handle('copilot.activate', () => testCopilot(true))

  orca.panels.handle('plan.activateApi', async () => {
    activationTest?.abort()
    const controller = new AbortController()
    activationTest = controller
    try {
      const [config, t] = await Promise.all([readConfig(orca), translate()])
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TEST_TIMEOUT_MS)])
      const result = await testApi(config, t, signal)
      if (controller.signal.aborted) return { ok: false, message: t('plan.error.cancelled'), ms: null }
      if (result.ok) {
        try {
          await updateSelection((current) => current.active || current.copilot ? { paused: current.paused, active: null } : current, controller.signal)
        } catch (error) {
          if (!controller.signal.aborted) throw error
        }
        if (controller.signal.aborted) return { ok: false, message: t('plan.error.cancelled'), ms: null }
        resetSuggestionState()
        publishPlan()
      }
      return result
    } finally {
      if (activationTest === controller) activationTest = null
    }
  })

  orca.panels.handle('key.set', async ({ key }) => {
    const trimmed = key.trim()
    if (trimmed) {
      await orca.secrets.set(SECRET_KEY, trimmed)
      await orca.storage.set(KEY_ADDRESS, String((await orca.settings.get('baseUrl')) ?? ''))
    } else {
      await orca.secrets.delete(SECRET_KEY)
      await orca.storage.delete(KEY_ADDRESS)
    }
    cache.clear()
    stats.lastError = null
    stats.lastTimeoutMs = null
    void refreshStatus()
    return { hasKey: Boolean(trimmed) }
  })

  orca.panels.handle('provider.test', async () => {
    const result = await runTest()
    stats.lastError = result.ok ? null : result.message.slice(0, ERROR_TEXT_CHARS)
    stats.lastTimeoutMs = null
    void refreshStatus()
    return result
  })

  orca.panels.handle('models.list', async ({ format, baseUrl, key }) => {
    const t = await translate()
    const url = baseUrl.trim()
    if (!/^https?:\/\//i.test(url) || !hostOf(url)) {
      return { ok: false, models: [], message: t('test.needsSetup') }
    }
    const asked = parseFormat(format)
    const apiKey = await keyForListing(asked, url, key.trim())
    try {
      const models = await listModels(
        { format: asked, baseUrl: url, apiKey },
        AbortSignal.timeout(MODELS_TIMEOUT_MS)
      )
      return { ok: true, models, message: '' }
    } catch (error) {
      return {
        ok: false,
        models: [],
        message: explainFailure(error, t, hostOf(url), MODELS_TIMEOUT_MS, asked)
      }
    }
  })

  orca.panels.handle('models.usage', async ({ baseUrl }) => {
    const prefix = `${hostOf(baseUrl)}|`
    const usage: Record<string, { ms: number; uses: number }> = {}
    for (const [key, samples] of Object.entries(await readUsage())) {
      if (key.startsWith(prefix) && samples.length > 0) {
        usage[key.slice(prefix.length)] = { ms: median(samples), uses: samples.length }
      }
    }
    return { usage }
  })

  orca.panels.handle('models.bench', async ({ format, baseUrl, key, models }) => {
    const t = await translate()
    const url = baseUrl.trim()
    if (!/^https?:\/\//i.test(url) || !hostOf(url)) {
      return { results: [], message: t('test.needsSetup') }
    }
    const asked = parseFormat(format)
    const apiKey = await keyForListing(asked, url, key.trim())
    const ids = models
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      .slice(0, BENCH_BATCH_SIZE)
    const results = await Promise.all(
      ids.map(async (model) => {
        const provider: Provider = { format: asked, baseUrl: url, model, apiKey, maxTokens: BENCH_MAX_TOKENS }
        const startedAt = Date.now()
        try {
          const suggestion = await complete(provider, TEST_EVENT, AbortSignal.timeout(BENCH_TIMEOUT_MS))
          // Why: the test has a known answer; a model that replies with prose or nothing is no use for code.
          return { model, ok: isExpectedAnswer(suggestion), ms: Date.now() - startedAt }
        } catch {
          return { model, ok: false, ms: null }
        }
      })
    )
    return { results, message: '' }
  })

  orca.commands.register('toggle', async () => {
    const enabled = completionMode(await orca.settings.get()) !== 'off'
    await orca.settings.set('completionMode', enabled ? 'off' : 'auto')
    stats.lastError = null
    stats.lastTimeoutMs = null
    await refreshStatus()
    return (await translate())(enabled ? 'cmd.off' : 'cmd.on')
  })

  orca.commands.register('test', async () => {
    const [result, t] = [await runTest(), await translate()]
    stats.lastError = result.ok ? null : result.message.slice(0, ERROR_TEXT_CHARS)
    await refreshStatus()
    return result.ok
      ? t('cmd.testOk', { seconds: ((result.ms ?? 0) / 1000).toFixed(1) })
      : t('cmd.testFail', { reason: result.message })
  })

  // Why: a key saved before keys were pinned belongs to the provider configured now.
  async function pinExistingKey(): Promise<void> {
    if ((await orca.secrets.get(SECRET_KEY)) && (await orca.storage.get(KEY_ADDRESS)) === null) {
      await orca.storage.set(KEY_ADDRESS, String((await orca.settings.get('baseUrl')) ?? ''))
    }
  }

  orca.settings.onDidChange(({ key }) => {
    if (['workspaceSignatures', 'languageServers', 'completionMode', 'baseUrl', 'model', 'format'].includes(key)) resetSuggestionState()
    void refreshStatus()
  })
  // Why the filter: usage and statistics are written on every suggestion, and none of it changes the status.
  orca.storage.onDidChange(({ key }) => {
    if (key !== USAGE_KEY && key !== STATS_KEY && key !== PLAN_SELECTION) {
      void refreshStatus()
    }
  })
  void pinExistingKey().then(() => refreshStatus())
}

export default activate
