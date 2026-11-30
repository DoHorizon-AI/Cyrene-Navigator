// Same-host, one-shot T3 OAuth handoff for a trusted Navigator process.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const READ_SCOPE = 'orchestration:read';
const OPERATE_SCOPE = 'orchestration:operate';
const TOKEN_ENV = /^CYRENE_T3_[A-Z0-9_]*TOKEN$/u;
const CALLBACK = '/navigator-t3/callback';
const RECEIVED = '/navigator-t3/received';

class HandoffFailure extends Error {}

export function loadMcpSdk(dshRoot) {
  const harnessRequire = createRequire(new URL('../harness/package.json', import.meta.url));
  const mcpClient = dshRoot
    ? resolve(dshRoot, 'packages/mcp/mcp-client/package.json')
    : harnessRequire.resolve('@deepseek-ai/dsh-mcp-client');
  return createRequire(mcpClient)('@modelcontextprotocol/client');
}

/** Performs public-client DCR and PKCE using the SDK. All transaction material stays in memory. */
export async function acquireT3Bearer({ endpoint, access, sdk, openApproval, timeoutMs = 300_000 }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/u.test(endpoint)
    || !['read-only', 'supervised'].includes(access)) {
    throw new Error('Use a literal local T3 MCP URL and explicit read-only or supervised access.');
  }
  const serverUrl = new URL(endpoint);
  const requested = access === 'supervised' ? [READ_SCOPE, OPERATE_SCOPE] : [READ_SCOPE];
  const timeout = AbortSignal.timeout(timeoutMs);
  const state = randomBytes(32).toString('base64url');
  const callback = Promise.withResolvers();
  let origin;
  let accepted = false;
  const listener = createServer((request, response) => {
    let url;
    try { url = new URL(request.url ?? '/', origin); } catch {}
    const header = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', Connection: 'close' };
    const localGet = request.method === 'GET' && url?.origin === origin
      && request.headers.host === new URL(origin).host;
    if (localGet && url.pathname === RECEIVED) {
      response.writeHead(200, header).end('Return to the WSL terminal to check the authorization result.');
      return;
    }
    if (!localGet || url.pathname !== CALLBACK || accepted
      || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
      response.writeHead(400, header).end('Invalid Navigator OAuth callback.');
      return;
    }
    accepted = true;
    const denied = url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1
      || !url.searchParams.get('code');
    // Move the browser to a fixed URL without leaving the code in the displayed URL.
    if (denied) {
      response.writeHead(400, header).end('Authorization was declined or did not complete.');
    } else {
      response.writeHead(303, { ...header, Location: RECEIVED }).end();
    }
    callback.resolve(denied ? null : url.searchParams);
  });
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  origin = 'http://127.0.0.1:' + listener.address().port;
  const redirectUrl = new URL(CALLBACK, origin);
  const fetchLocal = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== serverUrl.origin || target.username || target.password) {
      throw new Error('T3 OAuth attempted to leave the configured loopback origin.');
    }
    const signals = [timeout, init?.signal, input instanceof Request ? input.signal : undefined].filter(Boolean);
    return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any(signals) });
  };
  let registration;
  let tokens;
  let verifier;
  let discovery;
  const provider = {
    redirectUrl,
    clientMetadata: {
      client_name: 'Cyrene Navigator',
      redirect_uris: [redirectUrl.href],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    state: () => state,
    clientInformation: () => registration,
    saveClientInformation: value => { registration = value; },
    tokens: () => tokens,
    saveTokens: value => { tokens = value; },
    codeVerifier: () => verifier,
    saveCodeVerifier: value => { verifier = value; },
    discoveryState: () => discovery,
    saveDiscoveryState: value => { discovery = value; },
    async redirectToAuthorization(url) {
      if (url.origin !== serverUrl.origin || url.pathname !== '/oauth/mcp/authorize'
        || url.searchParams.get('state') !== state || url.searchParams.get('code_challenge_method') !== 'S256') {
        throw new Error('T3 did not return the expected local PKCE approval page.');
      }
      await openApproval(url);
    },
  };
  const options = {
    serverUrl,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', serverUrl),
    scope: requested.join(' '),
    fetchFn: fetchLocal,
  };
  const onTimeout = () => callback.resolve(null);
  timeout.addEventListener('abort', onTimeout, { once: true });
  try {
    if (await sdk.auth(provider, options) !== 'REDIRECT') throw new Error('T3 OAuth did not request human approval.');
    const params = await callback.promise;
    if (params === null) throw new Error('T3 OAuth was declined or expired.');
    if (await sdk.auth(provider, {
      ...options, authorizationCode: params.get('code'), iss: params.get('iss') ?? undefined,
    }) !== 'AUTHORIZED') throw new Error('T3 OAuth could not complete the code exchange.');
    const scopes = new Set((tokens?.scope ?? '').split(/\s+/u).filter(Boolean));
    if (tokens?.token_type?.toLowerCase() !== 'bearer'
      || !/^[A-Za-z0-9._~+/=-]{1,8192}$/u.test(tokens.access_token ?? '')
      || scopes.size !== requested.length || requested.some(scope => !scopes.has(scope))) {
      throw new HandoffFailure('T3 issued a different OAuth scope from the one requested.');
    }
    // Verify via the adapter's pinned Streamable HTTP transport. Its grant-check
    // mode sends no T3-Mode-Limit and allows only the read-only capabilities tool.
    const { T3Client, T3TransportError } = await import('../harness/dist/subagents/t3-client.js');
    const client = new T3Client(serverUrl.href, tokens.access_token, 'grant-check');
    let stage = 'initialize';
    try {
      await client.connect(timeout);
      stage = 'capabilities';
      const result = await client.call('orchestrator_capabilities', { search: 'Navigator OAuth grant check' }, timeout);
      if (result.runtimeMode !== 'approval-required' || result.interactionMode !== 'default') {
        throw new HandoffFailure('T3 did not report the expected approved runtime ceiling.');
      }
    } catch (error) {
      if (error instanceof HandoffFailure) throw error;
      const kind = error instanceof T3TransportError ? ' (' + error.kind + ')' : '';
      throw new HandoffFailure('T3 read-only grant verification failed during ' + stage + kind + '.');
    } finally {
      await client.close();
    }
    return tokens.access_token;
  } finally {
    timeout.removeEventListener('abort', onTimeout);
    listener.close();
  }
}

