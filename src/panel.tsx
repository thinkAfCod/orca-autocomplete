import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  env,
  Heading,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  set,
  settings,
  shell,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  storage,
  Tab,
  Tabs,
  Text,
  type PanelContext,
  type PlanProfile,
  type PlanStatus,
  type StatsSnapshot,
  type StatusSnapshot
} from 'orca'
import { COMPLETION_MODES, completionMode, type CompletionMode } from './status.ts'
import { parseFormat } from './complete.ts'
import { errorMessage, hostOf } from './explain.ts'
import { pickLocale, translator } from './i18n.ts'
import {
  BENCH_BATCH_SIZE,
  BENCH_MAX_MODELS,
  filterModels,
  MODEL_LIST_MAX_SHOWN,
  modelLabel,
  pickCandidates,
  rankModels,
  recommendedModels,
  SHORT_LIST_MAX,
  type Speeds
} from './models.ts'
import { PRESETS, presetById, presetFor, type PresetId } from './presets.ts'
import { completionTimeout, DEFAULT_COMPLETION_TIMEOUT_MS, isCompletionTimeout, STATE_TONES } from './status.ts'

const tr = translator(pickLocale(env.locale))
// How long "Clear statistics" stays armed after the first press, before it goes back to asking.
const RESET_CONFIRM_MS = 4000

type Outcome = { ok: boolean; message: string; ms: number | null }

const providerChoice = atom<PresetId | 'chatgpt-plan' | 'copilot'>('openai')
const planStatus = atom<PlanStatus | null>(null)
const planProfile = atom('')
const planModel = atom('')
const planModels = atom<{ id: string; label: string }[]>([])
const planBusy = atom(false)
const planMessage = atom('')
const loginPending = atom(false)
const loginUrl = atom('')
const planWelcome = atom(false)
let planModelRun = 0
let planModelsProfile = ''
let planInitialized = false

function planAccounts(profiles: PlanProfile[]): Map<string, PlanProfile[]> {
  const accounts = new Map<string, PlanProfile[]>()
  for (const profile of profiles) {
    const key = profile.accountKey ?? profile.id
    const saved = accounts.get(key)
    if (saved) saved.push(profile)
    else accounts.set(key, [profile])
  }
  return accounts
}

function selectPlanProfile(profileId: string): void {
  const active = read(planStatus)?.active
  set(planProfile, profileId)
  set(planModel, active?.profileId === profileId ? active.model : '')
  set(outcome, null)
  void loadPlanModels()
}

async function loadPlanModels(): Promise<void> {
  const profileId = read(planProfile)
  const run = ++planModelRun
  planModelsProfile = profileId
  set(planModels, [])
  if (!profileId) return
  try {
    const result = await plugin.request('plan.models', { profileId })
    if (run !== planModelRun) return
    set(planModels, result.models)
    set(planMessage, result.message ?? '')
  } catch {
    if (run === planModelRun) set(planMessage, tr('plan.error.request'))
  }
}

async function loadPlan(): Promise<void> {
  const result = await plugin.request('plan.status', {})
  set(planStatus, result)
  if (result.paused) set(providerOpen, true)
  if (!planInitialized) {
    planInitialized = true
    if (result.copilot) set(providerChoice, 'copilot')
    if (result.active) {
      set(providerChoice, 'chatgpt-plan')
      set(planProfile, result.active.profileId)
      set(planModel, result.active.model)
    }
  }
  if (!result.profiles.some((p) => p.id === read(planProfile))) {
    set(planProfile, result.profiles.find((p) => p.ready)?.id ?? result.profiles[0]?.id ?? '')
    set(planModel, '')
  }
  if (read(providerChoice) === 'chatgpt-plan' && planModelsProfile !== read(planProfile) && !result.paused && result.profiles.some((p) => p.id === read(planProfile) && p.ready)) await loadPlanModels()
}

async function pollPlanLogin(): Promise<void> {
  const result = await plugin.request('plan.loginStatus', {})
  const wasPending = read(loginPending)
  set(loginPending, result.pending)
  if (result.message) set(planMessage, result.message)
  if (wasPending && !result.pending) {
    set(loginUrl, '')
    await loadPlan()
    if (result.profileId && !result.message) {
      const selected = result.profileId === read(planProfile)
      set(planProfile, result.profileId)
      if (!selected) set(planModel, '')
      await loadPlanModels()
    }
  }
}

async function signInPlan(profileId?: string): Promise<void> {
  set(planBusy, true)
  set(planMessage, '')
  try {
    const result = await plugin.request('plan.login', profileId ? { profileId } : {})
    set(loginUrl, result.url ?? '')
    set(loginPending, Boolean(result.url))
    set(planMessage, result.message ?? tr('plan.openHint'))
  } catch {
    set(planMessage, tr('plan.error.request'))
  } finally {
    set(planBusy, false)
  }
}

async function openPlanUrl(url: string): Promise<void> {
  try {
    const result = await shell.openExternal(url)
    if (!result.opened) set(planMessage, tr('plan.openFailed'))
  } catch {
    set(planMessage, tr('plan.error.request'))
  }
}

