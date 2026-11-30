// ┌─────────────────────────────────────────────────────────────────────┐
// │ Module: Navigator owner operator workflow integration tests         │
// │ Role: Verify authenticated, plan-bound ToolRuntime dispatch.        │
// │ 模块职责：验证认证、固定计划与现有 ToolRuntime 的执行边界。             │
// └─────────────────────────────────────────────────────────────────────┘

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createExecutorApp } from '../dist/serve.js';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { providerToolRuntimeName, registerToolProviders } from '../dist/tool-providers.js';
import {
  loadOperatorWorkflowConfig,
  sealOperatorWorkflowClaims,
  sealOperatorWorkflowEvent,
  verifyOperatorWorkflowEvent,
} from '../dist/operator-workflows.js';
import { InMemoryWorkStateStore } from '../dist/work-state-client.js';
import { validateConnectorBindingMap } from '../dist/serve.js';
import { canonicalJson, ExchangeConnectorAuthorizationClient } from '../dist/connector-authorization.js';

const WORKSPACE = 'operator-integration-test';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
const BINDING = 'github-test';
const TOOL_ID = 'github.repository.list';
const OPERATION = 'github.repository.list';
const ENDPOINT_TOKEN = 'A'.repeat(64);
const HMAC_KEY = 'b'.repeat(64);
const AUTH_ENV = 'CYRENE_OPERATOR_WORKFLOW_TOKEN';
const HMAC_ENV = 'CYRENE_OPERATOR_WORKFLOW_HMAC_KEY';

const bindingDocument = {
  schemaVersion: 1,
  bindings: [{
    bindingId: BINDING,
    connectionRef: CONNECTION,
    providerId: 'github',
    profileRef: 'github-profile-test',
    tools: [{
      toolId: TOOL_ID,
      operationId: OPERATION,
      resourceProjection: 'profile',
      mutating: false,
    }],
  }],
};

async function createPrivateFiles(directory, steps, selectedBindings = bindingDocument) {
  const issuer = `https://login.microsoftonline.com/${TENANT}/v2.0`;
  const projectionPath = join(directory, 'actor-projection.json');
  const planPath = join(directory, 'approved-plan.json');
  const configPath = join(directory, 'operator-config.json');
  const bindingPath = join(directory, 'connector-bindings.json');
  const grouped = new Map();
  for (const step of steps) {
    const binding = selectedBindings.bindings.find(item => item.bindingId === step.bindingId);
    assert.ok(binding, `test plan binding ${step.bindingId} exists`);
    const rows = grouped.get(binding.bindingId) ?? { binding, steps: [] };
    rows.steps.push({
      stepId: step.stepId,
      toolId: step.toolId,
      operationId: step.operationId,
      kind: step.kind ?? (binding.tools.find(item => item.toolId === step.toolId)?.mutating ? 'write' : 'read'),
      arguments: step.arguments,
      timeoutSeconds: step.timeoutSeconds ?? 60,
      ...(step.cleanupOnly === undefined ? {} : { cleanupOnly: step.cleanupOnly }),
      ...(step.cleanupOnly ? {
        watchdogRole: step.cleanupEffect === 'delete' ? 'delete'
          : step.cleanupEffect === 'cancel' ? 'cancel'
            : step.cleanupEffect === 'status' ? 'reconcile' : 'inspect',
      } : {}),
    });
    grouped.set(binding.bindingId, rows);
  }
  const authorizedAt = '2020-01-01T00:00:00.000Z';
  const plan = {
    schemaVersion: 'cyrene-cloud-api-execution-plan-v1',
    planState: 'AUTHORIZED',
    taskId: 'acceptance-plan-test',
    owner: OWNER,
    stage: steps[0]?.stage ?? 'github',
    workspace: {
      workspaceId: WORKSPACE, workTaskId: 'teams-operator-test', issuer, ownerSubject: OWNER,
    },
    stageAuthorization: {
      approvalRef: 'test-approval', authorizedBy: OWNER, authorizedAt,
      expiresAt: '2099-01-01T00:00:00.000Z',
      cleanupExpiresAt: '2099-01-02T00:00:00.000Z',
      contentSha256: '', writeEnabled: true, cleanupOnlyEnabled: true, cleanupFallbackEnabled: false,
    },
    runtimeIdentity: {},
    resources: [...grouped.values()].map(({ binding, steps: resourceSteps }, index) => ({
      resourceId: `operator-resource-${index + 1}`,
      provider: binding.providerId,
      bindingId: binding.bindingId,
      connectionRef: binding.connectionRef,
      profileRef: binding.profileRef,
      steps: resourceSteps,
    })),
  };
  const approvalContent = structuredClone(plan);
  const planSha256 = createHash('sha256').update(canonicalJson(approvalContent)).digest('hex');
  plan.stageAuthorization.contentSha256 = planSha256;
  const planBytes = Buffer.from(JSON.stringify(plan));
  const planFileSha256 = createHash('sha256').update(planBytes).digest('hex');
  await writePrivate(projectionPath, JSON.stringify({
    schemaVersion: 1, workspaceId: WORKSPACE, issuer, subjects: [OWNER],
  }));
  await writePrivate(planPath, planBytes);
  await writePrivate(bindingPath, JSON.stringify(selectedBindings));
  await writePrivate(configPath, JSON.stringify({
    schemaVersion: 1,
    logicalTaskId: 'acceptance-plan-test',
    workspaceId: WORKSPACE,
    organizationId: 'organization-test',
    owner: { issuer, subject: OWNER, tenantId: TENANT },
    actorProjectionFile: projectionPath,
    approvedPlanFile: planPath,
    approvedPlanSha256: planSha256,
    approvedPlanFileSha256: planFileSha256,
    authTokenEnv: AUTH_ENV,
    hmacKeyEnv: HMAC_ENV,
  }));
  return { configPath, bindingPath, planPath, projectionPath, planSha256, planFileSha256, issuer };
}

