// ┌─────────────────────────────────────────────────────────────────────┐
// │ Module: Navigator native subagent registry                          │
// │ Role: Register native CLI launch profiles on the DSH subagent seam.  │
// │ 模块职责：在 DSH 子 Agent seam 注册原生 CLI 启动配置。          │
// └─────────────────────────────────────────────────────────────────────┘

import type { Context } from '@deepseek-ai/cordis'
import type { SubagentRun } from '@deepseek-ai/dsh-subagent'
// The pinned package root declaration omits this module's projection-state
// augmentation even though SubagentRuntime registers those projections.
import type {} from '@deepseek-ai/dsh-subagent/src/projection.ts'
import { AntigravitySubagentProvider } from './antigravity.js'
import { CodeBuddySubagentProvider } from './codebuddy.js'
import { AcpSubagentProvider } from './acp.js'
import { registerT3DiscoveryTool, T3SubagentProvider, validateT3Deployment } from './t3.js'
import {
  resolveTiming,
  validateDeployment,
  type ValidatedDeployment,
} from './common.js'
import type { SubagentAdapterConfig } from './types.js'

export type {
  NativeSubagentBackend,
  SubagentAdapterConfig,
  SubagentAdapterEvent,
  SubagentDeployment,
  SubagentPermissionDecision,
  SubagentPermissionRequest,
  T3SubagentDeployment,
} from './types.js'

/**
 * Register native CLI providers on the pinned `ctx.subagents` service.
 *
 * Each deployment is explicit configuration owned by the Navigator host:
 * CLI command and argv remain separate, with explicit environment references.
 * T3 uses a fixed project and model on its local MCP listener. The returned
 * async disposer unregisters providers and waits for active run disposal.
 *
 * @param ctx - DSH context carrying the existing subagent and subprocess services.
 * @param config - approved deployments and optional event/permission bridges.
 * @returns disposer for provider registrations and active process ranges.
 */
export function registerSubagents(ctx: Context, config: SubagentAdapterConfig): () => Promise<void> {
  if (!Array.isArray(config.deployments)) {
    throw new Error('navigator-subagents: deployments must be an array')
  }
  const timing = resolveTiming(config)
  const activeRuns = new Set<SubagentRun>()
  const unregister: Array<() => void> = []
  const names = new Set<string>()
  const deployments: (ValidatedDeployment | ReturnType<typeof validateT3Deployment>)[] = []

  for (const deployment of config.deployments) {
    if (deployment.backend !== 'antigravity' && deployment.backend !== 'codebuddy'
      && deployment.backend !== 'acp' && deployment.backend !== 't3') {
      throw new Error('navigator-subagents: deployment backend must be antigravity, codebuddy, acp or t3')
    }
    const validated = deployment.backend === 't3' ? validateT3Deployment(deployment, names)
      : validateDeployment(deployment, names)
    deployments.push(validated)
    names.add(validated.providerName)
  }

  try {
    for (const deployment of deployments) {
      if (deployment.backend === 't3') {
        if (deployment.discoveryOnly) {
          unregister.push(registerT3DiscoveryTool(ctx, deployment))
        } else {
          const provider = new T3SubagentProvider(deployment, config, timing.timeoutMs, activeRuns)
          unregister.push(ctx.subagents.registerProvider(provider))
        }
        continue
      }
      const Provider = {
        antigravity: AntigravitySubagentProvider,
        acp: AcpSubagentProvider,
        codebuddy: CodeBuddySubagentProvider,
      }[deployment.backend]
      const provider = new Provider(ctx, deployment, config, timing.timeoutMs, timing.disposeGraceMs, activeRuns)
      unregister.push(ctx.subagents.registerProvider(provider))
    }
  } catch (error: unknown) {
    for (const dispose of [...unregister].reverse()) dispose()
    throw error
  }

  let disposal: Promise<void> | undefined
  return (): Promise<void> => (disposal ??= (async () => {
    for (const dispose of [...unregister].reverse()) dispose()
    const runs = [...activeRuns]
    const settled = await Promise.allSettled(runs.map(run => run.dispose()))
    const failures = settled.flatMap(item => item.status === 'rejected' ? [item.reason] : [])
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'navigator-subagents child cleanup failed')
  })())
}
