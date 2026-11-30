// ┌─────────────────────────────────────────────────────────────────────┐
// │ Module: Navigator bounded operator workflow trust                  │
// │ Role: Load pinned private plans and seal server-derived task origin.│
// │ 模块职责：加载固定私有计划，并签名服务端派生的任务来源。                 │
// └─────────────────────────────────────────────────────────────────────┘

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { canonicalJson } from './connector-authorization.ts';

const MAX_CONFIG_BYTES = 64_000;
const MAX_PLAN_BYTES = 2_000_000;
const MAX_PLAN_STEPS = 512;
const HEX_SHA256 = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SECRET_FIELD = /(?:secret|token|password|credential|authorization|api[_-]?key)/iu;

/** Fixed, server-owned identity and execution limits for one pinned acceptance plan. */
export interface OperatorWorkflowRuntimeConfig {
  readonly logicalTaskId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly owner: OperatorWorkflowActor;
  readonly actorProjectionFile: string;
  readonly approvedPlanFile: string;
  /** Owner-approved canonical JSON digest (contentSha256), not a transport/file-byte hash. */
  readonly approvedPlanSha256: string;
  /** Independent pin of the exact mounted source-plan bytes. */
  readonly approvedPlanFileSha256: string;
  readonly stage: string;
  readonly runExpiresAt: number;
  readonly cleanupExpiresAt: number;
  readonly authTokenEnv: string;
  readonly hmacKeyEnv: string;
  readonly hmacKey: Buffer;
  readonly steps: ReadonlyMap<string, OperatorWorkflowPlanStep>;
  readonly connectorBindings: ReadonlyMap<string, OperatorWorkflowConnectorBinding>;
}

/** Launcher-owned connector operation metadata used to validate private plan entries. */
export interface OperatorWorkflowConnectorBinding {
  readonly bindingId: string;
  readonly connectionRef: string;
  readonly providerId: string;
  readonly profileRef: string;
  readonly tools: readonly {
    readonly toolId: string;
    readonly operationId: string;
    readonly mutating: boolean;
  }[];
}

/** Configured AAD identity used only after the private Directory projection matches. */
export interface OperatorWorkflowActor {
  readonly issuer: string;
  readonly subject: string;
  readonly tenantId: string;
}

/** One exact tool invocation from the SHA-pinned plan; arguments never come from HTTP. */
export interface OperatorWorkflowPlanStep {
  readonly stage: string;
  readonly stepId: string;
  readonly bindingId: string;
  readonly toolId: string;
  readonly operationId: string;
  readonly arguments: Record<string, JsonValue>;
  readonly kind: 'read' | 'write' | 'readonly_cli';
  readonly timeoutSeconds: number;
  readonly sequence: number;
  readonly resourceId: string;
  readonly cleanupOnly: boolean;
  readonly cleanupEffect?: 'read' | 'status' | 'delete' | 'cancel';
  readonly resultPaths: readonly string[];
}

/** Signed metadata persisted with a Work task and revalidated before every tool call. */
export interface OperatorWorkflowClaims {
  readonly schemaVersion: 1;
  readonly origin: 'operator';
  readonly workflowId: string;
  readonly planTaskId: string;
  readonly planSha256: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly actor: OperatorWorkflowActor;
  readonly purpose: 'run' | 'cleanup';
  readonly parentWorkflowId?: string;
  readonly idempotencyDigest: string;
  readonly admittedAt: number;
  readonly deadlineAt: number;
}

/** Signed task metadata envelope. */
export interface OperatorWorkflowSeal {
  readonly claims: OperatorWorkflowClaims;
  readonly signature: string;
}

/** Signed durable operator event, used for replay-safe status and grant receipts. */
export interface OperatorWorkflowEventSeal {
  readonly claims: Readonly<Record<string, JsonValue>>;
  readonly signature: string;
}