async function activatePlan(): Promise<void> {
  if (read(testing)) return
  set(testing, true)
  set(outcome, null)
  try {
    const result = await plugin.request('plan.activate', { profileId: read(planProfile), model: read(planModel).trim() })
    set(outcome, result)
    if (result.ok) {
      await loadPlan()
      const acknowledged = await storage.get('plan.welcomeAcknowledged')
      if (!acknowledged) set(planWelcome, true)
    }
  } catch {
    set(outcome, { ok: false, message: tr('plan.error.request'), ms: null })
  } finally {
    set(testing, false)
  }
}

const status = atom<StatusSnapshot | null>(null)
const stats = atom<StatsSnapshot | null>(null)
const mode = atom<CompletionMode>('auto')
const presetId = atom<PresetId>('openai')
const baseUrl = atom('')
const model = atom('')
const draftKey = atom('')
const workspaceSignatures = atom(false)
const savedTimeout = atom<number | null>(null)
const draftTimeout = atom<string | null>(null)
const savingTimeout = atom(false)
const timeoutSaveFailed = atom(false)
const testing = atom(false)
const outcome = atom<Outcome | null>(null)
const providerOpen = atom<boolean | null>(null)
const models = atom<string[]>([])
const modelsPhase = atom<'idle' | 'loading' | 'done' | 'failed'>('idle')
const modelsMessage = atom('')
const modelMode = atom<'list' | 'type'>('list')
const modelSearch = atom('')
const speeds = atom<Speeds>({})
const usage = atom<Speeds>({})
const typeOpen = atom(false)
const bench = atom<{ done: number; total: number } | null>(null)
// Why the panel could not load, when the worker did not answer; without it the panel would just look empty.
const loadError = atom<string | null>(null)
const confirmingReset = atom(false)
let modelsRun = 0
let benchRun = 0

// The provider as it was last read from the settings, to tell a change of it from a change of anything else.
const savedProvider = atom('')

async function loadSettings(): Promise<void> {
  const saved = await settings.get()
  const format = parseFormat(saved.format)
  const url = String(saved.baseUrl ?? '')
  const name = String(saved.model ?? '')
  set(mode, completionMode(saved))
  set(workspaceSignatures, saved.workspaceSignatures === true)
  set(savedTimeout, completionTimeout(saved.completionTimeoutMs))
  // Why only when the provider itself changed: this also runs when any other setting changes (the on/off switch, or
  // the first of the three writes of a save), and what the person has picked and not saved yet must survive that.
  const provider = [format, url, name].join('\n')
  if (provider !== read(savedProvider)) {
    set(savedProvider, provider)
    set(presetId, presetFor(format, url).id)
    if (read(providerChoice) !== 'chatgpt-plan' && read(providerChoice) !== 'copilot') set(providerChoice, presetFor(format, url).id)
    set(baseUrl, url)
    set(model, name)
  }
}

/** Whether asking the provider for its models can work: an address, and a key when one is needed. */
function canLoadModels(hasKey: boolean): boolean {
  const kind = presetById(read(presetId)).keyKind
  return Boolean(hostOf(read(baseUrl))) && (kind !== 'required' || hasKey || read(draftKey).trim() !== '')
}

async function loadModels(): Promise<void> {
  const run = ++modelsRun
  set(modelsPhase, 'loading')
  set(modelsMessage, '')
  try {
    const result = await plugin.request('models.list', {
      format: presetById(read(presetId)).format,
      baseUrl: read(baseUrl),
      key: read(draftKey)
    })
    if (run === modelsRun) {
      set(models, result.models)
      set(modelsPhase, result.ok ? 'done' : 'failed')
      set(modelsMessage, result.message)
    }
  } catch (error) {
    if (run === modelsRun) {
      set(modelsPhase, 'failed')
      set(modelsMessage, errorMessage(error))
    }
  }
}

function forgetModels(): void {
  modelsRun += 1
  benchRun += 1
  set(models, [])
  set(modelsPhase, 'idle')
  set(modelSearch, '')
  set(speeds, {})
  set(bench, null)
  set(typeOpen, false)
}

/** What each model gave in real use against this address: a median, so one slow request is not it. */
async function loadUsage(): Promise<void> {
  const answer = await plugin.request('models.usage', { baseUrl: read(baseUrl) })
  set(
    usage,
    Object.fromEntries(Object.entries(answer.usage).map(([id, u]) => [id, { ok: true, ms: u.ms, uses: u.uses }]))
  )
}

async function loadStats(): Promise<void> {
  set(stats, await plugin.request('stats.get', {}))
}

/** Clearing cannot be taken back, so the first press only arms the button and the second one clears. */
async function resetStats(): Promise<void> {
  if (!read(confirmingReset)) {
    set(confirmingReset, true)
    setTimeout(() => set(confirmingReset, false), RESET_CONFIRM_MS)
    return
  }
  set(confirmingReset, false)
  await plugin.request('stats.reset', {})
  await loadStats()
}

