import { request as httpRequest, type IncomingMessage } from 'node:http'
import { isJsonObject } from './wire.js'

const MAX_RESPONSE_BYTES = 1024 * 1024
const PROTOCOL_VERSION = '2025-06-18'

export class T3TransportError extends Error {
  constructor(readonly kind: 'auth' | 'protocol' | 'transport' | 'tool') {
    super('T3 MCP ' + kind)
  }
}

/** Private T3 tool allowlist. Never register the rest of T3's MCP tools on the parent agent. */
export type T3Tool = 't3_project_list' | 't3_thread_launch' | 't3_thread_wait'
  | 't3_thread_read' | 't3_thread_interrupt'

/** T3's loopback Streamable HTTP transport, pinned to the versioned tool contract. */
export class T3Client {
  private id = 0
  private session: string | null = null

  constructor(private readonly endpoint: string, private readonly token: string) {}

  async connect(signal: AbortSignal): Promise<void> {
    const response = await this.send('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'cyrene-navigator-t3', version: '1' },
    }, signal)
    const result = response.result
    if (!isJsonObject(result) || !isJsonObject(result.serverInfo)
      || result.protocolVersion !== PROTOCOL_VERSION
      || !['0.1.13', 'v0.1.13'].includes(String(result.serverInfo.version))) {
      throw new T3TransportError('protocol')
    }
    await this.send('notifications/initialized', undefined, signal)
  }

  async call(tool: T3Tool, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const envelope = await this.send('tools/call', { name: tool, arguments: args }, signal)
    if (!isJsonObject(envelope.result)) throw new T3TransportError('protocol')
    if (envelope.result.isError === true) throw new T3TransportError('tool')
    if (!isJsonObject(envelope.result.structuredContent)) throw new T3TransportError('protocol')
    return envelope.result.structuredContent
  }

  async close(): Promise<void> {
    if (this.session === null) return
    const response = await this.request('DELETE', AbortSignal.timeout(1_000)).catch(() => undefined)
    response?.destroy()
    this.session = null
  }

  private headers(): Record<string, string> {
    return {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + this.token,
      'MCP-Protocol-Version': PROTOCOL_VERSION,
      'T3-Mode-Limit': 'approval-required/default',
      ...(this.session === null ? {} : { 'Mcp-Session-Id': this.session }),
    }
  }

  private request(method: string, signal: AbortSignal, body?: string): Promise<IncomingMessage> {
    // A fresh direct HTTP connection never follows redirects or uses the global
    // proxy dispatcher. The credential is sent only to the fixed loopback endpoint.
    return new Promise((resolve, reject) => {
      const request = httpRequest(this.endpoint, {
        method, headers: this.headers(), signal, agent: false,
      }, resolve)
      request.once('error', () => reject(new T3TransportError('transport')))
      request.end(body)
    })
  }

  private async send(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const id = method === 'notifications/initialized' ? undefined : ++this.id
    const response = await this.request('POST', signal, JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    const status = response.statusCode ?? 0
    const ok = status >= 200 && status < 300
    if (!ok || id === undefined) {
      response.destroy()
      if (ok) return {}
      throw new T3TransportError(status === 401 || status === 403 ? 'auth' : 'transport')
    }
    if (method === 'initialize') {
      const session = response.headers['mcp-session-id']
      this.session = typeof session === 'string' ? session : null
    }
    const result = await readReply(response, id)
    if (result.error !== undefined) throw new T3TransportError('tool')
    return result
  }
}

/** Bound reads and discard any unsolicited SSE frames. Only the matching JSON-RPC response escapes. */
async function readReply(response: IncomingMessage, id: number): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const contentType = response.headers['content-type'] ?? ''
  const sse = contentType.startsWith('text/event-stream')
  let bytes = 0
  let pending = ''
  try {
    if (!sse && !contentType.startsWith('application/json')) throw new T3TransportError('protocol')
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new T3TransportError('protocol')
      pending += decoder.decode(chunk, { stream: true })
      if (!sse) continue
      for (let boundary = /\r?\n\r?\n/u.exec(pending); boundary !== null; boundary = /\r?\n\r?\n/u.exec(pending)) {
        const data = pending.slice(0, boundary.index).split(/\r?\n/u)
          .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        pending = pending.slice(boundary.index + boundary[0].length)
        if (data.length === 0) continue
        const value: unknown = JSON.parse(data)
        if (isReply(value, id)) return value
      }
    }
    if (!sse) {
      const value: unknown = JSON.parse(pending + decoder.decode())
      if (isReply(value, id)) return value
    }
    throw new T3TransportError('protocol')
  } catch (error) {
    if (error instanceof T3TransportError) throw error
    if (error instanceof SyntaxError || error instanceof TypeError) throw new T3TransportError('protocol')
    throw new T3TransportError('transport')
  } finally {
    response.destroy()
  }
}

function isReply(value: unknown, id: number): value is Record<string, unknown> {
  return isJsonObject(value) && value.jsonrpc === '2.0' && value.id === id
}