/** Read the private config and exact plan bytes; incomplete or public files fail closed. */
export async function loadOperatorWorkflowConfig(
  configFile: string,
  expectedWorkspaceId: string,
  connectorBindings: ReadonlyMap<string, OperatorWorkflowConnectorBinding>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OperatorWorkflowRuntimeConfig> {
  const configPath = resolve(configFile);
  const configBytes = await readPrivateFile(configPath, MAX_CONFIG_BYTES, 'operator workflow config');
  const raw = object(JSON.parse(configBytes.toString('utf8')), 'operator workflow config');
  exactKeys(raw, [
    'schemaVersion', 'logicalTaskId', 'workspaceId', 'organizationId', 'owner',
    'actorProjectionFile', 'approvedPlanFile', 'approvedPlanSha256', 'approvedPlanFileSha256',
    'authTokenEnv', 'hmacKeyEnv',
  ], 'operator workflow config');
  if (raw.schemaVersion !== 1) throw new TypeError('Unsupported operator workflow config schema');
  const workspaceId = safeText(raw.workspaceId, 'workspaceId', 200);
  if (workspaceId !== expectedWorkspaceId) throw new TypeError('Operator workflow Workspace does not match the executor');
  const logicalTaskId = safeText(raw.logicalTaskId, 'logicalTaskId', 200);
  const organizationId = safeText(raw.organizationId, 'organizationId', 200);
  const owner = parseActor(raw.owner);
  const actorProjectionFile = resolve(configPath, '..', safePath(raw.actorProjectionFile, 'actorProjectionFile'));
  const approvedPlanFile = resolve(configPath, '..', safePath(raw.approvedPlanFile, 'approvedPlanFile'));
  const approvedPlanSha256 = lowerHash(raw.approvedPlanSha256, 'approvedPlanSha256');
  const approvedPlanFileSha256 = lowerHash(raw.approvedPlanFileSha256, 'approvedPlanFileSha256');
  const authTokenEnv = safeText(raw.authTokenEnv, 'authTokenEnv', 128);
  const hmacKeyEnv = safeText(raw.hmacKeyEnv, 'hmacKeyEnv', 128);
  if (authTokenEnv !== 'CYRENE_OPERATOR_WORKFLOW_TOKEN'
    || hmacKeyEnv !== 'CYRENE_OPERATOR_WORKFLOW_HMAC_KEY') {
    throw new TypeError('Operator workflow secret references are not the approved server environment names');
  }
  const token = env[authTokenEnv];
  if (!token || !/^(?:[0-9A-Fa-f]{64}|[A-Za-z0-9_-]{43,128})$/u.test(token)) {
    throw new TypeError('Operator workflow endpoint credential is unavailable or malformed');
  }
  const hmacHex = env[hmacKeyEnv];
  if (!hmacHex || !/^[0-9a-f]{64}$/u.test(hmacHex)) {
    throw new TypeError('Operator workflow HMAC key must be 64 lowercase hexadecimal characters');
  }

  const planBytes = await readPrivateFile(approvedPlanFile, MAX_PLAN_BYTES, 'operator workflow plan');
  const rawPlanDigest = createHash('sha256').update(planBytes).digest('hex');
  if (!sameDigest(rawPlanDigest, approvedPlanFileSha256)) {
    throw new TypeError('Operator workflow plan file bytes do not match their pinned configuration');
  }
  const plan = parseAuthorizedCloudPlan(planBytes, {
    logicalTaskId, workspaceId, owner, approvedPlanSha256, connectorBindings,
  });
  const config: OperatorWorkflowRuntimeConfig = {
    logicalTaskId, workspaceId, organizationId, owner, actorProjectionFile,
    approvedPlanFile, approvedPlanSha256, approvedPlanFileSha256, stage: plan.stage,
    runExpiresAt: plan.runExpiresAt, cleanupExpiresAt: plan.cleanupExpiresAt,
    authTokenEnv, hmacKeyEnv, hmacKey: Buffer.from(hmacHex, 'hex'),
    steps: plan.steps, connectorBindings,
  };
  await assertConfiguredOwnerProjection(config);
  return config;
}

/** Recheck the canonical owner approval and stage expiry before admission and dispatch. */
export async function assertOperatorWorkflowPlanCurrent(
  config: OperatorWorkflowRuntimeConfig,
  purpose: 'run' | 'cleanup',
  now = Date.now(),
): Promise<void> {
  const bytes = await readPrivateFile(config.approvedPlanFile, MAX_PLAN_BYTES, 'operator workflow plan');
  const rawDigest = createHash('sha256').update(bytes).digest('hex');
  if (!sameDigest(rawDigest, config.approvedPlanFileSha256)) {
    throw new TypeError('Operator plan source file bytes no longer match their configured pin');
  }
  const plan = object(JSON.parse(bytes.toString('utf8')), 'operator workflow plan');
  const authorization = object(plan.stageAuthorization, 'operator plan stage authorization');
  const digest = lowerHash(authorization.contentSha256, 'operator plan contentSha256');
  const canonical = structuredClone(plan) as Record<string, unknown>;
  const canonicalAuthorization = object(canonical.stageAuthorization, 'operator plan stage authorization');
  canonicalAuthorization.contentSha256 = '';
  const calculated = createHash('sha256').update(canonicalJson(canonical as never), 'utf8').digest('hex');
  if (!sameDigest(digest, calculated) || !sameDigest(digest, config.approvedPlanSha256)
    || plan.stage !== config.stage || plan.taskId !== config.logicalTaskId
    || plan.owner !== config.owner.subject || plan.planState !== 'AUTHORIZED') {
    throw new TypeError('Operator plan approval no longer matches the configured owner digest');
  }
  const expiration = purpose === 'cleanup' ? config.cleanupExpiresAt : config.runExpiresAt;
  if (now >= expiration) throw new TypeError('Operator plan stage authorization has expired');
}

/** Re-read the private Directory-derived projection at admission and tool dispatch. */
export async function assertConfiguredOwnerProjection(
  config: OperatorWorkflowRuntimeConfig,
): Promise<void> {
  const bytes = await readPrivateFile(config.actorProjectionFile, MAX_CONFIG_BYTES, 'operator actor projection');
  const row = object(JSON.parse(bytes.toString('utf8')), 'operator actor projection');
  exactKeys(row, ['schemaVersion', 'workspaceId', 'issuer', 'subjects'], 'operator actor projection');
  if (row.schemaVersion !== 1 || row.workspaceId !== config.workspaceId
    || row.issuer !== config.owner.issuer || !Array.isArray(row.subjects) || row.subjects.length > 256) {
    throw new TypeError('Operator owner is not present in the current Directory projection');
  }
  const subjects = row.subjects.map((value, index) => uuid(value, `projection subject ${index}`));
  if (new Set(subjects).size !== subjects.length || !subjects.includes(config.owner.subject)) {
    throw new TypeError('Operator owner is not present in the current Directory projection');
  }
}

/** Create a tamper-evident operator claim for the durable Work Task metadata. */
export function sealOperatorWorkflowClaims(
  config: OperatorWorkflowRuntimeConfig,
  claims: OperatorWorkflowClaims,
): OperatorWorkflowSeal {
  return { claims, signature: signOperatorWorkflowValue(config.hmacKey, claims) };
}

/** Reject a caller-written or stale operator identity, task scope, plan, or deadline. */
export function verifyOperatorWorkflowSeal(
  config: OperatorWorkflowRuntimeConfig,
  value: unknown,
  expectedTaskId: string,
  now = Date.now(),
  requireUnexpired = true,
): OperatorWorkflowClaims {
  const envelope = object(value, 'operator workflow seal');
  exactKeys(envelope, ['claims', 'signature'], 'operator workflow seal');
  const claims = object(envelope.claims, 'operator workflow claims') as unknown as OperatorWorkflowClaims;
  const signature = safeText(envelope.signature, 'operator workflow signature', 64);
  const expected = Buffer.from(signOperatorWorkflowValue(config.hmacKey, claims), 'hex');
  const presented = Buffer.from(signature, 'hex');
  if (!HEX_SHA256.test(signature) || presented.length !== expected.length || !timingSafeEqual(expected, presented)) {
    throw new TypeError('Operator workflow task metadata signature is invalid');
  }
  const actor = parseActor(claims.actor);
  if (claims.schemaVersion !== 1 || claims.origin !== 'operator'
    || claims.workflowId !== safeUuid(claims.workflowId, 'workflowId')
    || claims.planTaskId !== config.logicalTaskId || claims.planSha256 !== config.approvedPlanSha256
    || claims.workspaceId !== config.workspaceId || claims.organizationId !== config.organizationId
    || claims.taskId !== expectedTaskId || claims.sessionId.length < 1
    || actor.issuer !== config.owner.issuer || actor.subject !== config.owner.subject
    || actor.tenantId !== config.owner.tenantId
    || (claims.purpose !== 'run' && claims.purpose !== 'cleanup')
    || !HEX_SHA256.test(claims.idempotencyDigest)
    || !Number.isSafeInteger(claims.admittedAt) || !Number.isSafeInteger(claims.deadlineAt)
    || claims.deadlineAt <= claims.admittedAt || claims.deadlineAt - claims.admittedAt > 900_000
    || (requireUnexpired && now >= claims.deadlineAt)) {
    throw new TypeError('Operator workflow task metadata is stale or outside its configured scope');
  }
  if (claims.purpose === 'cleanup' && claims.parentWorkflowId !== safeUuid(claims.parentWorkflowId, 'parentWorkflowId')) {
    throw new TypeError('Operator cleanup workflow parent reference is invalid');
  }
  return claims;
}

/** HMAC-sign one small durable event so generic Work writers cannot forge dispatch receipts. */
export function sealOperatorWorkflowEvent(
  key: Buffer,
  claims: Readonly<Record<string, JsonValue>>,
): OperatorWorkflowEventSeal {
  return { claims, signature: signOperatorWorkflowValue(key, claims) };
}

/** Verify an operator event envelope before projecting it into API receipts. */
export function verifyOperatorWorkflowEvent(
  key: Buffer,
  value: unknown,
): Readonly<Record<string, JsonValue>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const event = value as Record<string, unknown>;
  if (event.type !== 'operator.workflow.event' || event.operatorEvent === null
    || typeof event.operatorEvent !== 'object' || Array.isArray(event.operatorEvent)) return undefined;
  const envelope = event.operatorEvent as Record<string, unknown>;
  if (envelope.claims === null || typeof envelope.claims !== 'object' || Array.isArray(envelope.claims)
    || typeof envelope.signature !== 'string' || !HEX_SHA256.test(envelope.signature)) return undefined;
  const claims = envelope.claims as Record<string, JsonValue>;
  const expected = Buffer.from(signOperatorWorkflowValue(key, claims), 'hex');
  const presented = Buffer.from(envelope.signature, 'hex');
  return expected.length === presented.length && timingSafeEqual(expected, presented) ? claims : undefined;
}

