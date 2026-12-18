import { isProse, RELATED_MAX_CHARS } from '../../src/complete.ts'

type Lines = { getLineContent(line: number): string; getLineCount(): number }

// Only complete declaration lines qualify. Leave ambiguous or multiline syntax to the normal cursor window.
function importBindings(line: string): string[] {
  const js = /^import\s+(?:type\s+)?([\w$*,{}\s]+?)\s+from\s+['"][^'"]+['"];?$/.exec(line)
  const python = /^(?:from [\w.]+ import |import )([\w., ]+)$/.exec(line)
  const bindings = js?.[1] ?? python?.[1]
  if (bindings) {
    return bindings.replace(/[{}]/g, '').split(',').map((part) => {
      const alias = part.trim().split(/\s+as\s+/).at(-1) ?? ''
      return alias.replace(/^type\s+/, '').split('.')[0]
    })
  }
  const qualified = /^(?:import|use)\s+(?:[\w]+(?:\.|::))+([\w]+);?$/.exec(line)
  return qualified ? [qualified[1]] : []
}

export function localDeclarations(model: Lines, cursorLine: number, language: string): string {
  if (isProse(language)) return ''
  const nearby = new Set<string>()
  for (let n = Math.max(1, cursorLine - 3); n <= Math.min(model.getLineCount(), cursorLine + 3); n++) {
    const line = model.getLineContent(n)
    if (!/^\s*(import |from |use )/.test(line)) {
      for (const name of line.slice(0, 2000).match(/[A-Za-z_$][\w$]*/g) ?? []) nearby.add(name)
    }
  }

  const declarations: string[] = []
  let method = ''
  const currentLine = model.getLineContent(cursorLine)
  let indent = currentLine.length - currentLine.trimStart().length
  for (let n = cursorLine - 1; n >= Math.max(1, cursorLine - 1000) && indent > 0; n--) {
    const line = model.getLineContent(n)
    const nextIndent = line.search(/\S/)
    if (nextIndent < 0 || nextIndent >= indent) continue
    indent = nextIndent
    const signature = line.trim()
    if (signature.length < RELATED_MAX_CHARS && /^(?:(?:export|default|public|private|static|async|pub)\s+)*(?:function|def|fn|func|fun|class)\s+[\w$]+[^{};]*[{:]$/.test(signature)) {
      declarations.push(method && /\bclass\s/.test(signature) ? method : signature)
      break
    }
    if (language === 'typescript' || language === 'javascript') {
      // Only use a method header when the next enclosing declaration confirms its class.
      method = /^(?:(?:public|private|protected|static|abstract|override|async|get|set)\s+)*#?[\w$]+(?:<[^{};]+>)?\s*\([^{};]*\)\s*(?::[^{};]+)?\s*\{$/.test(signature)
        && signature.length < RELATED_MAX_CHARS ? signature : ''
    }
  }
  let length = declarations.join('\n').length
  // Imports conventionally live at the top. Bound scanning cost even for large generated files.
  for (let n = 1; n <= Math.min(model.getLineCount(), 250); n++) {
    const source = model.getLineContent(n)
    // Indented Python imports may belong to another function or a conditional suite.
    if (language === 'python' && (n > cursorLine || /^\s/.test(source))) continue
    const line = source.trim()
    if (line.length + length + 1 > RELATED_MAX_CHARS || !importBindings(line).some((name) => nearby.has(name))) continue
    declarations.push(line)
    length += line.length + 1
  }
  return declarations.join('\n')
}
