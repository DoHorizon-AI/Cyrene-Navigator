import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { acquireT3Bearer, loadMcpSdk } from '../../scripts/t3-oauth-handoff.mjs';

const sdk = loadMcpSdk(process.env.DSH_ROOT);
const read = 'orchestration:read';
const operate = 'orchestration:operate';
const fixtureBearer = 'fixture-native-mcp-bearer';

async function fixture(t, { runtimeMode = 'approval-required', scope = read + ' ' + operate, requestedScope = scope } = {}) {
  let origin;
  let registration;
  let approval;
  const calls = [];
  const server = createServer(async (request, response) => {
    const req = new URL(request.url, origin);
    const reply = (body, status = 200) => response.writeHead(status, {
      'Content-Type': 'application/json',
    }).end(JSON.stringify(body));
    try {
      if (req.pathname === '/.well-known/oauth-protected-resource/mcp') {
        reply({ resource: origin + '/mcp', authorization_servers: [origin] });
        return;
      }
      if (req.pathname === '/.well-known/oauth-authorization-server') {
        reply({
          issuer: origin, authorization_endpoint: origin + '/oauth/mcp/authorize',
          registration_endpoint: origin + '/oauth/mcp/register', token_endpoint: origin + '/oauth/mcp/token',
          response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        });
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.pathname === '/oauth/mcp/register') {
        registration = JSON.parse(body);
        assert.equal(registration.client_name, 'Cyrene Navigator');
        assert.equal(registration.token_endpoint_auth_method, 'none');
        assert.match(registration.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/navigator-t3\/callback$/u);
        reply({ ...registration, client_id: 'fixture-public-client' }, 201);
        return;
      }
      if (req.pathname === '/oauth/mcp/token') {
        const input = new URLSearchParams(body);
        assert.equal(input.get('client_id'), 'fixture-public-client');
        assert.equal(input.get('code'), 'fixture-code');
        assert.equal(input.get('redirect_uri'), registration.redirect_uris[0]);
        assert.equal(createHash('sha256').update(input.get('code_verifier')).digest('base64url'),
          approval.searchParams.get('code_challenge'));
        reply({ access_token: fixtureBearer, token_type: 'Bearer', expires_in: 3600, scope });
        return;
      }
      assert.equal(req.pathname, '/mcp');
      assert.equal(request.headers.authorization, 'Bearer ' + fixtureBearer);
      assert.equal(request.headers['t3-mode-limit'], undefined);
      const rpc = JSON.parse(body);
      const send = result => reply({ jsonrpc: '2.0', id: rpc.id, result });
      calls.push(rpc.method === 'tools/call' ? rpc.params.name : rpc.method);
      if (rpc.method === 'initialize') {
        send({ protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'T3 Code', version: '0.1.12' } });
      } else if (rpc.method === 'notifications/initialized') {
        response.writeHead(202).end();
      } else if (rpc.method === 'tools/list') {
        send({ tools: [{ name: 'orchestrator_capabilities', inputSchema: { type: 'object' } }] });
      } else {
        assert.equal(rpc.method, 'tools/call');
        assert.equal(rpc.params.name, 'orchestrator_capabilities');
        send({ content: [], structuredContent: { runtimeMode, interactionMode: 'default' } });
      }
    } catch {
      reply({ error: 'fixture expected a native OAuth or read-only request' }, 500);
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));

  return {
    endpoint: origin + '/mcp', calls, sdk, timeoutMs: 5_000,
    async openApproval(url) {
      approval = url;
      assert.equal(url.searchParams.get('scope'), requestedScope);
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      const callback = new URL(registration.redirect_uris[0]);
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', 'wrong-state');
      const refused = await fetch(callback);
      assert.equal(refused.status, 400);
      await refused.text();
      callback.searchParams.set('state', url.searchParams.get('state'));
      const completed = await fetch(callback);
      assert.equal(completed.status, 200);
      assert.equal(new URL(completed.url).search, '');
      assert.doesNotMatch(await completed.text(), /fixture-code|fixture-native-mcp-bearer/u);
    },
  };
}

test('native SDK OAuth validates loopback state, exchanges PKCE and hands off only a read-verified Supervised grant', async t => {
  const config = await fixture(t);
  const token = await acquireT3Bearer({ ...config, access: 'supervised' });
  assert.equal(token, fixtureBearer);
  assert.ok(config.calls.includes('orchestrator_capabilities'));
  assert.ok(!config.calls.includes('t3_thread_launch'));
});

test('native SDK OAuth refuses a broader runtime ceiling even when the OAuth scopes match', async t => {
  const config = await fixture(t, { runtimeMode: 'full-access' });
  await assert.rejects(acquireT3Bearer({ ...config, access: 'supervised' }), /expected approved runtime ceiling/u);
  assert.ok(!config.calls.includes('t3_thread_launch'));
});

test('native SDK OAuth allows a read-only grant for discovery without granting operations', async t => {
  const config = await fixture(t, { scope: read });
  assert.equal(await acquireT3Bearer({ ...config, access: 'read-only' }), fixtureBearer);
  assert.ok(!config.calls.includes('t3_thread_launch'));
});

test('native SDK OAuth does not pass a credential with the wrong read or operate scope', async t => {
  const config = await fixture(t, { scope: read, requestedScope: read + ' ' + operate });
  await assert.rejects(acquireT3Bearer({ ...config, access: 'supervised' }), /different OAuth scope/u);
  assert.deepEqual(config.calls, []);
});