/** Build the unique plan lookup key shared by API routing and private plan data. */
export function stepKey(stage: string, stepId: string): string {
  return `${stage}\0${stepId}`;
}

/** Hash an idempotency key without retaining or returning the original value. */
export function operatorIdempotencyDigest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseAuthorizedCloudPlan(
  bytes: Buffer,
  expected: {
    logicalTaskId: string;
    workspaceId: string;
    owner: OperatorWorkflowActor;
    approvedPlanSha256: string;
    connectorBindings: ReadonlyMap<string, OperatorWorkflowConnectorBinding>;
  },
): { stage: string; runExpiresAt: number; cleanupExpiresAt: number; steps: ReadonlyMap<string, OperatorWorkflowPlanStep> } {
  const plan = object(JSON.parse(bytes.toString('utf8')), 'operator workflow plan');
  const allowedTopLevel = [
    '$schema', 'schemaVersion', 'planState', 'taskId', 'owner', 'stage', 'workspace',
    'stageAuthorization', 'runtimeIdentity', 'resources',
  ];
  if (Object.keys(plan).some(key => !allowedTopLevel.includes(key))
    || plan.schemaVersion !== 'cyrene-cloud-api-execution-plan-v1'
    || plan.planState !== 'AUTHORIZED' || plan.taskId !== expected.logicalTaskId
    || plan.owner !== expected.owner.subject || !Array.isArray(plan.resources)
    || plan.resources.length < 1 || plan.resources.length > 128) {
    throw new TypeError('Operator workflow plan is not an authorized cloud execution plan');
  }
  const stage = safePlanIdentifier(plan.stage, 'operator plan stage', 64);
  const workspace = object(plan.workspace, 'operator plan workspace');
  if (workspace.workspaceId !== expected.workspaceId || workspace.issuer !== expected.owner.issuer
    || workspace.ownerSubject !== expected.owner.subject) {
    throw new TypeError('Operator plan Workspace or owner does not match the configured Directory identity');
  }
  const authorization = object(plan.stageAuthorization, 'operator plan stage authorization');
  if (authorization.authorizedBy !== expected.owner.subject || authorization.writeEnabled !== true
    || authorization.cleanupOnlyEnabled !== true) {
    throw new TypeError('Operator plan does not authorize the configured owner and cleanup lifecycle');
  }
  const authorizedAt = safeTime(authorization.authorizedAt, 'operator plan authorizedAt');
  const runExpiresAt = safeTime(authorization.expiresAt, 'operator plan expiresAt');
  const cleanupExpiresAt = safeTime(authorization.cleanupExpiresAt, 'operator plan cleanupExpiresAt');
  if (authorizedAt > Date.now() + 60_000 || runExpiresAt <= authorizedAt || cleanupExpiresAt <= authorizedAt) {
    throw new TypeError('Operator plan authorization interval is invalid');
  }
  const approvedDigest = lowerHash(authorization.contentSha256, 'operator plan contentSha256');
  const digestPlan = structuredClone(plan) as Record<string, unknown>;
  const digestAuthorization = object(digestPlan.stageAuthorization, 'operator plan stage authorization');
  digestAuthorization.contentSha256 = '';
  const calculatedDigest = createHash('sha256').update(canonicalJson(digestPlan as never), 'utf8').digest('hex');
  if (!sameDigest(approvedDigest, calculatedDigest) || !sameDigest(approvedDigest, expected.approvedPlanSha256)) {
    throw new TypeError('Operator plan content digest does not match the owner-approved configuration');
  }

  const steps = new Map<string, OperatorWorkflowPlanStep>();
  const resourceIds = new Set<string>();
  let sequence = 0;
  for (const [resourceIndex, resourceValue] of plan.resources.entries()) {
    const resource = object(resourceValue, `operator plan resource ${resourceIndex}`);
    const resourceId = safePlanIdentifier(resource.resourceId, `resource ${resourceIndex} resourceId`, 128);
    if (resourceIds.has(resourceId)) throw new TypeError('Operator plan contains duplicate resource IDs');
    resourceIds.add(resourceId);
    const bindingId = safeText(resource.bindingId, `resource ${resourceIndex} bindingId`, 200);
    const binding = expected.connectorBindings.get(bindingId);
    if (!binding || resource.provider !== binding.providerId || resource.connectionRef !== binding.connectionRef
      || resource.profileRef !== binding.profileRef || !Array.isArray(resource.steps)) {
      throw new TypeError(`Operator plan resource ${resourceId} does not match a launcher-owned connector binding`);
    }
    for (const [stepIndex, stepValue] of resource.steps.entries()) {
      sequence += 1;
      if (sequence > MAX_PLAN_STEPS) throw new TypeError('Operator workflow plan exceeds its step limit');
      const step = parsePlanStep(stepValue, stage, bindingId, sequence, resourceId, stepIndex);
      const key = stepKey(stage, step.stepId);
      if (steps.has(key)) throw new TypeError('Operator workflow plan contains duplicate step IDs');
      const tool = binding.tools.find(candidate => candidate.toolId === step.toolId);
      const mutabilityMatches = step.kind === 'write' ? tool?.mutating === true
        : step.kind === 'readonly_cli' ? tool?.mutating === true : tool?.mutating === false;
      if (!tool || tool.operationId !== step.operationId || !mutabilityMatches) {
        throw new TypeError(`Operator workflow plan step ${step.stage}/${step.stepId} is not launcher-authorized`);
      }
      if (step.kind === 'readonly_cli') {
        if (step.cleanupOnly || step.toolId !== 'cloud_vendor_cli'
          || step.operationId !== 'cloud.vendor.cli.execute') {
          throw new TypeError('Read-only CLI plans require the canonical acceptance-only cloud CLI operation');
        }
        assertReadOnlyCloudCliArguments(String(resource.provider), step.arguments.argv);
      }
      assertCleanupPlanEffect(step, tool.mutating);
      steps.set(key, step);
    }
  }
  if (steps.size < 1) throw new TypeError('Operator workflow plan has no executable steps');
  return { stage, runExpiresAt, cleanupExpiresAt, steps };
}

