import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { completeFrom, windowOf, type CompletionContext } from './complete.ts'
import { RpcConnection } from './lsp/jsonrpc.ts'

type Position = { line: number; character: number }
type Item = { insertText: string; range?: { start: Position; end: Position } }

// Orca can insert ghost text but cannot replace existing characters.
function insertion(item: Item, before: string, after: string, cursor: Position): string {
  if (typeof item.insertText !== 'string') return ''
  const text = item.insertText.replace(/\r\n/g, '\n')
  if (!item.range) return text
  const { start, end } = item.range
  if (start.line !== cursor.line || end.line !== cursor.line ||
      start.character < 0 || start.character > cursor.character || end.character < cursor.character) return ''
  const left = before.slice(before.length - cursor.character + start.character)
  const right = after.slice(0, end.character - cursor.character)
  if (right.length !== end.character - cursor.character || right.includes('\n') ||
      !text.startsWith(left) || !text.endsWith(right)) return ''
  return text.slice(left.length, text.length - right.length)
}

function startServer(child: ChildProcessWithoutNullStreams, showMessage: (message: string) => void) {
  let status = ''
  const rpc = new RpcConnection(frame => child.stdin.write(frame), {
    onRequest(method, params) {
      if (method === 'workspace/configuration') return (params as { items: unknown[] }).items.map(() => null)
      if (method === 'window/showMessageRequest') {
        const { message } = params as { message: string }
        if (typeof message === 'string') showMessage(message.slice(0, 500))
      }
      return null
    },
    onNotification(method, params) {
      if (method === 'didChangeStatus') status = (params as { kind: string }).kind
    }
  })
  let closed = false
  function close() {
    if (closed) return
    closed = true
    rpc.close()
    child.kill()
  }
  child.stdout.on('data', chunk => rpc.feed(chunk))
  child.stderr.resume()
  child.stdin.on('error', close)
  child.on('error', close)
  child.on('exit', close)
  const ready = rpc.request('initialize', {
    processId: process.pid, rootUri: null, capabilities: {},
    initializationOptions: {
      editorInfo: { name: 'Orca', version: '1.4.257' },
      editorPluginInfo: { name: 'Orca Autocomplete', version: '0.4.0' }
    }
  }, AbortSignal.timeout(10000)).then(() => {
    rpc.notify('initialized', {})
    rpc.notify('workspace/didChangeConfiguration', { settings: { telemetry: { telemetryLevel: 'off' } } })
  })
  void ready.catch(close)
  return { rpc, ready, close, get closed() { return closed }, get status() { return status }, busy: false }
}

type Server = ReturnType<typeof startServer>

export class Copilot {
  // The server cancels its previous inline request even for different documents.
  // Keep one warm process and use separate processes for overlapping requests.
  private servers = new Set<Server>()
  private version = 0
  onMessage: (message: string) => void = () => {}
  private readonly launch: () => ChildProcessWithoutNullStreams

  constructor(launch = () => spawn('copilot-language-server', ['--stdio'], { windowsHide: true, shell: process.platform === 'win32' })) {
    this.launch = launch
  }

  private acquire(): Server {
    for (const server of this.servers) {
      if (server.closed) this.servers.delete(server)
      else if (!server.busy) {
        server.busy = true
        return server
      }
    }
    const server = startServer(this.launch(), this.onMessage)
    this.servers.add(server)
    server.busy = true
    return server
  }

  private release(server: Server) {
    if ([...this.servers].some(other => !other.busy && !other.closed)) {
      server.close()
      this.servers.delete(server)
    }
    server.busy = false
  }

  dispose() {
    for (const server of this.servers) server.close()
    this.servers.clear()
  }

  async login(): Promise<string> {
    const server = this.acquire()
    try {
      await server.ready
      const result = await server.rpc.request('signIn', {}, AbortSignal.timeout(15000)) as {
        userCode?: string; command?: { command: string; arguments?: unknown[] }
      }
      if (!result?.userCode && (server.status === 'Normal' || (result && 'user' in result))) return ''
      if (!result?.userCode || result.command?.command !== 'github.copilot.finishDeviceFlow') throw new Error('Copilot login unavailable')
      void server.rpc.request('workspace/executeCommand', result.command, AbortSignal.timeout(900000)).catch(() => server.close())
      return result.userCode
    } finally {
      this.release(server)
    }
  }

  complete(ctx: CompletionContext & { manual?: boolean }, signal: AbortSignal, started?: () => void) {
    return completeFrom(ctx, async () => {
      signal.throwIfAborted()
      started?.()
      const server = this.acquire()
      const { rpc } = server
      const { prefix, suffix } = windowOf(ctx)
      const position = { line: prefix.split('\n').length - 1, character: prefix.length - prefix.lastIndexOf('\n') - 1 }
      const version = ++this.version
      const extension = ctx.path.match(/\.[a-z0-9]+$/i)?.[0] ?? ''
      const uri = `file:///orca-autocomplete/untitled-${version}${extension}`
      try {
        const cancelled = () => server.close()
        signal.addEventListener('abort', cancelled, { once: true })
        try {
          await server.ready
        } finally {
          signal.removeEventListener('abort', cancelled)
          signal.throwIfAborted()
        }
        rpc.notify('textDocument/didOpen', { textDocument: { uri, version, languageId: ctx.languageId || 'plaintext', text: prefix + suffix } })
        rpc.notify('textDocument/didFocus', { textDocument: { uri } })
        const result = await rpc.request('textDocument/inlineCompletion', {
          textDocument: { uri, version }, position, context: { triggerKind: ctx.manual ? 1 : 2 },
          formattingOptions: { tabSize: 2, insertSpaces: true }
        }, signal) as { items: Item[] } | Item[] | null
        const items = Array.isArray(result) ? result : result?.items ?? []
        if (!items.length && (server.status === 'Error' || server.status === 'Warning')) throw new Error('Copilot unavailable')
        return items.map(item => insertion(item, prefix, suffix, position)).find(Boolean) ?? ''
      } finally {
        rpc.notify('textDocument/didClose', { textDocument: { uri } })
        this.release(server)
      }
    })
  }
}
