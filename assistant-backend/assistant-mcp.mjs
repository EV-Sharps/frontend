import { Readable } from 'node:stream';
import { once } from 'node:events';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createAssistantMcpServer } from './assistant-tools.mjs';
import { createAssistantDataService } from './assistant-data.mjs';
import { createPresetReader } from './assistant-records.mjs';
import { createAssistantQueue } from './assistant-queue.mjs';
import { bearerToken, ConnectorError, connectorConfig, createConnectorAuth, createConnectorLimiter } from './assistant-mcp-auth.mjs';

export function registerAssistantMcpRoutes(app, { supabase, getEV, getSnapshotMetadata, json, movement, marketServices,
  site = 'https://evsharps.com', env = process.env, fetchImpl = fetch, logger = console,
  keySet, dataService, makeServer = createAssistantMcpServer, requestTimeoutMs = 60000 } = {}) {
  if (env.ASSISTANT_MCP_ENABLED !== 'true') return { enabled: false, close: async () => {} };
  const config = connectorConfig(env);
  const auth = createConnectorAuth({ config, supabase, keySet });
  const limit = createConnectorLimiter();
  const queue = createAssistantQueue({ concurrency: 3, maxQueued: 12, timeoutMs: 10000 });
  const data = dataService || createAssistantDataService({ getEV, getSnapshotMetadata, movement });
  const presets = createPresetReader({ site, fetchImpl });
  const origins = new Set([new URL(site).origin, config.origin,
    'https://evsharps.com', 'https://www.evsharps.com',
    'https://chatgpt.com', 'https://claude.ai', 'https://www.claude.ai']);
  for (const origin of (env.ASSISTANT_MCP_ALLOWED_ORIGINS || '').split(',').filter(Boolean)) origins.add(new URL(origin.trim()).origin);
  const metadata = { resource: config.resource, resource_name: 'EV Sharps',
    authorization_servers: [config.issuer], bearer_methods_supported: ['header'], scopes_supported: ['openid'],
    resource_documentation: new URL('assistant-connect.html', site).href };
  const handler = createMcpHandler(({ requestInfo }) => {
    const signal = requestInfo.signal, access = { tier: 'sharp', signal };
    return makeServer({ ...access, site, remote: true, readPresets: presets, marketServices,
      readOdds: args => data.readOdds({ ...args, ...access }),
      queryPositiveEV: args => data.positiveEV(args, access),
      queryRecommendations: args => data.recommendations(args, access),
      queryDevigResults: args => data.devigResults(args, access),
      queryMovement: movement ? args => data.biggestMoves(args, access) : undefined,
      queryMarketHistory: movement ? args => data.searchMarketHistory(args, access) : undefined,
      queryPriceHistory: movement ? args => data.priceHistory(args, access) : undefined,
    }).server;
  }, { legacy: 'stateless', maxRequestBodySize: 16384,
    onerror: () => logger.warn?.('assistant_mcp_protocol_error') });

  function fail(res, error) {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    const status = [400, 401, 403, 413, 429, 503, 504].includes(error.status) ? error.status : 503;
    if (status === 401) {
      // A client's initial MCP discovery request has no token to invalidate (RFC 6750 §3.1).
      const discovery = res.locals.mcp && !bearerToken(res.req.headers.authorization);
      const detail = discovery ? `scope="${metadata.scopes_supported.join(' ')}"` : 'error="invalid_token"';
      res.set('WWW-Authenticate', `Bearer resource_metadata="${config.metadataUrl}", ${detail}`);
    }
    if (status === 429 || status === 503) res.set('Retry-After', status === 429 ? '60' : '5');
    res.status(status).json({ error: error instanceof ConnectorError ? error.message : 'The connector is temporarily unavailable. Try again shortly.' });
  }
  function boundary(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (req.headers.host?.toLowerCase() !== new URL(config.resource).host.toLowerCase()
      || (req.headers.origin && !origins.has(req.headers.origin))) {
      return fail(res, new ConnectorError(403, 'This connector origin is not allowed.'));
    }
    next();
  }
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(path, boundary, (_req, res) => res.json(metadata));
  }
  // This endpoint uses the member's regular website session, never an MCP access token.
  app.get('/api/assistant/mcp/access', boundary, async (req, res) => {
    try {
      const signal = AbortSignal.timeout(10000);
      await auth.websiteMember(req.headers.authorization, signal);
      if (req.query.client_id && !await auth.clientAllowed(req.query.client_id, signal)) throw new ConnectorError(403, 'This app has not been registered with EV Sharps.');
      res.json({ allowed: true, resource: config.resource });
    } catch (error) { fail(res, error); }
  });
  app.all('/mcp', boundary, async (req, res, next) => {
    const controller = new AbortController(), started = Date.now();
    const state = res.locals.mcp = {
      controller, started, phase: 'credentials', phaseStarted: started,
      stage: phase => { state.phase = phase; state.phaseStarted = Date.now(); },
    };
    const finish = () => cleanup(req, res, 'completed');
    const disconnect = () => cleanup(req, res, res.writableFinished ? 'completed' : 'disconnected');
    state.finish = finish;
    state.disconnect = disconnect;
    req.once('aborted', disconnect);
    res.once('close', disconnect);
    res.once('finish', finish);
    // Bound the HTTP response even when an upstream promise ignores cancellation.
    state.timer = setTimeout(() => {
      const error = new ConnectorError(504, 'The connector request timed out.');
      if (!res.headersSent) fail(res, error);
      else if (!res.writableFinished) res.destroy();
      cleanup(req, res, 'timeout', error);
    }, requestTimeoutMs);
    state.timer.unref?.();
    try {
      const member = await auth.authenticate(req.headers.authorization, controller.signal, state.stage);
      controller.signal.throwIfAborted();
      limit(member.userId);
      state.member = member;
      state.stage('request_body');
      next();
    } catch (error) { fail(res, error); }
  }, json({ limit: '16kb', strict: true }), async (req, res) => {
    const state = res.locals.mcp;
    const { signal } = state.controller;
    try {
      signal.throwIfAborted();
      if (req.method !== 'POST') { res.set('Allow', 'POST'); res.status(405).end(); return; }
      if (!req.body || Array.isArray(req.body)) throw new ConnectorError(400, 'Send one JSON-RPC message per request.');
      // There are no subscriptions or writable resources. Keep requests short-lived.
      if (req.body.method === 'subscriptions/listen') {
        res.status(200).json({ jsonrpc: '2.0', id: req.body.id ?? null, error: { code: -32601, message: 'Subscriptions are not supported.' } }); return;
      }
      // MCP clients issue parallel tool calls. Queue each request independently;
      // the global capacity and per-member rate limiter still bound the work.
      state.stage('queue');
      state.slot = await queue.acquire(Symbol(), { signal });
      if (signal.aborted) { state.slot.release(); return; }
      if (state.slot.waited) {
        state.member = await auth.authenticate(req.headers.authorization, signal, state.stage);
        signal.throwIfAborted();
      }
      state.stage('dispatch');
      const headers = new Headers();
      for (const name of ['content-type', 'accept', 'mcp-protocol-version', 'mcp-session-id', 'mcp-method', 'mcp-name']) {
        if (typeof req.headers[name] === 'string') headers.set(name, req.headers[name]);
      }
      const request = new Request(config.resource, { method: 'POST', headers,
        body: JSON.stringify(req.body), signal: state.controller.signal });
      const response = await handler.fetch(request, { authInfo: {
        token: '', clientId: state.member.clientId, scopes: [], expiresAt: state.member.expiresAt,
      } });
      signal.throwIfAborted();
      // The SDK can return an SSE stream before the tool produces a result.
      // Keep the socket available for a JSON 504 until the first actual byte.
      state.stage('first_byte');
      const sendHeaders = () => {
        res.status(response.status);
        for (const [key, value] of response.headers) res.set(key, value);
      };
      if (response.body) {
        for await (const chunk of Readable.fromWeb(response.body, { signal })) {
          signal.throwIfAborted();
          if (!chunk.length) continue;
          if (!res.headersSent) { sendHeaders(); state.stage('stream'); }
          if (!res.write(chunk)) await once(res, 'drain', { signal });
        }
      }
      signal.throwIfAborted();
      if (!res.headersSent) sendHeaders();
      res.end();
    } catch (error) {
      if (signal.aborted) return;
      if (!res.headersSent) fail(res, error);
      else { cleanup(req, res, 'stream_error'); res.destroy(); }
    }
  });
  // Parser errors finish through the same response lifecycle.
  app.use('/mcp', (error, req, res, _next) => {
    fail(res, new ConnectorError(error.status === 413 ? 413 : 400, 'Invalid or oversized connector request.'));
  });
  function cleanup(req, res, outcome, reason) {
    const state = res.locals.mcp;
    if (!state || state.cleaned) return;
    state.cleaned = true;
    clearTimeout(state.timer); req.off('aborted', state.disconnect); res.off('close', state.disconnect);
    res.off('finish', state.finish);
    state.controller.abort(reason);
    state.slot?.release();
    const abnormal = outcome !== 'completed' || res.statusCode >= 500;
    if (!abnormal && env.ASSISTANT_MCP_LOG_REQUESTS !== 'true') return;
    // Restrict labels to known values. Never record tokens, raw headers or tool arguments.
    const ua = req.headers['user-agent'] || '';
    const client = /^claude/i.test(ua) ? 'claude' : /^codex-mcp-client/i.test(ua) ? 'codex'
      : /chatgpt/i.test(ua) ? 'chatgpt' : 'other';
    const rpc = ['initialize', 'tools/list', 'tools/call', 'notifications/initialized'].includes(req.body?.method)
      ? req.body.method : null;
    const now = Date.now();
    // Railway parses structured fields only when the entire event is on one line.
    const level = abnormal ? 'warn' : 'info';
    logger[level]?.(JSON.stringify({
      message: 'assistant_mcp_request', level, client, rpc, outcome,
      status: res.headersSent ? res.statusCode : null, phase: state.phase,
      phase_ms: now - state.phaseStarted, duration_ms: now - state.started, ...queue.stats(),
    }));
  }
  return { enabled: true, close: () => handler.close(), stats: queue.stats };
}