function parsePlanStep(
  value: unknown,
  stage: string,
  bindingId: string,
  sequence: number,
  resourceId: string,
  index: number,
): OperatorWorkflowPlanStep & { readonly kind: 'read' | 'write' | 'readonly_cli' } {
  const row = object(value, `plan step ${index}`);
  const allowed = [
    'stepId', 'toolId', 'operationId', 'kind', 'arguments', 'timeoutSeconds', 'cleanupOnly',
    'watchdogRole', 'resourceRefFromStep', 'operationRefFromStep', 'reconcilesWriteStepId',
    'absenceCheck', 'expectedState', 'expectedActualState', 'expectedReadiness',
    'expectedResourceRef', 'expectedFields',
  ];
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new TypeError(`Plan step ${index} has unknown fields`);
  for (const required of ['stepId', 'toolId', 'operationId', 'kind', 'arguments', 'timeoutSeconds']) {
    if (!Object.hasOwn(row, required)) throw new TypeError(`Plan step ${index} is missing ${required}`);
  }
  const argumentsValue = object(row.arguments, `plan step ${index} arguments`);
  rejectCredentialFields(argumentsValue, `plan step ${index} arguments`);
  if (Object.hasOwn(argumentsValue, 'profile_ref') || Object.hasOwn(argumentsValue, 'profileRef')) {
    throw new TypeError(`Plan step ${index} cannot select a connector profile`);
  }
  if (Buffer.byteLength(JSON.stringify(argumentsValue), 'utf8') > 1_500_000) {
    throw new TypeError(`Plan step ${index} arguments exceed their size limit`);
  }
  const kind = oneOf(row.kind, ['read', 'write', 'readonly_cli'] as const, `plan step ${index} kind`);
  if (!Number.isSafeInteger(row.timeoutSeconds) || Number(row.timeoutSeconds) < 1 || Number(row.timeoutSeconds) > 900) {
    throw new TypeError(`Plan step ${index} timeoutSeconds is invalid`);
  }
  const cleanupOnly = row.cleanupOnly === undefined ? false : boolean(row.cleanupOnly, `plan step ${index} cleanupOnly`);
  const cleanupEffect = cleanupOnly ? cleanupPlanEffect(row) : undefined;
  if (cleanupOnly !== (cleanupEffect !== undefined)) {
    throw new TypeError(`Plan step ${index} cleanupOnly must match cleanupEffect`);
  }
  if (cleanupOnly && Number(row.timeoutSeconds) > 120) throw new TypeError(`Plan step ${index} cleanup timeout exceeds 120 seconds`);
  return {
    stage,
    stepId: safePlanIdentifier(row.stepId, `plan step ${index} stepId`, 128),
    bindingId,
    toolId: safeText(row.toolId, `plan step ${index} toolId`, 128),
    operationId: safeText(row.operationId, `plan step ${index} operationId`, 128),
    arguments: argumentsValue as Record<string, JsonValue>,
    kind,
    timeoutSeconds: Number(row.timeoutSeconds),
    sequence,
    cleanupOnly,
    ...(cleanupEffect === undefined ? {} : { cleanupEffect }),
    resultPaths: [],
    resourceId,
  };
}