/** Times the given models a few at a time, so results (and the order of the list) fill in as they arrive. */
async function benchModels(ids: string[]): Promise<void> {
  const run = ++benchRun
  const format = presetById(read(presetId)).format
  set(bench, { done: 0, total: ids.length })
  for (let start = 0; start < ids.length; start += BENCH_BATCH_SIZE) {
    const batch = ids.slice(start, start + BENCH_BATCH_SIZE)
    let results: { model: string; ok: boolean; ms: number | null }[]
    try {
      const answer = await plugin.request('models.bench', {
        format,
        baseUrl: read(baseUrl),
        key: read(draftKey),
        models: batch
      })
      results = answer.results
    } catch {
      // Why: a request that could not even be sent counts as a failed test for these models.
      results = batch.map((model) => ({ model, ok: false, ms: null }))
    }
    if (run !== benchRun) {
      return
    }
    const found = Object.fromEntries(results.map((r) => [r.model, { ok: r.ok, ms: r.ms }]))
    set(speeds, { ...read(speeds), ...found })
    set(bench, { done: Math.min(start + batch.length, ids.length), total: ids.length })
  }
  set(bench, null)
}

/** Runs once before the first render. */
export function setup(ctx: PanelContext): void {
  planInitialized = false
  planModelsProfile = ''
  // Why: the worker has no UI language of its own; it reads this to speak the person's language.
  void storage.set('locale', env.locale).catch(() => undefined)
  void (async () => {
    await loadSettings()
    await loadPlan().catch(() => set(planMessage, tr('plan.error.request')))
    await pollPlanLogin().catch(() => set(planMessage, tr('plan.error.request')))
    const snapshot = await plugin.request('status.get', {})
    set(status, snapshot)
    void loadUsage().catch(() => undefined)
    void loadStats().catch(() => undefined)
    if (read(providerChoice) !== 'copilot' && canLoadModels(snapshot.hasKey)) {
      await loadModels()
    }
  })().catch((error: unknown) => set(loadError, errorMessage(error)))
  const loginTimer = setInterval(() => {
    if (read(loginPending)) void pollPlanLogin().catch(() => set(planMessage, tr('plan.error.request')))
  }, 1500)
  ctx.signal.addEventListener('abort', () => clearInterval(loginTimer), { once: true })
  ctx.subscriptions.push(
    { dispose: () => clearInterval(loginTimer) },
    plugin.on('copilot.message', ({ message }) => set(copilotNotice, message)),
    plugin.on('plan.changed', () => void loadPlan().catch(() => set(planMessage, tr('plan.error.request')))),
    plugin.on('status.changed', (snapshot) => {
      set(status, snapshot)
      // Why: a test that failed is old news once suggestions work; left up, it says "could not connect" over them.
      if (snapshot.state === 'on' && read(outcome)?.ok === false) {
        set(outcome, null)
      }
      void loadUsage().catch(() => undefined)
      void loadStats().catch(() => undefined)
    }),
    settings.onDidChange(() => void loadSettings().catch(() => undefined))
  )
}

function choosePreset(id: string): void {
  set(outcome, null)
  if (id === 'copilot') {
    set(providerChoice, id)
    forgetModels()
    return
  }
  if (id === 'chatgpt-plan') {
    set(providerChoice, 'chatgpt-plan')
    forgetModels()
    void loadPlan().catch(() => set(planMessage, tr('plan.error.request')))
    return
  }
  const preset = presetById(id)
  set(presetId, preset.id)
  set(providerChoice, preset.id)
  set(outcome, null)
  forgetModels()
  if (preset.baseUrl !== null) {
    set(baseUrl, preset.baseUrl)
    set(model, preset.model)
  }
  void loadUsage().catch(() => undefined)
  if (preset.keyKind === 'none') {
    void loadModels()
  }
}

function editBaseUrl(value: string): void {
  set(baseUrl, value)
  // Why: typing a known address makes it that provider; any other address is a custom one.
  set(presetId, presetFor(presetById(read(presetId)).format, value).id)
  set(outcome, null)
  forgetModels()
  void loadUsage().catch(() => undefined)
}

async function saveAndTest(): Promise<void> {
  if (read(testing)) {
    return
  }
  set(testing, true)
  set(outcome, null)
  // Why read first: each write below tells the panel the settings changed, and nothing read after that is sure
  // to still be what the person chose.
  const hadActivePlan = Boolean(read(planStatus)?.active || read(planStatus)?.copilot)
  const chosen = { format: presetById(read(presetId)).format, baseUrl: read(baseUrl).trim(), model: read(model).trim() }
  try {
    await settings.set('format', chosen.format)
    await settings.set('baseUrl', chosen.baseUrl)
    await settings.set('model', chosen.model)
    const key = read(draftKey).trim()
    if (key) {
      await plugin.request('key.set', { key })
      set(draftKey, '')
    }
    const result = hadActivePlan
      ? await plugin.request('plan.activateApi', {})
      : await plugin.request('provider.test', {})
    await loadPlan().catch(() => set(planMessage, tr('plan.error.request')))
    set(outcome, result)
    if (result.ok) {
      set(providerOpen, false)
      void loadModels()
    }
  } catch (error) {
    set(outcome, { ok: false, message: errorMessage(error), ms: null })
  } finally {
    set(testing, false)
  }
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1)
}

