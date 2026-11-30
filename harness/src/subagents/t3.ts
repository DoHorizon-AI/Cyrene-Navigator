import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedSubagentStartRequest, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRunId, emitEvent, NativeSubagentFailure, promptText, trackRun } from './common.js'
import { T3Client, T3TransportError, type T3Tool, type T3Version } from './t3-client.js'
import type { SubagentAdapterConfig, T3SubagentDeployment } from './types.js'
import { isJsonObject, MAX_NATIVE_OUTPUT_BYTES } from './wire.js'

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:%-]{0,255}$/u
const TERMINAL = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])
const ACTIVE = new Set(['preparing', 'queued', 'starting', 'running', 'waiting'])
const RPC_TIMEOUT = 8_000
const MAX_PROMPT_LENGTH = 120_000
const MAX_RESULT_PAGES = 20

type ThreadRun = { threadId: string; runId: string }
type T3Route = Readonly<Required<T3SubagentDeployment>>

export function validateT3Deployment(input: T3SubagentDeployment, names: ReadonlySet<string>): T3Route {
  const providerName = input.providerName ?? 't3'
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(providerName) || names.has(providerName)) {
    throw new Error('navigator-subagent-t3: providerName must be a unique registry identifier')
  }
  if (typeof input.endpoint !== 'string'
    || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/mcp$/u.test(input.endpoint)) {
    throw new Error('navigator-subagent-t3: endpoint must be a literal loopback HTTP /mcp URL with a port')
  }
  for (const flag of ['discoveryOnly', 'allowV012Dispatch'] as const) {
    if (input[flag] !== undefined && typeof input[flag] !== 'boolean') {
      throw new Error('navigator-subagent-t3: ' + flag + ' must be a boolean')
    }
  }
  const discoveryOnly = input.discoveryOnly === true
  const allowV012Dispatch = input.allowV012Dispatch === true
  if (discoveryOnly && allowV012Dispatch) {
    throw new Error('navigator-subagent-t3: discoveryOnly and allowV012Dispatch are mutually exclusive')
  }
  const url = new URL(input.endpoint)
  if (url.port === '' || url.port === '0') throw new Error('navigator-subagent-t3: configure a dedicated loopback port')
  const endpoint = url.href
  if (!/^CYRENE_T3_[A-Z0-9_]*TOKEN$/u.test(input.tokenEnv ?? '')) {
    throw new Error('navigator-subagent-t3: tokenEnv must name a CYRENE_T3_*TOKEN environment variable')
  }
  for (const field of ['cwd', 'receiptDir'] as const) {
    const value = input[field]
    if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) {
      throw new Error('navigator-subagent-t3: ' + field + ' must be a fixed absolute path')
    }
  }
  for (const field of ['projectId', 'instanceId', 'model'] as const) {
    if (!identifier(input[field]) && !(field === 'model' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(input[field] ?? ''))) {
      throw new Error('navigator-subagent-t3: invalid fixed ' + field)
    }
  }
  // The DSH tool name has a 64-character maximum and T3 search at most 200 characters.
  if (discoveryOnly && providerName.length > 48) {
    throw new Error('navigator-subagent-t3: discovery providerName is too long')
  }
  if ((discoveryOnly || allowV012Dispatch) && input.model.length > 200) {
    throw new Error('navigator-subagent-t3: model is too long for capability search')
  }
  const cwd = resolve(input.cwd)
  const receiptDir = resolve(input.receiptDir)
  const fromWorkspace = relative(cwd, receiptDir)
  if (fromWorkspace === '' || (!isAbsolute(fromWorkspace) && fromWorkspace !== '..' && !fromWorkspace.startsWith('..' + sep))) {
    throw new Error('navigator-subagent-t3: receiptDir must be outside the approved workspace')
  }
  return { ...input, providerName, endpoint, cwd, receiptDir, discoveryOnly, allowV012Dispatch }
}