function cleanupPlanEffect(row: Record<string, unknown>): 'read' | 'status' | 'delete' | 'cancel' | undefined {
  const operationId = typeof row.operationId === 'string' ? row.operationId : '';
  const role = typeof row.watchdogRole === 'string' ? row.watchdogRole : '';
  if ((role === 'inspect' || role === 'probe' || role === 'reconcile' || role === 'absence') && row.kind === 'read') {
    return /(?:status|logs?)(?:\.|$)/iu.test(operationId) ? 'status' : 'read';
  }
  if (role === 'delete' && row.kind === 'write') return 'delete';
  if (role === 'cancel' && row.kind === 'write') return 'cancel';
  return undefined;
}

function parseActor(value: unknown): OperatorWorkflowActor {
  const row = object(value, 'operator workflow owner');
  exactKeys(row, ['issuer', 'subject', 'tenantId'], 'operator workflow owner');
  const tenantId = uuid(row.tenantId, 'owner tenantId');
  const subject = uuid(row.subject, 'owner subject');
  const issuer = safeText(row.issuer, 'owner issuer', 512);
  if (issuer !== `https://login.microsoftonline.com/${tenantId}/v2.0`) {
    throw new TypeError('Operator owner issuer does not match its tenant');
  }
  return { issuer, subject, tenantId };
}