/** The one message that matters right now, or nothing when everything is fine. */
function Notice() {
  const result = read(outcome)
  const current = read(status)
  const failed = read(loadError)
  if (failed !== null && !current) {
    return (
      <Callout tone="danger" icon="error" title={tr('load.failed')}>
        {failed}
      </Callout>
    )
  }
  if (result) {
    return result.ok ? (
      <Callout tone="success" icon="check" title={tr('test.ok.title')}>
        {tr('test.ok.body', { seconds: seconds(result.ms ?? 0) })}
      </Callout>
    ) : (
      <Callout tone="danger" icon="error" title={tr('test.fail.title')}>
        {result.message}
      </Callout>
    )
  }
  if (current?.state === 'setup' && read(providerChoice) !== 'copilot' && read(providerChoice) !== 'chatgpt-plan') {
    const needsKey = presetById(read(presetId)).keyKind === 'required'
    return (
      <Callout tone="warning" icon="info" title={tr('setup.title')}>
        {needsKey ? tr('setup.withKey') : tr('setup.noKey')}
      </Callout>
    )
  }
  if (current?.state === 'slow') {
    return (
      <Callout tone="warning" icon="warning" title={tr('slow.title')}>
        {tr('slow.body', { seconds: (current.lastTimeoutMs ?? read(savedTimeout) ?? DEFAULT_COMPLETION_TIMEOUT_MS) / 1000 })}
      </Callout>
    )
  }
  if (current?.state === 'error') {
    return (
      <Callout tone="danger" icon="error" title={tr('error.title')}>
        {current.reason ?? ''}
      </Callout>
    )
  }
  return null
}

function BaseUrlField() {
  const preset = presetById(read(presetId))
  return (
    <Stack gap="xs">
      <Input
        label={tr('baseUrl')}
        placeholder="https://"
        value={read(baseUrl)}
        onChange={editBaseUrl}
        onSubmit={() => void saveAndTest()}
      />
      <Text muted size="sm">{preset.baseUrl === null ? tr('baseUrl.hint') : tr('baseUrl.known')}</Text>
    </Stack>
  )
}

function KeyField(props: { hasKey: boolean }) {
  const preset = presetById(read(presetId))
  if (preset.keyKind === 'none') {
    return <Text muted size="sm">{tr('apiKey.local')}</Text>
  }
  const host = hostOf(read(baseUrl))
  return (
    <Stack gap="xs">
      <Input
        label={tr('apiKey')}
        type="password"
        placeholder={props.hasKey ? tr('apiKey.saved') : tr('apiKey.empty')}
        value={read(draftKey)}
        onChange={(value) => {
          set(draftKey, value)
          set(outcome, null)
        }}
        onSubmit={() => void saveAndTest()}
      />
      <Text muted size="sm">
        {preset.keyKind === 'optional' || !host ? tr('apiKey.optional') : tr('apiKey.hint', { host })}
      </Text>
    </Stack>
  )
}

/** The plain text field for a model name: always there when there is no list to pick from. */
function ModelInput() {
  const preset = presetById(read(presetId))
  return (
    <Stack gap="xs">
      <Input
        label={tr('model')}
        placeholder={preset.model}
        value={read(model)}
        onChange={(value) => {
          set(model, value)
          set(outcome, null)
        }}
        onSubmit={() => void saveAndTest()}
      />
      <Text muted size="sm">{tr('model.typeHint')}</Text>
    </Stack>
  )
}

/** Why there is no list yet (loading, failed, no key) and the way to load it. */
function ModelStatus(props: { hasKey: boolean }) {
  const phase = read(modelsPhase)
  const needsKey = presetById(read(presetId)).keyKind === 'required' && !props.hasKey && read(draftKey).trim() === ''
  return (
    <Stack gap="xs">
      {phase === 'loading' ? <Spinner label={tr('models.loading')} /> : null}
      {phase === 'failed' ? <Text tone="danger" size="sm">{tr('models.failed', { reason: read(modelsMessage) })}</Text> : null}
      {phase === 'done' ? <Text muted size="sm">{tr('models.none')}</Text> : null}
      {phase === 'idle' && needsKey ? <Text muted size="sm">{tr('models.needKey')}</Text> : null}
      <Row>
        <Button
          variant="ghost"
          size="sm"
          icon="refresh"
          disabled={phase === 'loading' || !canLoadModels(props.hasKey)}
          onPress={() => void loadModels()}
        >
          {tr('models.load')}
        </Button>
      </Row>
    </Stack>
  )
}

