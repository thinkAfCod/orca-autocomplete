import * as monaco from 'monaco-editor/esm/vs/editor/edcore.main'
import { themeFor } from './editor-options.ts'

const themeName = 'orca-autocomplete'

// Orca supplies CSS colors, including formats such as oklch() that Monaco cannot parse.
// Paint one pixel per swatch and read the browser's sRGB conversion in one pass.
const swatches: Record<string, string[]> = {
  background: ['editor.background', 'editorGutter.background'],
  foreground: ['editor.foreground', 'editorCursor.foreground', 'editorLineNumber.activeForeground'],
  'muted-foreground': ['editorLineNumber.foreground', 'editorGhostText.foreground'],
  popover: ['editorWidget.background', 'editorSuggestWidget.background', 'editorHoverWidget.background'],
  'popover-foreground': ['editorWidget.foreground', 'editorSuggestWidget.foreground', 'editorHoverWidget.foreground'],
  border: ['editorWidget.border', 'editorSuggestWidget.border', 'editorHoverWidget.border'],
  accent: ['editorSuggestWidget.selectedBackground'],
  'accent-foreground': ['editorSuggestWidget.selectedForeground'],
  ring: ['focusBorder']
}

function frameColors(): Record<string, string> {
  const colors: Record<string, string> = {}
  const style = getComputedStyle(document.documentElement)
  const canvas = document.createElement('canvas')
  const entries = Object.entries(swatches)
  canvas.width = entries.length
  canvas.height = 1
  const ctx = canvas.getContext('2d')
  if (!ctx) return colors
  entries.forEach(([name], i) => {
    const value = style.getPropertyValue(`--orca-${name}`).trim()
    if (!value || !CSS.supports('color', value)) return
    ctx.fillStyle = 'transparent'
    ctx.fillStyle = value
    ctx.fillRect(i, 0, 1, 1)
  })
  const pixels = ctx.getImageData(0, 0, canvas.width, 1).data
  entries.forEach(([, keys], i) => {
    const rgba = pixels.subarray(i * 4, i * 4 + 4)
    if (!rgba[3]) return
    const hex = Array.from(rgba, (byte) => byte.toString(16).padStart(2, '0')).join('')
    for (const key of keys) colors[key] = '#' + (rgba[3] === 255 ? hex.slice(0, 6) : hex)
  })
  return colors
}

// Orca updates the frame before emitting theme, including changes within the same scheme.
// Inherit Monaco's syntax rules and any colors the host does not provide.
export function followOrcaTheme(): string {
  const define = (): void => {
    monaco.editor.defineTheme(themeName, {
      base: themeFor(document.documentElement.classList.contains('dark')),
      inherit: true,
      rules: [],
      colors: frameColors()
    })
  }
  define()
  orca.on('theme', define)
  return themeName
}