function assertCleanupPlanEffect(step: OperatorWorkflowPlanStep, mutating: boolean): void {
  if (!step.cleanupOnly) return;
  const operationId = step.operationId.toLowerCase();
  const forbiddenCleanupAction = /(?:create|deploy|update|start|stop|restart|delete|cancel)/u.test(operationId);
  if (step.cleanupEffect === 'read' && !mutating && !forbiddenCleanupAction) return;
  if (step.cleanupEffect === 'status' && !mutating && !forbiddenCleanupAction
    && /(?:status|logs?)(?:\.|$)/u.test(operationId)) return;
  if (step.cleanupEffect === 'delete' && mutating && /(?:delete|remove|terminate)/u.test(operationId)) return;
  if (step.cleanupEffect === 'cancel' && mutating && /cancel/u.test(operationId)) return;
  throw new TypeError(`Operator cleanup step ${step.stage}/${step.stepId} has an incompatible effect`);
}

function safeTime(value: unknown, label: string): number {
  const text = safeText(value, label, 128);
  const timestamp = Date.parse(text);
  if (!Number.isSafeInteger(timestamp)) throw new TypeError(`${label} is invalid`);
  return timestamp;
}

function assertReadOnlyCloudCliArguments(providerId: string, value: JsonValue | undefined): void {
  if (!Array.isArray(value) || value.length < 3 || value.length > 16
    || value.some(item => typeof item !== 'string' || item.length < 1 || item.length > 1_024)) {
    throw new TypeError('Read-only cloud CLI argv is invalid');
  }
  const argv = value as string[];
  if (argv.some(item => /(?:password|passwd|token|secret|private.?key|client.?secret|api.?key|credential|authorization)/iu.test(item))) {
    throw new TypeError('Read-only cloud CLI argv contains a credential-shaped value');
  }
  const root = argv[0]!.toLowerCase();
  const command = argv[1]!.toLowerCase();
  let allowed = false;
  if (providerId === 'azure') {
    allowed = ['vm', 'resource'].includes(root) && command === 'show'
      && argv.length >= 4 && argv[2] === '--ids' && argv[3]!.startsWith('/subscriptions/')
      && (argv.length === 4 || (argv.length === 6 && argv[4] === '--output' && argv[5] === 'json'));
  } else if (providerId === 'gcp') {
    allowed = root === 'compute' && command === 'instances' && argv[2]?.toLowerCase() === 'describe'
      && argv.length >= 8 && argv[4] === '--project' && argv[6] === '--zone'
      && (argv.length === 8 || (argv.length === 9 && argv[8] === '--format=json'));
  } else if (providerId === 'runpod') {
    allowed = root === 'pod' && command === 'get' && argv.length === 3;
  }
  if (!allowed) throw new TypeError('Cloud CLI plan is not an approved read-only command');
}