/** The provider's models, fastest first once timed, with the speed test where it is worth offering. */
function ModelList(props: { hasKey: boolean; compact: boolean }) {
  const phase = read(modelsPhase)
  const all = read(models)
  // Why: real usage beats a single test, so it wins where both exist.
  const timings: Speeds = { ...read(speeds), ...read(usage) }
  const running = read(bench)
  const policy = presetById(read(presetId)).bench
  const limitMs = DEFAULT_COMPLETION_TIMEOUT_MS
  const matched = filterModels(all, read(modelSearch))
  const ranked = rankModels(matched, timings, limitMs)
  const best = recommendedModels(ranked, timings, limitMs)
  const chosen = all.includes(read(model).trim()) ? read(model).trim() : ''
  const capped = ranked.slice(0, MODEL_LIST_MAX_SHOWN)
  // Why: the chosen model must stay in the list even when it ranks beyond the first page.
  const shown = chosen && !capped.includes(chosen) ? [chosen, ...capped.slice(0, -1)] : capped
  const untested = pickCandidates(ranked, timings, policy === 'all' ? ranked.length : BENCH_MAX_MODELS, chosen)
  const tested = matched.some((id) => timings[id])
  const usedReal = matched.some((id) => timings[id]?.uses)
  const fastest = best[0]
  return (
    <Stack gap="xs">
      {phase === 'loading' ? <Spinner label={tr('models.loading')} /> : null}
      {!props.compact ? (
        <Input
          label={tr('models.search')}
          type="search"
          placeholder={tr('models.search')}
          value={read(modelSearch)}
          onChange={(value) => set(modelSearch, value)}
        />
      ) : null}
      {shown.length > 0 ? (
        <Select
          label={tr('models.pick')}
          placeholder={tr('models.placeholder')}
          value={chosen}
          options={shown.map((id) => ({ value: id, label: modelLabel(id, timings[id], best.includes(id)) }))}
          onChange={(value) => {
            set(model, value)
            set(outcome, null)
          }}
        />
      ) : null}
      {running ? (
        <Progress
          label={tr('models.benching', { done: running.done, total: running.total })}
          value={Math.round((running.done / running.total) * 100)}
        />
      ) : null}
      {!running && fastest && fastest !== chosen ? (
        <Button
          size="sm"
          icon="zap"
          onPress={() => {
            set(model, fastest)
            set(outcome, null)
          }}
        >
          {tr('models.useFastest', { model: fastest, seconds: seconds(timings[fastest]?.ms ?? 0) })}
        </Button>
      ) : null}
      {!running && policy !== 'off' && tested && best.length === 0 ? (
        <Text tone="warning" size="sm">{tr('models.noneFast', { seconds: limitMs / 1000 })}</Text>
      ) : null}
      {matched.length > shown.length ? (
        <Text muted size="sm">{tr('models.count', { shown: shown.length, total: matched.length })}</Text>
      ) : null}
      {policy !== 'off' && !running ? (
        <Text muted size="sm">
          {untested.length === 0 && tested
            ? tr(props.compact ? 'models.allTestedShort' : 'models.allTested')
            : tr('models.benchHint')}
        </Text>
      ) : null}
      {usedReal ? <Text muted size="sm">{tr('models.usedHint')}</Text> : null}
      <Row>
        {policy !== 'off' ? (
          <Button
            variant="outline"
            size="sm"
            icon="gauge"
            disabled={Boolean(running) || untested.length === 0}
            onPress={() => void benchModels(untested)}
          >
            {tr('models.bench', { count: untested.length })}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          icon="refresh"
          disabled={phase === 'loading' || Boolean(running) || !canLoadModels(props.hasKey)}
          onPress={() => void loadModels()}
        >
          {tr('models.load')}
        </Button>
      </Row>
    </Stack>
  )
}

/**
 * Picking a model, in the simplest form the list allows: just a text field when there is no list,
 * a plain picker for a short list, and a searchable list plus a typing tab for a long one.
 */
function ModelField(props: { hasKey: boolean }) {
  const phase = read(modelsPhase)
  const all = read(models)
  const typed = read(model).trim()
  const timeoutSeconds = (read(savedTimeout) ?? DEFAULT_COMPLETION_TIMEOUT_MS) / 1000
  if (all.length === 0 || (phase !== 'done' && phase !== 'loading')) {
    return (
      <Stack gap="xs">
        <ModelInput />
        <ModelStatus hasKey={props.hasKey} />
        <Text muted size="sm">{tr('model.hint', { seconds: timeoutSeconds })}</Text>
      </Stack>
    )
  }
  if (all.length <= SHORT_LIST_MAX) {
    // Why: a model the list does not show (new, preview, custom) must still be reachable.
    const typing = read(typeOpen) || (typed !== '' && !all.includes(typed))
    return (
      <Stack gap="xs">
        <ModelList hasKey={props.hasKey} compact />
        {typing ? (
          <ModelInput />
        ) : (
          <Row>
            <Button variant="ghost" size="sm" icon="edit" onPress={() => set(typeOpen, true)}>
              {tr('models.typeInstead')}
            </Button>
          </Row>
        )}
        <Text muted size="sm">{tr('model.hint', { seconds: timeoutSeconds })}</Text>
      </Stack>
    )
  }
  return (
    <Stack gap="xs">
      <Tabs
        label={tr('mode.label')}
        value={read(modelMode)}
        onChange={(value) => set(modelMode, value === 'type' ? 'type' : 'list')}
      >
        <Tab value="list" label={tr('mode.list')} icon="search">
          <ModelList hasKey={props.hasKey} compact={false} />
        </Tab>
        <Tab value="type" label={tr('mode.type')} icon="edit">
          <ModelInput />
        </Tab>
      </Tabs>
      <Text muted size="sm">{tr('model.hint', { seconds: timeoutSeconds })}</Text>
    </Stack>
  )
}

function PlanForm() {
  const state = read(planStatus)
  const profile = state?.profiles.find((p) => p.id === read(planProfile))
  const accounts = planAccounts(state?.profiles ?? [])
  const accountKey = profile?.accountKey ?? profile?.id ?? ''
  const authorizations = accounts.get(accountKey) ?? []
  const pending = read(loginPending)
  const busy = read(testing) || read(planBusy)
  const activeChoice = state?.active?.profileId === read(planProfile) && state.active.model === read(planModel)
  return (
    <Stack gap="sm">
      <Text size="sm">{tr('plan.description')}</Text>
      {read(planWelcome) ? (
        <Callout tone="success" title={tr('plan.welcome')}>
          <Stack gap="sm">
            <Text size="sm">{tr('plan.welcomeBody')}</Text>
            <Button onPress={() => { set(planWelcome, false); void storage.set('plan.welcomeAcknowledged', true) }}>{tr('plan.gotIt')}</Button>
          </Stack>
        </Callout>
      ) : null}
      {state?.paused ? <Callout tone="warning" title={tr('plan.limit')}>{tr('plan.limitBody')}</Callout> : null}
      <Button variant={state?.paused ? 'solid' : 'ghost'} onPress={() => void openPlanUrl('https://chatgpt.com/settings/usage')}>{tr('plan.manage')}</Button>
      <Button disabled={!state || busy || pending} onPress={() => void signInPlan(profile?.id)}>{tr('plan.signIn')}</Button>
      {accounts.size > 0 ? (
        <Button variant="ghost" disabled={busy || pending} onPress={() => void signInPlan()}>{tr('plan.addAccount')}</Button>
      ) : null}
      {read(loginUrl) ? <Button onPress={() => void openPlanUrl(read(loginUrl))}>{tr('plan.open')}</Button> : null}
      {pending ? <Stack gap="xs">
        <Spinner label={tr('plan.waiting')} />
        <Button variant="ghost" onPress={() => void plugin.request('plan.cancelLogin', {}).then(() => { set(loginPending, false); set(loginUrl, '') }).catch(() => set(planMessage, tr('plan.error.request')))}>{tr('plan.cancel')}</Button>
      </Stack> : null}
      {read(planMessage) ? <Text size="sm">{read(planMessage)}</Text> : null}
      {state && state.profiles.length > 0 ? <Stack gap="sm">
        <Select label={tr('plan.account')} disabled={busy || pending} value={accountKey}
          options={Array.from(accounts, ([value, saved]) => ({
            value,
            label: saved.length > 1 ? saved[0].label.replace(/ · [a-f0-9]{8}$/i, '') : saved[0].label
          }))}
          onChange={(value) => {
            const saved = accounts.get(value)
            const selected = saved?.find((p) => p.id === state.active?.profileId) ?? saved?.find((p) => p.ready) ?? saved?.[0]
            if (selected) selectPlanProfile(selected.id)
          }} />
        {authorizations.length > 1 ? (
          <Select label={tr('plan.authorization')} disabled={busy || pending} value={read(planProfile)}
            options={authorizations.map((p) => ({ value: p.id, label: p.label }))} onChange={selectPlanProfile} />
        ) : null}
        {!profile?.ready ? <Text tone="warning" size="sm">{tr('plan.reconnect')}</Text> : null}
        <Select label={tr('model')} disabled={busy} value={read(planModel)} placeholder={tr('models.placeholder')} options={read(planModels).map((m) => ({ value: m.id, label: m.label }))} onChange={(value) => { set(planModel, value); set(outcome, null) }} />
        <Button variant="ghost" disabled={busy} onPress={() => void loadPlanModels()}>{tr('models.load')}</Button>
        <Text muted size="sm">{tr('plan.testHint')}</Text>
        <Button disabled={busy || !profile?.ready || (!activeChoice && !read(planModels).some((m) => m.id === read(planModel)))} onPress={() => void activatePlan()}>{read(testing) ? tr('testing') : state.paused && state.active?.profileId === read(planProfile) ? tr('plan.retry') : tr('saveTest')}</Button>
        <Button variant="ghost" disabled={busy || pending} onPress={() => {
          void plugin.request('plan.disconnect', { profileId: read(planProfile) }).then(async ({ message }) => {
            await loadPlan()
            if (message) set(planMessage, message)
          }).catch(() => set(planMessage, tr('plan.error.request')))
        }}>{tr('plan.disconnect')}</Button>
      </Stack> : null}
    </Stack>
  )
}

function CompletionTimeoutField() {
  const saved = read(savedTimeout)
  const draft = read(draftTimeout)
  const value = draft ?? String(saved ?? DEFAULT_COMPLETION_TIMEOUT_MS)
  const timeout = /^[0-9]+$/.test(value) ? Number(value) : NaN
  const valid = isCompletionTimeout(timeout)
  const disabled = read(savingTimeout) || saved === null

  async function save(): Promise<void> {
    if (disabled || !valid || timeout === saved) return
    set(savingTimeout, true)
    set(timeoutSaveFailed, false)
    try {
      await settings.set('completionTimeoutMs', timeout)
      set(savedTimeout, timeout)
      set(draftTimeout, null)
    } catch {
      set(timeoutSaveFailed, true)
    } finally {
      set(savingTimeout, false)
    }
  }

  return (
    <Stack gap="xs">
      <Input
        label={tr('timeout.label')}
        value={value}
        disabled={disabled}
        invalid={!valid}
        onChange={(text) => {
          set(draftTimeout, text)
          set(timeoutSaveFailed, false)
        }}
        onSubmit={() => void save()}
      />
      <Text muted={valid} tone={valid ? undefined : 'warning'} size="sm">{tr('timeout.hint')}</Text>
      <Row>
        <Button variant="ghost" size="sm" disabled={disabled || !valid || timeout === saved} onPress={() => void save()}>
          {tr('timeout.save')}
        </Button>
      </Row>
      {read(timeoutSaveFailed) ? <Text tone="danger" size="sm">{tr('timeout.failed')}</Text> : null}
    </Stack>
  )
}

const copilotMessage = atom('')
const copilotNotice = atom('')

async function connectCopilot(login: boolean) {
  if (read(testing)) return
  set(testing, true)
  set(outcome, null)
  try {
    if (login) {
      const result = await plugin.request('copilot.login', {})
      set(copilotMessage, result.message ?? (result.code ? tr('copilot.code', { code: result.code }) : tr('copilot.ready')))
    } else {
      const result = await plugin.request('copilot.activate', {})
      set(outcome, result)
      if (result.ok) {
        set(copilotMessage, '')
        set(providerOpen, false)
        await loadPlan()
      }
    }
  } catch {
    set(outcome, { ok: false, message: tr('copilot.error'), ms: null })
  } finally {
    set(testing, false)
  }
}

function CopilotForm() {
  const busy = read(testing)
  return (
    <Stack gap="md">
      <Text muted size="sm">{tr('copilot.description')}</Text>
      <Button variant="ghost" disabled={busy} onPress={() => void connectCopilot(true)}>{tr('copilot.login')}</Button>
      {read(copilotNotice) ? <Text>{read(copilotNotice)}</Text> : null}
      {read(copilotMessage) ? <Text>{read(copilotMessage)}</Text> : null}
      <Button icon="check" disabled={busy} onPress={() => void connectCopilot(false)}>{busy ? tr('testing') : tr('saveTest')}</Button>
    </Stack>
  )
}

function ProviderForm(props: { hasKey: boolean }) {
  const busy = read(testing)
  return (
    <Stack gap="md">
      <Select
        label={tr('provider')}
        disabled={busy}
        value={read(providerChoice)}
        options={[{ value: 'copilot', label: 'GitHub Copilot' }, { value: 'chatgpt-plan', label: tr('plan.provider') }, ...PRESETS.map((p) => ({ value: p.id, label: tr(`preset.${p.id}`) }))]}
        onChange={choosePreset}
      />
      {read(providerChoice) === 'chatgpt-plan' ? <PlanForm /> : read(providerChoice) === 'copilot' ? <CopilotForm /> : <Stack gap="md">
      <BaseUrlField />
      <KeyField hasKey={props.hasKey} />
      <ModelField hasKey={props.hasKey} />
      <Button icon="check" disabled={busy} onPress={() => void saveAndTest()}>
        {busy ? tr('testing') : tr('saveTest')}
      </Button>
      </Stack>}
      {read(providerChoice) !== 'copilot' ? <Switch label={tr('workspaceSignatures')} checked={read(workspaceSignatures)}
        onChange={(checked) => void settings.set('workspaceSignatures', checked)} /> : null}
      <CompletionTimeoutField />
    </Stack>
  )
}

/** Whole percent of `part` in `whole`, or a dash when there is nothing to divide by. */
function percent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–'
}

/** A day in the person's own way of writing dates. */
function day(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(env.locale, { dateStyle: 'medium' })
  } catch {
    // Why: a language tag this runtime does not know must not take the panel down.
    return new Date(ms).toISOString().slice(0, 10)
  }
}