async function writePrivate(path, value) {
  await writeFile(path, value, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function withExecutor(
  steps,
  executeTool,
  workStateStore = new InMemoryWorkStateStore(),
  selectedBindings = bindingDocument,
) {
  const directory = await mkdtemp(join(tmpdir(), 'navigator-operator-workflow-'));
  const previousEnv = new Map([
    [AUTH_ENV, process.env[AUTH_ENV]],
    [HMAC_ENV, process.env[HMAC_ENV]],
    ['CYRENE_EXECUTOR_TOKEN', process.env.CYRENE_EXECUTOR_TOKEN],
    ['CYRENE_EXECUTOR_MAX_CONCURRENT_TASKS', process.env.CYRENE_EXECUTOR_MAX_CONCURRENT_TASKS],
  ]);
  process.env[AUTH_ENV] = ENDPOINT_TOKEN;
  process.env[HMAC_ENV] = HMAC_KEY;
  process.env.CYRENE_EXECUTOR_TOKEN = 'operator-test-executor-token';
  process.env.CYRENE_EXECUTOR_MAX_CONCURRENT_TASKS = '2';
  let app;
  let disposeTool;
  try {
    const files = await createPrivateFiles(directory, steps, selectedBindings);
    app = await createExecutorApp({
      testMode: true,
      enableTestEchoAdapter: true,
      modelSource: 'exchange',
      workspaceId: WORKSPACE,
      workStateStore,
      connectorBindingsPath: files.bindingPath,
      operatorWorkflowConfigPath: files.configPath,
      watchPlugins: false,
      pluginsDir: join(directory, 'plugins'),
      teams: {
        connectorId: 'teams-test', tenantId: TENANT, allowedTeamIds: [],
        botAppId: '33333333-3333-4333-8333-333333333333', taskActorSubjects: [OWNER],
        taskActorSubjectsFile: files.projectionPath,
        ingressSecretEnv: 'TEAMS_OPERATOR_TEST_SECRET',
        exchangeConnectionRef: CONNECTION, exchangeProfileRef: 'teams-profile-test',
        exchangeAuthorization: {},
      },
    });
    const parametersByName = new Map();
    for (const step of steps) {
      const name = providerToolRuntimeName(step.bindingId, step.toolId);
      const parameters = parametersByName.get(name) ?? {};
      for (const [key, value] of Object.entries(step.arguments ?? {})) {
        const reference = value && typeof value === 'object' && !Array.isArray(value)
          && Object.keys(value).length === 2 && typeof value.$fromStep === 'string' && typeof value.field === 'string';
        parameters[key] = { type: reference ? 'string' : Array.isArray(value) ? 'array' : value === null ? 'object' : typeof value, required: true };
      }
      parametersByName.set(name, parameters);
    }
    const disposers = [...parametersByName.entries()].map(([name, parameters]) => app.ctx.tools.register(defineTool({
      name,
      description: 'test-only pinned provider tool',
      parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: executeTool,
    })));
    disposeTool = () => { for (const dispose of disposers) dispose(); };
    const server = await app.executor.startServer(0, '127.0.0.1');
    return {
      ...files,
      app,
      url: server.url,
      async close() {
        disposeTool?.();
        await app.executor.dispose();
        await app.pluginManager?.dispose();
        await app.ctx.fiber.dispose();
        await rm(directory, { recursive: true, force: true });
        for (const [name, value] of previousEnv) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      },
    };
  } catch (error) {
    if (app) {
      await app.executor.dispose().catch(() => undefined);
      await app.pluginManager?.dispose().catch(() => undefined);
      await app.ctx.fiber.dispose().catch(() => undefined);
    }
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    throw error;
  }
}

async function request(url, method, token, body, extraHeaders = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

async function waitForStep(base, workflowId, planSha256, stepId, stage = 'github') {
  const query = new URLSearchParams({ planSha256, stage, stepId });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await request(`${base}/${workflowId}?${query}`, 'GET', ENDPOINT_TOKEN);
    assert.equal(result.status, 200);
    const step = result.body.steps[0];
    if (step && step.status !== 'in_progress') return { workflow: result.body, step };
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('operator workflow step did not settle');
}

test('owner workflow binds identity and plan, dispatches one existing ToolRuntime call, and replays its receipt', { timeout: 30_000 }, async () => {
  let calls = 0;
  const stepArgs = { repository: 'DoHorizon-AI/Cyrene' };
  const harness = await withExecutor([{
    stage: 'github', stepId: 'repository-list', bindingId: BINDING,
    toolId: TOOL_ID, operationId: OPERATION, arguments: stepArgs,
    cleanupOnly: false, resultPaths: ['repository'],
  }], async args => {
    calls += 1;
    return {
      content: [{ type: 'text', text: 'repository-read' }],
      structuredContent: {
        providerOutcome: 'verified', workOperationId: 'work-op-1',
        grantRef: 'grant-ref-1', operationRef: 'operation-ref-1', repository: args.repository,
      },
    };
  });
  try {
    const server = `${harness.url}/internal/v1/operator/workflows`;
    const unauthorized = await request(server, 'POST', 'wrong-token', {
      planSha256: harness.planSha256, idempotencyKey: 'start-1',
    });
    assert.equal(unauthorized.status, 401);
    const forgedIdentity = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'start-1', actorSubject: OWNER,
    });
    assert.equal(forgedIdentity.status, 400);

    const admitted = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'start-1',
    }, { 'x-forwarded-for': '203.0.113.99' });
    assert.equal(admitted.status, 202);
    assert.equal(admitted.body.origin, 'operator');
    assert.match(admitted.body.workTaskId, /^operator-[0-9a-f-]{36}$/u);
    assert.notEqual(admitted.body.workTaskId, admitted.body.planTaskId);
    assert.equal(admitted.body.status, 'running');
    assert.equal(admitted.body.workTaskStatus, 'running');
    assert.equal(admitted.body.ready, true);
    assert.equal(admitted.body.purpose, 'acceptance');
    assert.equal(calls, 0, 'workflow admission is lazy and makes no provider call');
    const task = await harness.app.executor.getTask(admitted.body.workTaskId);
    assert.equal(task.metadata.operatorWorkflow.claims.origin, 'operator');
    assert.equal(task.metadata.operatorWorkflow.claims.actor.subject, OWNER);
    const directDispatch = await request(
      `${harness.url}/api/v1/tasks/${admitted.body.workTaskId}/dispatch`, 'POST',
      'operator-test-executor-token', {},
    );
    assert.equal(directDispatch.status, 409);
    const sessionCollision = await request(`${harness.url}/api/v1/execute`, 'POST',
      'operator-test-executor-token', {
        prompt: 'Try to share the operator session.', sessionId: admitted.body.sessionId,
      });
    assert.equal(sessionCollision.status, 409);

    const replayAdmission = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'start-1',
    });
    assert.equal(replayAdmission.status, 200);
    assert.equal(replayAdmission.body.workflowId, admitted.body.workflowId);
    assert.equal(replayAdmission.body.duplicate, true);

    const stepPath = `${server}/${admitted.body.workflowId}/steps`;
    const forgedArguments = await request(stepPath, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'github', stepId: 'repository-list',
      idempotencyKey: 'step-1', arguments: { repository: 'attacker/repo' },
    });
    assert.equal(forgedArguments.status, 400);
    assert.equal(calls, 0);

    const started = await request(stepPath, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'github', stepId: 'repository-list', idempotencyKey: 'step-1',
    });
    assert.equal(started.status, 202);
    const { workflow, step } = await waitForStep(server, admitted.body.workflowId,
      harness.planSha256, 'repository-list');
    assert.equal(step.status, 'completed');
    assert.equal(step.workOperationId, 'work-op-1');
    assert.equal(step.grantRef, 'grant-ref-1');
    assert.deepEqual(step.safeResult, {
      operationRef: 'operation-ref-1', repository: 'DoHorizon-AI/Cyrene',
    });
    assert.equal(workflow.origin, 'operator');
    assert.equal(calls, 1);

    const replayStep = await request(stepPath, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'github', stepId: 'repository-list', idempotencyKey: 'step-1',
    });
    assert.equal(replayStep.status, 200);
    assert.equal(replayStep.body.duplicate, true);
    assert.equal(calls, 1, 'a durable step replay never invokes ToolRuntime again');

    const finish = await request(`${server}/${admitted.body.workflowId}/finish`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'finish-1',
    });
    assert.equal(finish.status, 200);
    assert.equal(finish.body.status, 'finished');
    const finishReplay = await request(`${server}/${admitted.body.workflowId}/finish`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'finish-1',
    });
    assert.equal(finishReplay.status, 200);
    assert.equal(finishReplay.body.duplicate, true);
  } finally {
    await harness.close();
  }
});