/** Verify the host-owned route before exposing any live T3 capabilities. */
export function registerT3DiscoveryTool(ctx: Context, route: T3Route): () => void {
  const name = 't3_capabilities_' + route.providerName.replace(/[^A-Za-z0-9_]/gu, '_')
  if (ctx.tools.get(name) !== undefined) {
    throw new Error('navigator-subagent-t3: discovery tool names collide after normalization')
  }
  return ctx.tools.register(defineTool({
    name,
    description: 'Check the configured T3 provider and model in the live read-only catalog. Does not start a thread or verify dispatch access.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(_args, execution) {
      execution.signal.throwIfAborted()
      await requireWorkspace(route, execution.agent?.session.header.cwd)
      const client = new T3Client(route.endpoint, nativeCredential(route), 'discovery')
      const signal = AbortSignal.any([execution.signal, AbortSignal.timeout(RPC_TIMEOUT)])
      try {
        const serverVersion = await client.connect(signal)
        if (!await hasApprovedProject(route, (tool, args) => client.call(tool, args, signal))) {
          throw failure('The configured T3 project does not match the approved workspace.')
        }
        await requireWorkspace(route, execution.agent?.session.header.cwd)
        const result = await client.call('orchestrator_capabilities', { search: route.model }, signal)
        const model = configuredCapability(result, route)
        return { serverVersion, providers: model === undefined ? [] : [{
          providerInstanceId: route.instanceId, models: model.found ? [route.model] : [],
        }] }
      } catch (error) {
        if (!(error instanceof T3TransportError)) throw error
        throw failure(error.kind === 'auth' ? 'T3 refused the native MCP credential.'
          : 'T3 could not verify the live provider and model capabilities.')
      } finally {
        await client.close()
      }
    },
  }))
}

function configuredCapability(result: Record<string, unknown>, route: T3Route) {
  if (!Array.isArray(result.providers)) throw new T3TransportError('protocol')
  const provider: unknown = result.providers.find(item =>
    isJsonObject(item) && item.providerInstanceId === route.instanceId)
  if (!isJsonObject(provider)) return undefined
  if (!Array.isArray(provider.models)) throw new T3TransportError('protocol')
  return {
    found: provider.models.some(model => isJsonObject(model) && model.id === route.model),
    runtimeModes: provider.runtimeModes,
  }
}

async function requireWorkspace(route: T3Route, parentCwd: string | undefined): Promise<void> {
  const cwd = parentCwd === undefined ? undefined : await realpath(parentCwd).catch(() => undefined)
  if (cwd !== route.cwd || await realpath(route.cwd).catch(() => undefined) !== route.cwd) {
    throw failure('T3 is available only from its configured project root.')
  }
}

function nativeCredential(route: T3Route): string {
  const token = process.env[route.tokenEnv]
  if (token === undefined || !/^[A-Za-z0-9._~+/=-]{1,8192}$/u.test(token)) {
    throw failure('T3 requires a native MCP credential in its configured environment variable.')
  }
  return token
}

/** One Navigator route maps to one existing T3 project root and one explicit T3 model. */
export class T3SubagentProvider {
  readonly capabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false
  readonly name: string