/** How the model in use has done in real use. Counted on this computer only. */
function Statistics() {
  const data = read(stats)
  const s = data?.summary
  const hasData = s !== undefined && s.shown + s.accepted + s.partial + s.stale + (s.firstText?.samples ?? 0) + s.samples + s.timeout + s.cancelled + s.empty > 0
  const latencyValue = (stage: { samples: number; p50: number | null; p95: number | null } | undefined) =>
    stage?.samples ? tr('stats.latencyValue', { p50: stage.p50!, p95: stage.p95!, count: stage.samples }) : tr('stats.noSamples')
  const displayRow = { label: tr('stats.display'), value: latencyValue(s?.display) }
  const first = s?.firstText
  const firstTextValue = first ? latencyValue(first) : tr('stats.notApplicable')
  const confirming = read(confirmingReset)
  return (
    <Collapsible title={tr('stats.title')}>
      <Stack gap="xs">
        {hasData && s && data ? (
          <Stack gap="xs">
            <KeyValue
              label={tr('stats.title')}
              items={[
                { label: tr('stats.shown'), value: s.shown },
                { label: tr('stats.accepted'), value: tr('stats.ofShown', { count: s.accepted, percent: percent(s.accepted, s.shown) }) },
                { label: tr('stats.partial'), value: s.partial },
                { label: tr('stats.kept'), value: tr('stats.ofAccepted', { count: s.kept, percent: percent(s.kept, s.accepted) }) },
                { label: tr('stats.undone'), value: s.undone },
                { label: tr('stats.stale'), value: s.stale },
                { label: tr('stats.latency'), value: latencyValue(s) },
                { label: tr('stats.firstText'), value: firstTextValue },
                displayRow,
                { label: tr('stats.timeout'), value: s.timeout },
                { label: tr('stats.cancelled'), value: s.cancelled },
                { label: tr('stats.empty'), value: s.empty }
              ]}
            />
            <Text muted size="sm">{tr('stats.since', { date: day(data.since) })}</Text>
            <Row>
              <Button variant="ghost" size="sm" icon="delete" tone={confirming ? 'danger' : 'neutral'} onPress={() => void resetStats()}>
                {tr(confirming ? 'stats.resetConfirm' : 'stats.reset')}
              </Button>
            </Row>
          </Stack>
        ) : (
          <Stack gap="xs">
            <Text muted size="sm">{tr('stats.none')}</Text>
            {s && <KeyValue label={tr('stats.title')} items={[{ label: tr('stats.firstText'), value: firstTextValue }, displayRow]} />}
          </Stack>
        )}
      </Stack>
    </Collapsible>
  )
}