async function openWindowsApproval(url) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    stdio: ['pipe', 'ignore', 'ignore'], signal: AbortSignal.timeout(15_000),
  });
  // Send the one-time URL over stdin, keeping it out of the terminal and process arguments.
  child.stdin.on('error', () => {});
  child.stdin.end("$ErrorActionPreference = 'Stop'\nStart-Process -FilePath '"
    + url.href.replaceAll("'", "''") + "'\n");
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error('The local Windows browser could not open the T3 approval.');
}

const USAGE = 'Usage: node scripts/t3-oauth-handoff.mjs --endpoint http://127.0.0.1:3773/mcp '
  + '--access read-only|supervised --token-env CYRENE_T3_...TOKEN -- <trusted Navigator command>';

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        endpoint: { type: 'string' }, access: { type: 'string' },
        'token-env': { type: 'string' }, help: { type: 'boolean' },
      },
      allowPositionals: true,
    });
    if (values.help) {
      console.log(USAGE);
    } else if (!values.endpoint || !['read-only', 'supervised'].includes(values.access)
      || !TOKEN_ENV.test(values['token-env'] ?? '') || positionals.length === 0
      || process.platform !== 'linux' || !process.env.WSL_DISTRO_NAME || process.getuid() === 0) {
      console.error(USAGE + '\nRun as the owning, non-root WSL user.');
      process.exitCode = 2;
    } else {
      const label = values.access === 'supervised' ? 'Supervised' : 'Read only';
      console.error('In the local T3 approval page, select ' + label + ' for Cyrene Navigator.');
      const bearer = await acquireT3Bearer({
        endpoint: values.endpoint, access: values.access,
        sdk: loadMcpSdk(process.env.DSH_ROOT), openApproval: openWindowsApproval,
      });
      const [command, ...args] = positionals;
      const child = spawn(command, args, {
        shell: false, stdio: 'inherit', env: { ...process.env, [values['token-env']]: bearer },
      });
      const forward = () => child.kill('SIGINT');
      process.on('SIGINT', forward);
      try {
        const [code] = await once(child, 'exit');
        process.exitCode = code ?? 1;
      } finally {
        process.off('SIGINT', forward);
      }
    }
  } catch (error) {
    // SDK failures can include server-provided text. Print only local fixed diagnostics.
    console.error(error instanceof HandoffFailure ? error.message
      : 'T3 OAuth handoff failed. Verify the local endpoint, approval mode, and prepared DSH checkout.');
    process.exitCode = 1;
  }
}
