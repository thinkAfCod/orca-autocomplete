import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localDeclarations } from './local-context.ts'

function declarations(lines: string[], language = 'typescript'): string {
  return localDeclarations({ getLineContent: (n) => lines[n - 1], getLineCount: () => lines.length }, lines.length, language)
}

test('keeps the enclosing signature and imports with a nearby local binding', () => {
  const lines = [
    'import { Client as Api } from "network";',
    'import { Unused } from "other";',
    'export function send(client: Api) {',
    ...Array(160).fill('  // padding this file past the cursor window'),
    '  const api = new Api('
  ]
  assert.equal(declarations(lines), [lines[2], lines[0]].join('\n'))
  assert.equal(declarations([...lines, '}', 'new Api(']), lines[0])
  assert.equal(declarations(lines, 'markdown'), '')
})

test('collects whole declarations within the shared budget', () => {
  const imports = Array.from({ length: 100 }, (_, i) => `import { A } from "module-${i}";`)
  const related = declarations([...imports, 'const result = A('])
  assert.ok(related.length <= 2500)
  assert.ok(related.split('\n').every((line) => imports.includes(line)))
})

test('includes the active class method signature rather than its sibling', () => {
  const lines = ['class Repo {', '  private first(key: string) {', '    return key', '  }', '  async fetch(id: number): Promise<Row> {', '    if (id) {', '      return lookup(']
  assert.equal(declarations(lines), lines[4].trim())
})

test('Python imports in sibling functions do not enrich the active function', () => {
  const lines = ['from shared import Item', 'def sibling():', '    from private import Client', 'def current():', '    value = Client(Item(']
  assert.equal(declarations(lines, 'python'), [lines[3], lines[0]].join('\n'))
})
