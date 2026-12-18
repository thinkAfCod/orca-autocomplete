// What the worker and the panel must agree on about the plugin's state: one place, so they cannot drift apart.

export const COMPLETION_MODES = ['auto', 'manual', 'off'] as const
export type CompletionMode = typeof COMPLETION_MODES[number]

export function completionMode(settings: Record<string, unknown>): CompletionMode {
  const mode = settings.completionMode
  if (mode === 'auto' || mode === 'manual' || mode === 'off') return mode
  return settings.enabled === false ? 'off' : 'auto'
}

export const DEFAULT_COMPLETION_TIMEOUT_MS = 1800
export const MIN_COMPLETION_TIMEOUT_MS = 1000
export const MAX_COMPLETION_TIMEOUT_MS = 60_000

export function isCompletionTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= MIN_COMPLETION_TIMEOUT_MS && value <= MAX_COMPLETION_TIMEOUT_MS
}

export function completionTimeout(value: unknown): number {
  return isCompletionTimeout(value) ? value : DEFAULT_COMPLETION_TIMEOUT_MS
}

/** The colour of each state, on the status bar item and on the panel's badge. */
export const STATE_TONES = { on: 'success', off: 'neutral', setup: 'warning', error: 'danger', slow: 'warning' } as const

export type State = keyof typeof STATE_TONES
