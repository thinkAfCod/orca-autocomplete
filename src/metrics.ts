// Counters for how the suggestions do in real use, kept on this computer only: nothing here is sent
// anywhere. Pure functions over a plain object, so the worker can store it as JSON and tests can read it.

/**
 * What the editor can tell the worker about a suggestion it showed:
 * `shown` it appeared, `accepted` the whole of it was taken, `partial` a word or line of it was taken,
 * `kept` the accepted text was still there half a minute later, `undone` it was removed within seconds,
 * `stale` it arrived after the text or cursor had already moved on.
 */
export const EVENT_KINDS = ['shown', 'accepted', 'partial', 'kept', 'undone', 'stale'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export type ModelStats = {
  shown: number
  accepted: number
  partial: number
  kept: number
  undone: number
  stale: number
  /** How long answers took, in ms, newest last; a timeout counts as the time it waited. */
  latency: number[]
  displayMs?: number[]
  firstTextMs?: number[]
  completeMs?: number[]
  timeout?: number
  cancelled?: number
  empty?: number
}
export type RequestOutcome = 'timeout' | 'cancelled' | 'empty'
export type Stats = { since: number; models: Record<string, ModelStats> }

type Timing = { p50: number | null; p95: number | null; samples: number }
export type Summary = Record<EventKind | RequestOutcome, number> & Timing & { firstText: Timing | null; display: Timing }

// Enough samples for a p95 to mean something, few enough to stay small in storage.
const LATENCY_SAMPLES = 50
const MODELS_KEPT = 40

const emptyModel = (): ModelStats => ({ shown: 0, accepted: 0, partial: 0, kept: 0, undone: 0, stale: 0, latency: [] })

export function emptyStats(now: number): Stats {
  return { since: now, models: {} }
}

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function isStats(value: unknown): value is Stats {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const { since, models } = value as Partial<Stats>
  if (!isCount(since) || typeof models !== 'object' || models === null) {
    return false
  }
  return Object.values(models).every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      EVENT_KINDS.every((kind) => isCount((entry as Record<string, unknown>)[kind])) &&
      Array.isArray(entry.latency) &&
      entry.latency.every(isCount) &&
      [entry.completeMs, entry.firstTextMs, entry.displayMs].every((samples) => samples === undefined || (Array.isArray(samples) && samples.every(isCount))) &&
      [entry.timeout, entry.cancelled, entry.empty].every((count) => count === undefined || isCount(count))
  )
}

/** The model's entry changed by `change`, moved last so the oldest models are the ones dropped. */
function updated(stats: Stats, key: string, change: (entry: ModelStats) => ModelStats): Stats {
  const { [key]: previous = emptyModel(), ...rest } = stats.models
  const next = { ...rest, [key]: change(previous) }
  const keys = Object.keys(next)
  for (const old of keys.slice(0, Math.max(0, keys.length - MODELS_KEPT))) {
    delete next[old]
  }
  return { ...stats, models: next }
}

export function bump(stats: Stats, key: string, kind: EventKind): Stats {
  return updated(stats, key, (entry) => ({ ...entry, [kind]: entry[kind] + 1 }))
}

export function withTime(stats: Stats, key: string, stage: 'completeMs' | 'firstTextMs' | 'displayMs', ms: number): Stats {
  return updated(stats, key, (entry) => ({ ...entry, [stage]: [...(entry[stage] ?? []), Math.round(ms)].slice(-LATENCY_SAMPLES) }))
}

export function withOutcome(stats: Stats, key: string, outcome: RequestOutcome): Stats {
  return updated(stats, key, (entry) => ({ ...entry, [outcome]: (entry[outcome] ?? 0) + 1 }))
}

/** Nearest-rank percentile (`p` from 0 to 100); null when there are no samples. */
export function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) {
    return null
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[Math.min(rank, sorted.length) - 1]
}

function timing(samples: number[]): Timing {
  return { p50: percentile(samples, 50), p95: percentile(samples, 95), samples: samples.length }
}

export function summarize(stats: Stats, key: string, streaming = false): Summary {
  const { latency: _legacy, completeMs = [], firstTextMs = [], displayMs = [], timeout = 0, cancelled = 0, empty = 0, ...counts } = stats.models[key] ?? emptyModel()
  return { ...counts, timeout, cancelled, empty, ...timing(completeMs), display: timing(displayMs), firstText: streaming ? timing(firstTextMs) : null }
}