test('cleanup child resolves approved parent results and distinct cleanup admission keys create fresh tasks', { timeout: 30_000 }, async () => {
  const cleanupBindingDocument = { schemaVersion: 1, bindings: [{
    bindingId: 'azure-test', connectionRef: CONNECTION, providerId: 'azure', profileRef: 'azure-profile-test',
    tools: [{
      toolId: 'cloud_resources_list', operationId: 'cloud.resources.list',
      resourceProjection: 'cloud_target', mutating: false,
    }],
  }] };
  const calls = [];
  const harness = await withExecutor([
    {
      stage: 'azure_gcp', stepId: 'resource-inspect', bindingId: 'azure-test',
      toolId: 'cloud_resources_list', operationId: 'cloud.resources.list',
      arguments: { target: 'approved-target' }, cleanupOnly: false,
    },
    {
      stage: 'azure_gcp', stepId: 'cleanup-inspect', bindingId: 'azure-test',
      toolId: 'cloud_resources_list', operationId: 'cloud.resources.list',
      arguments: { target: { $fromStep: 'resource-inspect', field: 'targetRef' } },
      cleanupOnly: true, cleanupEffect: 'read',
    },
  ], async args => {
    calls.push(args.target);
    return {
      content: [{ type: 'text', text: 'read completed' }],
      structuredContent: { providerOutcome: 'verified', targetRef: args.target === 'approved-target' ? 'resource-ref-42' : args.target },
    };
  }, new InMemoryWorkStateStore(), cleanupBindingDocument);
  try {
    const server = `${harness.url}/internal/v1/operator/workflows`;
    const parent = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'acceptance-parent',
    });
    assert.equal(parent.body.ready, true);
    const parentStep = await request(`${server}/${parent.body.workflowId}/steps`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'azure_gcp', stepId: 'resource-inspect',
      idempotencyKey: 'parent-read',
    });
    assert.equal(parentStep.status, 202);
    await waitForStep(server, parent.body.workflowId, harness.planSha256, 'resource-inspect', 'azure_gcp');
    const finish = await request(`${server}/${parent.body.workflowId}/finish`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'acceptance-finish',
    });
    assert.equal(finish.body.status, 'finished');

    const cleanup = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'cleanup-one',
      purpose: 'cleanup', parentWorkflowId: parent.body.workflowId,
    });
    assert.equal(cleanup.body.purpose, 'cleanup');
    assert.equal(cleanup.body.ready, true);
    const cleanupStep = await request(`${server}/${cleanup.body.workflowId}/steps`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'azure_gcp', stepId: 'cleanup-inspect',
      idempotencyKey: 'cleanup-read',
    });
    assert.equal(cleanupStep.status, 202);
    await waitForStep(server, cleanup.body.workflowId, harness.planSha256, 'cleanup-inspect', 'azure_gcp');
    assert.deepEqual(calls, ['approved-target', 'resource-ref-42'],
      'cleanup arguments resolve from a signed, completed result in the linked parent workflow');
    const cleanupFinish = await request(`${server}/${cleanup.body.workflowId}/finish`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'cleanup-finish-one',
    });
    assert.equal(cleanupFinish.body.status, 'finished');

    const secondCleanup = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'cleanup-two',
      purpose: 'cleanup', parentWorkflowId: parent.body.workflowId,
    });
    assert.notEqual(secondCleanup.body.workflowId, cleanup.body.workflowId);
    assert.notEqual(secondCleanup.body.workTaskId, cleanup.body.workTaskId);
    const secondCleanupFinish = await request(`${server}/${secondCleanup.body.workflowId}/finish`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'cleanup-finish-two',
    });
    assert.equal(secondCleanupFinish.body.status, 'finished');
  } finally {
    await harness.close();
  }
});