  constructor(
    private readonly route: T3Route,
    private readonly config: SubagentAdapterConfig,
    private readonly timeoutMs: number,
    private readonly activeRuns: Set<SubagentRun>,
  ) {
    this.name = route.providerName
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    request.signal.throwIfAborted()
    const prompt = promptText(request)
    if (!prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
      throw failure('T3 requires a non-empty text prompt of at most 120000 characters.')
    }
    const route = this.route
    if (route.discoveryOnly) throw failure('A T3 discovery-only route cannot dispatch.')
    await requireWorkspace(route, request.parent.session.header.cwd)
    const token = nativeCredential(route)

    const parentSessionId = request.parent.session.id
    const runId = createRunId()
    // The pinned DSH one-shot provider contract exposes no tool-call ID.
    // An exact same-parent, same-route prompt observes the original dispatch.
    const key = createHash('sha256').update(JSON.stringify([
      route.endpoint, route.projectId, route.cwd, route.instanceId, route.model,
      this.name, parentSessionId, prompt,
    ])).digest('hex')
    const title = 'Navigator ' + key.slice(0, 24)
    const receipt = join(route.receiptDir, key + '.json')
    const stopped = new AbortController()
    const timedOut = AbortSignal.timeout(this.timeoutMs)
    const signal = AbortSignal.any([request.signal, stopped.signal, timedOut])
    const newClient = () => new T3Client(route.endpoint, token, route.allowV012Dispatch ? 'v012-dispatch' : 'dispatch')
    let client = newClient()
    let serverVersion: T3Version | undefined
    const connect = async (peer: T3Client, deadline: AbortSignal): Promise<void> => {
      const version = await peer.connect(deadline)
      if (serverVersion !== undefined && version !== serverVersion) throw new T3TransportError('protocol')
      serverVersion = version
    }
    let remote: ThreadRun | undefined
    let submitted = false
    let reserved = false
    let settled = false

    const event = (phase: string, status?: string): void => {
      emitEvent(this.config, {
        type: 'progress', backend: 't3', providerName: this.name, parentSessionId, runId, phase,
        ...(remote === undefined ? {} : { conversationId: remote.threadId }),
        ...(status === undefined ? {} : { status }),
      })
    }
    const read = async (tool: T3Tool, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      for (let attempt = 0; ; attempt += 1) {
        const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT)])
        try {
          if (attempt > 0) {
            await client.close()
            client = newClient()
            await delay(250 * attempt, undefined, { signal })
            await connect(client, deadline())
          }
          return await client.call(tool, args, deadline())
        } catch (error) {
          if (signal.aborted || attempt >= 2
            || !(error instanceof T3TransportError) || error.kind !== 'transport') throw error
        }
      }
    }

    const interrupt = async (): Promise<string> => {
      if (remote === undefined) return 'T3 launch outcome is uncertain. Find the thread titled "' + title + '" in T3.'
      if (!reserved) return 'The existing T3 run can be stopped in T3 (' + remote.threadId + ').'
      const cleanup = newClient()
      const deadline = AbortSignal.timeout(5_000)
      try {
        await connect(cleanup, deadline)
        const result = await cleanup.call('t3_thread_interrupt', {
          ...remote, clientRequestId: 'navigator-stop-' + key,
        }, deadline)
        if (result.threadId !== remote.threadId
          || !['interrupt_requested', 'no_active_run', ...TERMINAL].includes(String(result.status))) {
          throw new T3TransportError('protocol')
        }
        if (!TERMINAL.has(String(result.status)) || result.runId !== remote.runId) {
          const waited = await cleanup.call('t3_thread_wait', { ...remote, timeoutMs: 1_000 }, deadline)
          if (waited.threadId !== remote.threadId || waited.runId !== remote.runId) {
            throw new T3TransportError('protocol')
          }
          if (!TERMINAL.has(String(waited.status))) {
            return result.status === 'interrupt_requested' && result.runId === remote.runId
              ? 'T3 accepted the interrupt; stop is pending (' + remote.threadId + ').'
              : 'T3 could not confirm the interrupt. Check thread ' + remote.threadId + ' in T3.'
          }
        }
        return 'T3 reports the original run is no longer active (' + remote.threadId + ').'
      } catch {
        return 'T3 could not confirm the interrupt. Check thread ' + remote.threadId + ' in T3.'
      } finally {
        await cleanup.close()
      }
    }

    const result = (async (): Promise<SubagentResult> => {
      try {
        await connect(client, AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT)]))
        if (!await hasApprovedProject(route, read) || await realpath(route.cwd).catch(() => undefined) !== route.cwd) {
          throw failure('The configured T3 project does not match the approved workspace.')
        }
        await prepareReceiptDirectory(route.receiptDir)
        signal.throwIfAborted()
        reserved = await reserve(receipt)
        if (reserved) {
          if (serverVersion === '0.1.12') {
            const result = await client.call('orchestrator_capabilities', { search: route.model },
              AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT)]))
            const model = configuredCapability(result, route)
            if (model?.found !== true) throw failure('T3 does not advertise the configured provider and model.')
            if (model.runtimeModes !== undefined
              && (!Array.isArray(model.runtimeModes) || !model.runtimeModes.includes('approval-required'))) {
              throw failure('The configured T3 provider does not advertise Supervised mode.')
            }
            await requireWorkspace(route, request.parent.session.header.cwd)
          }
          signal.throwIfAborted()
          submitted = true
          // Let a launch already on the wire finish under its own deadline. A returned
          // run ID lets cancellation target the original run even if the parent aborted.
          const launch = await client.call('t3_thread_launch', {
            projectId: route.projectId, title, message: prompt, clientRequestId: 'navigator-' + key,
            workspaceStrategy: { type: 'root' }, runtimeMode: 'approval-required', interactionMode: 'default',
            modelSelection: { instanceId: route.instanceId, model: route.model },
          }, AbortSignal.timeout(RPC_TIMEOUT))
          const launched = threadRun(launch)
          if (launch.projectId !== route.projectId || !isJsonObject(launch.modelSelection)
            || launch.modelSelection.instanceId !== route.instanceId || launch.modelSelection.model !== route.model) {
            throw failure('T3 returned a different project or model for the dispatched run.')
          }
          remote = launched
          const pending = receipt + '.' + runId
          await writeFile(pending, JSON.stringify(remote), { flag: 'wx', mode: 0o600, flush: true })
          await rename(pending, receipt)
        } else {
          remote = await readReceipt(receipt)
          if (remote === undefined) {
            throw failure('T3 dispatch already reserved. Find the thread titled "' + title + '" in T3; retry is held.')
          }
        }
        event('connected', remote.threadId)
        let wasWaiting = false
        for (;;) {
          signal.throwIfAborted()
          const status = await read('t3_thread_wait', { ...remote, timeoutMs: 1_200 })
          const phase = String(status.status)
          if (status.threadId !== remote.threadId || status.runId !== remote.runId
            || (!ACTIVE.has(phase) && !TERMINAL.has(phase))) throw new T3TransportError('protocol')
          const v012 = serverVersion === '0.1.12'
          const failureActivity = v012 && phase === 'failed'
          const terminal = TERMINAL.has(phase)
          if (v012 && terminal && status.timedOut !== false) throw new T3TransportError('protocol')
          const resultText = phase === 'completed' || failureActivity
          const detail = await read('t3_thread_read', {
            threadId: remote.threadId, view: failureActivity ? 'activity' : 'messages',
            limit: resultText ? 25 : 1, maxCharsPerItem: resultText ? 2_000 : 1,
            ...(v012 && terminal ? { runLimit: 50 } : {}),
          })
          validateThread(detail, remote, route)
          const state = detail.thread as Record<string, unknown>
          if (terminal) {
            if (v012) validateV012TerminalRun(detail, remote, route, phase)
            if (phase === 'completed') {
              const answer = await readRunText(detail, remote, route, read, 'assistant_message')
              return { output: answer === '' ? [] : [{ type: 'text', text: answer }], stopReason: 'completed' }
            }
            const failureText = failureActivity ? await readRunText(detail, remote, route, read, 'error') : ''
            const quota = /\b(?:third-party quota reached|insufficient_quota|(?:provider )?quota (?:exhausted|exceeded))\b/iu.test(failureText)
            return { output: [], stopReason: ['cancelled', 'interrupted'].includes(phase) ? 'aborted' : 'error',
              diagnostic: (quota ? 'T3 reports provider quota exhausted' : 'T3 run ' + phase) + ' (' + remote.threadId + ').' }
          }
          const waiting = phase === 'waiting' || ((!v012 || state.activeRunId === remote.runId)
            && typeof state.pendingRequestCount === 'number' && state.pendingRequestCount > 0)
          if (waiting !== wasWaiting) event(waiting ? 'awaiting-t3-input' : 'running', remote.threadId)
          wasWaiting = waiting
          await delay(250, undefined, { signal })
        }
      } catch (error) {
        if (reserved && !submitted) await unlink(receipt).catch(() => {})
        if (signal.aborted) {
          const stopReason = request.signal.aborted || stopped.signal.aborted ? 'aborted' : 'error'
          const diagnostic = submitted || remote !== undefined ? await interrupt()
            : 'T3 dispatch stopped before submission.'
          event(timedOut.aborted && stopReason === 'error' ? 'timeout' : 'cancelled', diagnostic)
          return { output: [], stopReason, diagnostic }
        }
        const diagnostic = error instanceof NativeSubagentFailure ? error.diagnostic
          : error instanceof T3TransportError && error.kind === 'auth' ? 'T3 refused the native MCP credential (expired or invalid).'
          : error instanceof T3TransportError && error.kind === 'permission' ? 'T3 refused this operation. Dispatch requires an approved Supervised MCP connection.'
          : error instanceof T3TransportError && error.kind === 'rate-limit' ? 'The T3 MCP endpoint rate-limited the request (HTTP 429).'
          : error instanceof T3TransportError && error.kind === 'protocol' ? (route.allowV012Dispatch
            ? 'T3 did not return the expected v0.1.12 or v0.1.13 MCP response.'
            : 'T3 did not return the expected v0.1.13 MCP response.')
          : 'T3 could not complete the MCP operation.'
        const recovery = remote !== undefined ? ' Check T3 thread ' + remote.threadId + '.'
          : submitted ? ' Dispatch is held. Find the thread titled "' + title + '" in T3.' : ''
        event('error', diagnostic + recovery)
        return { output: [], stopReason: 'error', diagnostic: diagnostic + recovery }
      } finally {
        settled = true
        await client.close()
      }
    })()

    return trackRun({
      id: runId, localAgent: undefined, result,
      async dispose() {
        if (!settled) stopped.abort()
        await result
      },
    }, this.activeRuns)
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

