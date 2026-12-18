import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Cursor = { line: number; character: number }

/** Prefer the nearest explicit type annotation or constructor before the cursor. */
export function nearbyType(prefix: string, cursor: Cursor) {
  const lines = prefix.split('\n')
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    const matches = [...lines[i].matchAll(/(?::\s*|\b(?:new|as|extends|implements)\s+)([A-Z][\w]*)\b/g)]
    const last = matches.at(-1)
    if (!last) continue
    const offset = i === lines.length - 1 ? cursor.character - lines[i].length : 0
    // A clipped first line has no reliable start column unless it also contains the cursor.
    if (i === 0 && lines.length > 1 && cursor.line >= lines.length) continue
    return { name: last[1], position: { line: cursor.line - (lines.length - 1 - i), character: offset + last.index + last[0].length - last[1].length } }
  }
}

// Recognize a complete, single-line alias before sending its right-hand side.
// More complex type syntax can span lines, so leave it to the local context.
const typeName = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\[\])*/.source
const union = `${typeName}(?:\\s*\\|\\s*${typeName})*`
const property = `(?:readonly\\s+)?[\\w$]+\\??\\s*:\\s*${union}`
const objectType = `\\{\\s*(?:${property}(?:\\s*[;,]\\s*${property})*\\s*[;,]?)?\\s*\\}`
const aliasBody = new RegExp(`^\\s*=\\s*(?:${objectType}|${union})\\s*;?\\s*$`)

type Location = { uri?: string; range?: { start?: Cursor } }

export async function signatureAt(root: string, sourceUri: string, result: unknown, name: string): Promise<string | undefined> {
  const locations = Array.isArray(result) ? result : [result]
  if (locations.length !== 1) return
  const location = locations[0] as Location | null
  const start = location?.range?.start
  if (!location?.uri?.startsWith('file:') || !start || !Number.isInteger(start.line) || start.line < 0) return
  const [base, target, source] = await Promise.all([realpath(root), realpath(fileURLToPath(location.uri)), realpath(fileURLToPath(sourceUri))])
  const path = relative(base, target)
  if (target === source || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) return
  if (!(await stat(target)).isFile()) return
  const file = await open(target, 'r')
  try {
    // Bounded reads also cap time spent finding a line in generated declarations.
    const { bytesRead, buffer } = await file.read(Buffer.alloc(64 * 1024))
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    if (bytesRead === buffer.length) lines.pop()
    const line = lines[start.line]
    if (!line || line.length > 500) return
    const header = /^\s*(?:(?:export|declare|abstract|public|pub|internal|final|sealed)\s+)*(?:class|interface|struct|enum|type|trait|record)\s+([A-Za-z_]\w*)\b/.exec(line)
    if (header?.[1] !== name) return
    if (/\btype\s/.test(header[0])) {
      if (!aliasBody.test(line.slice(header[0].length))) return
      const next = lines.slice(start.line + 1).find((part) => part.trim())
      if (!line.trimEnd().endsWith(';') && (next ? /^\s*(?:\||&|\.|\[|extends\b|\/[/\*])/.test(next) : bytesRead === buffer.length)) return
      return line.trim()
    }
    const signature = line.split(/[{};#]|\/[/\*]/u, 1)[0].trim()
    if (target.endsWith('.py')) return signature.split(':', 1)[0]
    return signature
  } finally {
    await file.close()
  }
}