function sameDigest(left: string, right: string): boolean {
  if (!HEX_SHA256.test(left) || !HEX_SHA256.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

async function readPrivateFile(path: string, maximum: number, label: string): Promise<Buffer> {
  const metadata = await lstat(path);
  const runtimeUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0
    || runtimeUid !== undefined && metadata.uid !== runtimeUid
    || metadata.size < 1 || metadata.size > maximum) {
    throw new TypeError(`${label} must be a private bounded regular file`);
  }
  return readFile(path);
}

function signOperatorWorkflowValue(key: Buffer, value: unknown): string {
  return createHmac('sha256', key).update(canonicalJson(value as JsonValue), 'utf8').digest('hex');
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new TypeError(`${label} has an invalid shape`);
  }
}

function safeText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum
    || /[\u0000-\u001f\u007f]/u.test(value)) throw new TypeError(`${label} is invalid`);
  return value;
}

function safePath(value: unknown, label: string): string {
  const path = safeText(value, label, 2_000);
  if (path.split(/[\\/]/u).includes('..')) throw new TypeError(`${label} must not traverse a parent directory`);
  return path;
}

function safePlanIdentifier(value: unknown, label: string, maximum: number): string {
  const text = safeText(value, label, maximum);
  if (!/^[\x21-\x7e]+$/u.test(text)) throw new TypeError(`${label} must be visible ASCII without spaces`);
  return text;
}

function lowerHash(value: unknown, label: string): string {
  const result = safeText(value, label, 64);
  if (!HEX_SHA256.test(result)) throw new TypeError(`${label} must be a lowercase SHA-256 digest`);
  return result;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value.toLowerCase())) throw new TypeError(`${label} must be a UUID`);
  return value.toLowerCase();
}

function safeUuid(value: unknown, label: string): string {
  return uuid(value, label);
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${label} must be a boolean`);
  return value;
}

function oneOf<const T extends readonly string[]>(value: unknown, values: T, label: string): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) throw new TypeError(`${label} is invalid`);
  return value as T[number];
}

function stringArray(value: unknown, label: string, maximum: number): string[] {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError(`${label} is invalid`);
  return value.map((item, index) => safeText(item, `${label}[${index}]`, 256));
}

function rejectCredentialFields(value: unknown, label: string): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) rejectCredentialFields(item, `${label}[${index}]`);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new TypeError(`${label} contains a credential-shaped field`);
    rejectCredentialFields(item, `${label}.${key}`);
  }
}