test('owner plan approval digest and exact source-file pin are independently enforced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'operator-plan-digests-'));
  try {
    const files = await createPrivateFiles(directory, [{
      stage: 'github', stepId: 'repository-list', bindingId: BINDING,
      toolId: TOOL_ID, operationId: OPERATION, arguments: { repository: 'DoHorizon-AI/Cyrene' },
      cleanupOnly: false,
    }]);
    const bindings = validateConnectorBindingMap(bindingDocument);
    const env = { [AUTH_ENV]: ENDPOINT_TOKEN, [HMAC_ENV]: HMAC_KEY };
    assert.notEqual(files.planSha256, files.planFileSha256,
      'the owner content digest is distinct from the raw file-byte pin');

    const originalPlan = await readFile(files.planPath, 'utf8');
    await writePrivate(files.planPath, `${originalPlan}\n`);
    await assert.rejects(
      loadOperatorWorkflowConfig(files.configPath, WORKSPACE, bindings, env),
      /file bytes do not match/u,
    );

    const changedPlan = JSON.parse(originalPlan);
    changedPlan.resources[0].steps[0].arguments.repository = 'attacker/changed';
    const changedPlanBytes = JSON.stringify(changedPlan);
    await writePrivate(files.planPath, changedPlanBytes);
    const config = JSON.parse(await readFile(files.configPath, 'utf8'));
    config.approvedPlanFileSha256 = createHash('sha256').update(changedPlanBytes).digest('hex');
    await writePrivate(files.configPath, JSON.stringify(config));
    await assert.rejects(
      loadOperatorWorkflowConfig(files.configPath, WORKSPACE, bindings, env),
      /content digest does not match/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('owner plan permits only the fixed provider-specific read-only cloud CLI forms', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'operator-readonly-cli-'));
  const cliBindings = { schemaVersion: 1, bindings: [{
    bindingId: 'azure-cli-test', connectionRef: CONNECTION, providerId: 'azure', profileRef: 'azure-profile-test',
    tools: [{
      toolId: 'cloud_vendor_cli', operationId: 'cloud.vendor.cli.execute',
      resourceProjection: 'profile', mutating: true,
    }],
  }] };
  try {
    const allowed = await createPrivateFiles(directory, [{
      stage: 'azure_gcp', stepId: 'resource-cli-read', bindingId: 'azure-cli-test',
      toolId: 'cloud_vendor_cli', operationId: 'cloud.vendor.cli.execute', kind: 'readonly_cli',
      arguments: { argv: ['vm', 'show', '--ids', '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm'] },
      cleanupOnly: false,
    }], cliBindings);
    const bindings = validateConnectorBindingMap(cliBindings);
    const env = { [AUTH_ENV]: ENDPOINT_TOKEN, [HMAC_ENV]: HMAC_KEY };
    const validConfig = await loadOperatorWorkflowConfig(allowed.configPath, WORKSPACE, bindings, env);
    assert.equal(validConfig.steps.get('azure_gcp\0resource-cli-read').kind, 'readonly_cli');

    const invalidDirectory = await mkdtemp(join(tmpdir(), 'operator-readonly-cli-invalid-'));
    try {
      const invalid = await createPrivateFiles(invalidDirectory, [{
        stage: 'azure_gcp', stepId: 'resource-cli-delete', bindingId: 'azure-cli-test',
        toolId: 'cloud_vendor_cli', operationId: 'cloud.vendor.cli.execute', kind: 'readonly_cli',
        arguments: { argv: ['vm', 'delete', '--ids', '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm'] },
        cleanupOnly: false,
      }], cliBindings);
      await assert.rejects(loadOperatorWorkflowConfig(invalid.configPath, WORKSPACE, bindings, env), /read-only command/u);
    } finally {
      await rm(invalidDirectory, { recursive: true, force: true });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('restarted executor reports an unresolved operator step and refuses to dispatch it again', { timeout: 30_000 }, async () => {
  let calls = 0;
  const directory = await mkdtemp(join(tmpdir(), 'navigator-operator-restart-'));
  const steps = [{
    stage: 'github', stepId: 'repository-list', bindingId: BINDING,
    toolId: TOOL_ID, operationId: OPERATION, arguments: { repository: 'DoHorizon-AI/Cyrene' },
    cleanupOnly: false, resultPaths: [],
  }];
  const files = await createPrivateFiles(directory, steps);
  const bindings = validateConnectorBindingMap(bindingDocument);
  const config = await loadOperatorWorkflowConfig(files.configPath, WORKSPACE, bindings, {
    [AUTH_ENV]: ENDPOINT_TOKEN,
    [HMAC_ENV]: HMAC_KEY,
  });
  const store = new InMemoryWorkStateStore();
  const workflowId = randomUUID();
  const taskId = `operator-${workflowId}`;
  const sessionId = `operator-session-${workflowId}`;
  const admittedAt = Date.now();
  const claims = {
    schemaVersion: 1, origin: 'operator', workflowId,
    planTaskId: config.logicalTaskId, planSha256: config.approvedPlanSha256,
    workspaceId: config.workspaceId, organizationId: config.organizationId,
    taskId, sessionId, actor: config.owner, purpose: 'run',
    idempotencyDigest: 'd'.repeat(64), admittedAt, deadlineAt: admittedAt + 900_000,
  };
  try {
    const created = await store.createTask({
      id: taskId, sessionId, prompt: 'Operator acceptance task',
      metadata: { operatorWorkflow: sealOperatorWorkflowClaims(config, claims) },
    });
    await store.claimTask(created.id);
    const callId = 'operator-restart-call';
    await store.appendEvent(taskId, {
      type: 'operator.workflow.event',
      operatorEvent: sealOperatorWorkflowEvent(config.hmacKey, {
        schemaVersion: 1, kind: 'step_started', workflowId, workTaskId: taskId,
        planSha256: config.approvedPlanSha256, stage: 'github', stepId: 'repository-list',
        idempotencyDigest: 'e'.repeat(64), callId,
      }),
    });
    await store.appendEvent(taskId, {
      type: 'operator.workflow.event',
      operatorEvent: sealOperatorWorkflowEvent(config.hmacKey, {
        schemaVersion: 1, kind: 'connector_grant_issued', workflowId,
        workTaskId: taskId, planSha256: config.approvedPlanSha256, callId,
        workOperationId: 'work-op-unknown', grantRef: 'grant-unknown',
      }),
    });

    const harness = await withExecutor(steps, async () => {
      calls += 1;
      return { content: [{ type: 'text', text: 'must never execute' }], structuredContent: {} };
    }, store);
    try {
      const server = `${harness.url}/internal/v1/operator/workflows`;
      const status = await request(`${server}/${workflowId}?planSha256=${config.approvedPlanSha256}`,
        'GET', ENDPOINT_TOKEN);
      assert.equal(status.body.status, 'failed');
      assert.equal(status.body.steps[0].status, 'unknown');
      assert.equal(status.body.steps[0].workOperationId, 'work-op-unknown');
      assert.equal(status.body.steps[0].grantRef, 'grant-unknown');
      const replay = await request(`${server}/${workflowId}/steps`, 'POST', ENDPOINT_TOKEN, {
        planSha256: config.approvedPlanSha256, stage: 'github',
        stepId: 'repository-list', idempotencyKey: 'retry-after-restart',
      });
      assert.equal(replay.status, 409);
      assert.equal(calls, 0);
    } finally {
      await harness.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('queued operator steps expire against the admission deadline and cleanup plans cannot relabel create operations', { timeout: 30_000 }, async () => {
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const calls = [];
  const steps = [
    {
      stage: 'github', stepId: 'hold', bindingId: BINDING,
      toolId: TOOL_ID, operationId: OPERATION, arguments: { repository: 'hold' },
      cleanupOnly: false, resultPaths: [],
    },
    {
      stage: 'github', stepId: 'queued', bindingId: BINDING,
      toolId: TOOL_ID, operationId: OPERATION, arguments: { repository: 'queued' },
      cleanupOnly: false, resultPaths: [],
    },
  ];
  const harness = await withExecutor(steps, async args => {
    calls.push(args.repository);
    if (args.repository === 'hold') {
      enteredFirst();
      await gate;
    }
    return { content: [{ type: 'text', text: 'done' }], structuredContent: { outcome: 'verified' } };
  });
  const originalNow = Date.now;
  try {
    const server = `${harness.url}/internal/v1/operator/workflows`;
    const first = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'start-hold',
    });
    const firstStep = await request(`${server}/${first.body.workflowId}/steps`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'github', stepId: 'hold', idempotencyKey: 'hold-call',
    });
    assert.equal(firstStep.status, 202);
    await firstEntered;

    const second = await request(server, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, idempotencyKey: 'start-queued',
    });
    const secondStep = await request(`${server}/${second.body.workflowId}/steps`, 'POST', ENDPOINT_TOKEN, {
      planSha256: harness.planSha256, stage: 'github', stepId: 'queued', idempotencyKey: 'queued-call',
    });
    assert.equal(secondStep.status, 202);
    const expiredAt = second.body.deadlineAt + 1;
    Date.now = () => expiredAt;
    const query = new URLSearchParams({ planSha256: harness.planSha256 });
    const expired = await request(`${server}/${second.body.workflowId}?${query}`, 'GET', ENDPOINT_TOKEN);
    assert.equal(expired.body.status, 'expired');
    releaseFirst();
    Date.now = originalNow;
    assert.deepEqual(calls, ['hold'], 'a queued step past its admission deadline never reaches ToolRuntime');

    const cleanupDirectory = await mkdtemp(join(tmpdir(), 'operator-cleanup-'));
    const invalidBindingDocument = { schemaVersion: 1, bindings: [{
      bindingId: 'create-binding', connectionRef: CONNECTION, providerId: 'azure', profileRef: 'azure-test',
      tools: [{ toolId: 'cloud_resource_create', operationId: 'cloud.resource.create', resourceProjection: 'target', mutating: true }],
    }] };
    const badCleanup = await createPrivateFiles(cleanupDirectory, [{
      stage: 'cleanup', stepId: 'mislabel-create', bindingId: 'create-binding',
      toolId: 'cloud_resource_create', operationId: 'cloud.resource.create',
      arguments: { target: { resource_id: 'test' } },
      cleanupOnly: true, cleanupEffect: 'delete', resultPaths: [],
    }], invalidBindingDocument);
    const invalidBinding = new Map([['create-binding', {
      bindingId: 'create-binding', connectionRef: CONNECTION, providerId: 'azure', profileRef: 'azure-test',
      tools: [{ toolId: 'cloud_resource_create', operationId: 'cloud.resource.create', mutating: true }],
    }]]);
    await assert.rejects(
      loadOperatorWorkflowConfig(badCleanup.configPath, WORKSPACE, invalidBinding),
      /incompatible effect/u,
    );
    await rm(cleanupDirectory, { recursive: true, force: true });
  } finally {
    Date.now = originalNow;
    releaseFirst?.();
    await harness.close();
  }
});

test('operator provider calls require a valid signed Work task, current Directory owner, and fresh grant', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'navigator-operator-grant-'));
  const previous = new Map([[AUTH_ENV, process.env[AUTH_ENV]], [HMAC_ENV, process.env[HMAC_ENV]]]);
  process.env[AUTH_ENV] = ENDPOINT_TOKEN;
  process.env[HMAC_ENV] = HMAC_KEY;
  let dispose;
  let authorityServer;
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  try {
    const files = await createPrivateFiles(directory, [{
      stage: 'github', stepId: 'repository-list', bindingId: BINDING,
      toolId: TOOL_ID, operationId: OPERATION, arguments: {},
      cleanupOnly: false, resultPaths: [],
    }]);
    const bindings = validateConnectorBindingMap(bindingDocument);
    const config = await loadOperatorWorkflowConfig(files.configPath, WORKSPACE, bindings);
    const workflowId = randomUUID();
    const taskId = `operator-${randomUUID()}`;
    const sessionId = `operator-session-${workflowId}`;
    const admittedAt = Date.now();
    const claims = {
      schemaVersion: 1,
      origin: 'operator',
      workflowId,
      planTaskId: 'acceptance-plan-test',
      planSha256: files.planSha256,
      workspaceId: WORKSPACE,
      organizationId: 'organization-test',
      taskId,
      sessionId,
      actor: { issuer: files.issuer, subject: OWNER, tenantId: TENANT },
      purpose: 'run',
      idempotencyDigest: 'c'.repeat(64),
      admittedAt,
      deadlineAt: admittedAt + 900_000,
    };
    const task = {
      id: taskId,
      status: 'running',
      metadata: { operatorWorkflow: sealOperatorWorkflowClaims(config, claims) },
    };
    const receipts = new Map();
    const durableEvents = [];
    const providerInputs = [];
    const authorityRequests = [];
    let authorityOrganizationId = 'organization-test';
    const exchangeKeyPath = join(directory, 'exchange-hmac-key');
    await writePrivate(exchangeKeyPath, Buffer.alloc(32, 37));
    authorityServer = createServer((incoming, outgoing) => {
      let raw = '';
      incoming.setEncoding('utf8');
      incoming.on('data', chunk => { raw += chunk; });
      incoming.on('end', () => {
        const body = JSON.parse(raw);
        const path = new URL(incoming.url, 'http://127.0.0.1').pathname;
        const send = value => {
          outgoing.writeHead(200, { 'content-type': 'application/json' });
          outgoing.end(JSON.stringify(value));
        };
        if (path === '/internal/v1/connector-operation-grants') {
          authorityRequests.push({ path, body });
          const now = Math.floor(Date.now() / 1_000);
          send({
            connectorGrantBin: 'AQ==', grantRef: 'authority-grant-1', audience: 'exchange-test',
            issuedAt: now, expiresAt: now + 10,
            claims: {
              requestId: body.requestId, organizationId: authorityOrganizationId,
              workspaceId: body.workspaceId, principalIssuer: body.principalIssuer,
              principalSubject: body.principalSubject, connectionRef: body.connectionRef,
              providerId: body.providerId, profileRef: body.profileRef,
              operationId: body.operationId, resourceRef: body.resourceRef,
              argumentsDigestSha256: body.argumentsDigestSha256,
            },
          });
          return;
        }
        if (path === `/internal/v1/connector-operations/${CONNECTION}`) {
          const dispatchReceipt = durableEvents.find(event => event.type === 'operator.workflow.event'
            && event.operatorEvent?.claims?.kind === 'connector_grant_issued');
          authorityRequests.push({ path, body, grantReceiptPersisted: dispatchReceipt !== undefined });
          providerInputs.push(body);
          send({
            requestId: body.requestId, outcome: 'verified',
            result: { content: [{ type: 'text', text: 'repository read' }], structuredContent: { repository: 'repo-1' } },
          });
          return;
        }
        outgoing.writeHead(404);
        outgoing.end();
      });
    });
    await new Promise(resolve => authorityServer.listen(0, '127.0.0.1', resolve));
    const authorityAddress = authorityServer.address();
    const client = new ExchangeConnectorAuthorizationClient({
      baseUrl: `http://127.0.0.1:${authorityAddress.port}`,
      hmacKeyFile: exchangeKeyPath,
      hmacKeyId: 'operator-local-authority-test',
      audience: 'exchange-test',
      organizationId: 'organization-test',
    });
    const bridge = {
      async request(path, method, body) {
        if (path === '/tool-providers' && method === 'GET') {
          return { items: [{ bindingId: BINDING, capabilityId: 'tool.provider.v1' }] };
        }
        if (path === `/tool-providers/${BINDING}/tools` && method === 'GET') {
          return { tools: [{
            id: TOOL_ID, name: 'List repositories', description: 'List the configured GitHub repositories.',
            readOnly: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }] };
        }
        if (path === `/tasks/${taskId}` && method === 'GET') return task;
        if (path.startsWith('/operations/unresolved') && method === 'GET') return { items: [] };
        const operation = path.match(/^\/operations\/([^/]+)$/u);
        if (operation && method === 'PATCH') {
          const receipt = receipts.get(operation[1]);
          Object.assign(receipt, { status: body.status, evidence: body.evidence });
          return { operation: receipt };
        }
        throw new Error(`Unexpected Work request ${method} ${path}`);
      },
      async requestApproval() { throw new Error('Operator calls do not use a second approval'); },
      async mutate(_execution, path, method, body) {
        if (path === '/operations' && method === 'POST') {
          const id = `work-operation-${receipts.size + 1}`;
          const receipt = { id, status: 'started', target: body.target, evidence: {} };
          receipts.set(id, receipt);
          return { operation: receipt, duplicate: false };
        }
        if (path === `/tasks/${taskId}/events` && method === 'POST') {
          durableEvents.push(body.event);
          return { seq: durableEvents.length };
        }
        throw new Error(`Unexpected Work mutation ${method} ${path}`);
      },
    };
    dispose = await registerToolProviders(ctx, {
      bridge,
      taskIdForSession: value => value === sessionId ? taskId : undefined,
      connectorAuthorization: { client, workspaceId: WORKSPACE, bindings },
      operatorWorkflow: config,
    });
    const toolName = providerToolRuntimeName(BINDING, TOOL_ID);
    const invoke = callId => ctx.tools.execute({
      name: toolName,
      callId: ToolCallId(callId),
      arguments: {},
      signal: new AbortController().signal,
      agent: { id: 'operator-test-agent', session: { id: sessionId } },
    });

    const accepted = await invoke('operator-call-1');
    assert.equal(accepted.isError, false, accepted.error?.message);
    assert.equal(authorityRequests.length, 2);
    assert.equal(providerInputs.length, 1);
    assert.equal(authorityRequests[0].path, '/internal/v1/connector-operation-grants');
    assert.equal(authorityRequests[0].body.principalIssuer, files.issuer);
    assert.equal(authorityRequests[0].body.principalSubject, OWNER);
    assert.equal(authorityRequests[1].grantReceiptPersisted, true,
      'the signed Directory grant reference and Work operation ID are durable before the provider operation request');
    assert.equal(accepted.value.structuredContent.grantRef, 'authority-grant-1');
    assert.equal(accepted.value.structuredContent.workOperationId, 'work-operation-1');
    const dispatchEvent = durableEvents.find(event => event.type === 'operator.workflow.event');
    const dispatchClaims = verifyOperatorWorkflowEvent(config.hmacKey, dispatchEvent);
    assert.equal(dispatchClaims.kind, 'connector_grant_issued');
    assert.equal(dispatchClaims.workOperationId, 'work-operation-1');
    assert.equal(dispatchClaims.grantRef, 'authority-grant-1');

    authorityOrganizationId = 'unexpected-organization';
    const wrongOrganization = await invoke('operator-call-wrong-organization');
    assert.equal(wrongOrganization.isError, true);
    assert.equal(authorityRequests.length, 3, 'the mismatched grant is rejected before a provider operation');
    assert.equal(providerInputs.length, 1);
    authorityOrganizationId = 'organization-test';

    task.metadata.operatorWorkflow = {
      ...task.metadata.operatorWorkflow,
      claims: { ...claims, actor: { ...claims.actor, subject: '99999999-9999-4999-8999-999999999999' } },
    };
    const forged = await invoke('operator-call-forged');
    assert.equal(forged.isError, true);
    assert.equal(authorityRequests.length, 3, 'forged Work metadata cannot mint a connector grant');
    assert.equal(providerInputs.length, 1);

    task.metadata.operatorWorkflow = sealOperatorWorkflowClaims(config, claims);
    await writePrivate(files.projectionPath, JSON.stringify({
      schemaVersion: 1, workspaceId: WORKSPACE, issuer: files.issuer, subjects: [],
    }));
    const revoked = await invoke('operator-call-revoked');
    assert.equal(revoked.isError, true);
    assert.equal(authorityRequests.length, 3, 'Directory revocation is checked again for each provider call');
    assert.equal(providerInputs.length, 1);

    await writePrivate(files.projectionPath, JSON.stringify({
      schemaVersion: 1, workspaceId: WORKSPACE, issuer: files.issuer, subjects: [OWNER],
    }));
    task.metadata.operatorWorkflow = sealOperatorWorkflowClaims(config, {
      ...claims, deadlineAt: Date.now() - 1,
    });
    const expired = await invoke('operator-call-expired');
    assert.equal(expired.isError, true);
    assert.equal(authorityRequests.length, 3, 'expired task provenance cannot mint a connector grant');
  } finally {
    dispose?.();
    await ctx.fiber.dispose();
    if (authorityServer?.listening) await new Promise(resolve => authorityServer.close(resolve));
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