function threadRun(row: Record<string, unknown>): ThreadRun {
  if (!identifier(row.threadId) || !identifier(row.runId)) throw new T3TransportError('protocol')
  return { threadId: row.threadId, runId: row.runId }
}

function failure(diagnostic: string): NativeSubagentFailure {
  return new NativeSubagentFailure(diagnostic, diagnostic)
}

function validateThread(detail: Record<string, unknown>, remote: ThreadRun, route: T3Route): void {
  const thread = detail.thread
  if (!isJsonObject(thread) || thread.threadId !== remote.threadId || thread.projectId !== route.projectId
    || thread.providerInstanceId !== route.instanceId || thread.model !== route.model
    || thread.runtimeMode !== 'approval-required' || thread.interactionMode !== 'default'
    || thread.worktreePath !== null) {
    throw failure('T3 thread no longer matches the configured Supervised route.')
  }
}

async function hasApprovedProject(
  route: T3Route,
  read: (tool: 't3_project_list', args: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<boolean> {
  let cursor = 0
  for (let page = 0; page < 20; page += 1) {
    const result = await read('t3_project_list', { cursor, limit: 100 })
    if (!Array.isArray(result.projects)) throw new T3TransportError('protocol')
    const project: unknown = result.projects.find(candidate => isJsonObject(candidate) && candidate.id === route.projectId)
    if (isJsonObject(project)) return project.workspaceRoot === route.cwd
    if (typeof result.nextCursor !== 'number' || !Number.isSafeInteger(result.nextCursor) || result.nextCursor <= cursor) return false
    cursor = result.nextCursor
  }
  return false
}

function validateV012TerminalRun(
  detail: Record<string, unknown>, remote: ThreadRun, route: T3Route, phase: string,
): void {
  if (!Array.isArray(detail.recentRuns)) throw new T3TransportError('protocol')
  const run: unknown = detail.recentRuns.find(item => isJsonObject(item) && item.runId === remote.runId)
  if (!isJsonObject(run) || run.status !== phase) throw new T3TransportError('protocol')
  if (run.providerInstanceId !== route.instanceId || run.model !== route.model
    || (run.executedModel != null && run.executedModel !== route.model)) {
    throw failure('T3 terminal run does not match the configured provider and model.')
  }
}

async function readRunText(
  first: Record<string, unknown>,
  remote: ThreadRun,
  route: T3Route,
  read: (tool: T3Tool, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
  itemType: 'assistant_message' | 'error',
): Promise<string> {
  const view = itemType === 'error' ? 'activity' : 'messages'
  let page = first
  for (let index = 0; index < MAX_RESULT_PAGES; index += 1) {
    if (!Array.isArray(page.items)) throw new T3TransportError('protocol')
    const matching = page.items.filter(item => isJsonObject(item) && item.sourceThreadId === remote.threadId
      && item.runId === remote.runId && item.type === itemType
      && typeof item.text === 'string' && item.text.length > 0 && Number.isSafeInteger(item.position))
    const found: unknown = matching.sort((a, b) => Number(b.position) - Number(a.position))[0]
    if (isJsonObject(found)) {
      if (found.textTruncated !== true) return found.text as string
      if (!identifier(found.itemId)) throw new T3TransportError('protocol')
      let answer = found.text as string
      let offset = found.nextTextOffset
      for (let part = 0; part < MAX_RESULT_PAGES; part += 1) {
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1) break
        const chunk = await read('t3_thread_read', {
          threadId: remote.threadId, itemId: found.itemId, textOffset: offset, maxCharsPerItem: 20_000,
          ...(itemType === 'error' ? { view } : {}),
        })
        validateThread(chunk, remote, route)
        const item: unknown = Array.isArray(chunk.items) ? chunk.items[0] : undefined
        if (!isJsonObject(item) || item.itemId !== found.itemId || item.runId !== remote.runId
          || item.sourceThreadId !== remote.threadId || typeof item.text !== 'string') throw new T3TransportError('protocol')
        answer += item.text
        if (Buffer.byteLength(answer) > MAX_NATIVE_OUTPUT_BYTES) break
        if (item.textTruncated !== true) return answer
        if (typeof item.nextTextOffset !== 'number' || item.nextTextOffset <= offset) break
        offset = item.nextTextOffset
      }
      throw failure('T3 assistant output exceeded the bounded read or was incomplete.')
    }
    if (page.earlierPosition === null) return ''
    if (typeof page.earlierPosition !== 'number' || !Number.isSafeInteger(page.earlierPosition)) break
    page = await read('t3_thread_read', {
      threadId: remote.threadId, view, limit: 25, maxCharsPerItem: 2_000, beforePosition: page.earlierPosition,
    })
    validateThread(page, remote, route)
  }
  throw failure('T3 assistant output could not be recovered within the bounded history read.')
}

async function prepareReceiptDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || await realpath(path) !== path
    || (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw failure('The T3 receipt directory must be private and owned by the Navigator host user.')
  }
}

async function reserve(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

async function readReceipt(path: string): Promise<ThreadRun | undefined> {
  const info = await lstat(path)
  if (!info.isFile() || info.size === 0 || info.size > 1024) return undefined
  const stored: unknown = JSON.parse(await readFile(path, 'utf8'))
  return isJsonObject(stored) ? threadRun(stored) : undefined
}