function Help() {
  return (
    <Collapsible title={tr('help.title')}>
      <Stack gap="sm">
        <Text size="sm">{tr('help.pause')}</Text>
        <Text size="sm">{tr('help.accept')}</Text>
        <Text size="sm">{tr('help.partial')}</Text>
        <Text size="sm">{tr('help.bar')}</Text>
        <Text size="sm">{tr('help.offline')}</Text>
        <Text size="sm" muted>{tr('help.privacy')}</Text>
      </Stack>
    </Collapsible>
  )
}

/** "Where · which model", skipping whichever half is empty. */
function summary(where: string, modelName: string): string {
  return [where, modelName].filter(Boolean).join(' · ')
}

export default function Panel() {
  const plan = read(planStatus)
  const current = read(status)
  const state = current?.state
  const needsAttention = state === 'setup' || state === 'slow' || state === 'error'
  const preset = presetById(read(presetId))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>{tr('title')}</Heading>
        {state ? <Badge tone={STATE_TONES[state]}>{tr(`state.${state}`)}</Badge> : null}
      </Row>
      {current ? (
        <Text muted size="sm">{tr(`dest.${current.destination}`, { host: current.host })}</Text>
      ) : read(loadError) === null ? (
        <Skeleton shape="text" lines={1} label={tr('loading')} />
      ) : null}
      <Select
        label={tr('completionMode.label')}
        value={read(mode)}
        options={COMPLETION_MODES.map((value) => ({ value, label: tr(`completionMode.${value}`) }))}
        onChange={(value) => void settings.set('completionMode', value)}
      />
      <Notice />
      {plan?.active ? <Stack gap="xs">
        <Text muted size="sm">{tr('plan.using', { model: summary(plan.profiles.find((p) => p.id === plan.active?.profileId)?.label ?? '', plan.active.model) })}</Text>
        {read(providerChoice) !== 'chatgpt-plan' ? <Button variant={plan.paused ? 'solid' : 'ghost'} onPress={() => void openPlanUrl('https://chatgpt.com/settings/usage')}>{tr('plan.manage')}</Button> : null}
      </Stack> : null}
      {state === 'on' && current ? (
        <Stack gap="xs">
          <Text muted size="sm">{tr('ready.body')}</Text>
          {current.lastMs !== null ? (
            <Text muted size="sm">
              {tr('stats.line', { seconds: seconds(current.lastMs), count: current.suggested })}
            </Text>
          ) : null}
        </Stack>
      ) : null}
      <Collapsible
        title={tr('provider.title')}
        description={read(providerChoice) === 'copilot' ? 'GitHub Copilot' : read(providerChoice) === 'chatgpt-plan' ? summary(tr('plan.provider'), read(planModel)) : summary(
          preset.baseUrl === null ? hostOf(read(baseUrl)) : tr(`preset.${preset.id}`),
          read(model)
        )}
        open={read(providerOpen) ?? needsAttention}
        onChange={(open) => set(providerOpen, open)}
      >
        <ProviderForm hasKey={current?.hasKey ?? false} />
      </Collapsible>
      <Statistics />
      <Help />
    </Stack>
  )
}
