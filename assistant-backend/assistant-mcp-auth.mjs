import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';

const ADMIN_USER_ID = 'fdbcf9b5-1350-415c-99cd-87440fbaa164';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ConnectorError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function bearerToken(header) {
  const match = typeof header === 'string' && /^Bearer ([^\s]+)$/i.exec(header);
  return match && match[1].length <= 16384 ? match[1] : '';
}

// Decode ONLY to refuse connector tokens at website endpoints, never to grant access.
export function isConnectorToken(header) {
  try {
    const claims = decodeJwt(bearerToken(header));
    return Object.hasOwn(claims, 'client_id') || claims.evsharps_mcp === true || claims.role === 'evsharps_mcp';
  } catch { return false; }
}

export function rejectConnectorWebsiteTokens(req, res, next) {
  if (req.path !== '/mcp' && isConnectorToken(req.headers.authorization)) {
    return res.status(403).json({ error: 'Connector credentials only work at /mcp. Sign in to the website to manage your account.' });
  }
  next();
}

function secureUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be a public HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be a public HTTPS URL without credentials, query or fragment`);
  }
  return url;
}

export function connectorConfig(env) {
  const resource = secureUrl(env.ASSISTANT_MCP_URL, 'ASSISTANT_MCP_URL');
  if (resource.pathname !== '/mcp') throw new Error('ASSISTANT_MCP_URL must end in /mcp');
  const provider = secureUrl(env.SUPABASE_URL, 'SUPABASE_URL');
  if (provider.pathname !== '/') throw new Error('SUPABASE_URL must be an origin');
  const clients = new Set((env.ASSISTANT_MCP_CLIENT_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
  if (!clients.size) throw new Error('ASSISTANT_MCP_CLIENT_IDS is required');
  const accessMode = env.ASSISTANT_MCP_ACCESS_MODE || 'admin';
  if (!['admin', 'sharp'].includes(accessMode)) throw new Error('ASSISTANT_MCP_ACCESS_MODE must be admin or sharp');
  return { resource: resource.href, origin: resource.origin, issuer: `${provider.origin}/auth/v1`, clients, accessMode,
    chatgptDcr: env.ASSISTANT_MCP_CHATGPT_DCR === 'true',
    metadataUrl: `${resource.origin}/.well-known/oauth-protected-resource/mcp` };
}

export function createConnectorAuth({ config, supabase, keySet = createRemoteJWKSet(
  new URL(`${config.issuer}/.well-known/jwks.json`), { timeoutDuration: 5000 }) }) {
  async function requireMember(userId, signal) {
    // Only a verified Supabase identity can enter the initial private test.
    // Opening Sharp membership requires a separate, explicit server setting.
    if (config.accessMode !== 'sharp') {
      if (userId !== ADMIN_USER_ID) throw new ConnectorError(403, 'The connector is currently limited to admin testing.');
      return;
    }
    let query = supabase.from('profiles').select('tier').eq('id', userId);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query.single();
    if (error) throw new ConnectorError(503, 'Membership verification is temporarily unavailable.');
    if (data?.tier !== 'sharp') throw new ConnectorError(403, 'An active Sharp membership is required.');
  }
  async function clientAllowed(id, signal) {
    if (config.clients.has(id)) return true;
    if (!config.chatgptDcr || typeof id !== 'string' || !UUID.test(id)) return false;
    const query = supabase.rpc('evsharps_chatgpt_client', { candidate: id });
    if (signal) query.abortSignal(signal);
    const { data, error } = await query;
    if (error) throw new ConnectorError(503, 'Unable to verify the ChatGPT connection. Try again shortly.');
    return data === true;
  }
  return {
    requireMember, clientAllowed,
    async authenticate(header, signal, stage) {
      const token = bearerToken(header);
      if (!token) throw new ConnectorError(401, 'Connect your EV Sharps account to continue.');
      stage?.('token_verification');
      let claims;
      try {
        ({ payload: claims } = await jwtVerify(token, keySet, { issuer: config.issuer, audience: config.resource,
          algorithms: ['ES256', 'RS256'], requiredClaims: ['exp', 'iat', 'sub', 'client_id'], maxTokenAge: 300, clockTolerance: 5 }));
        // A single audience prevents reuse as a website token. The hook also removes database privileges.
        if (claims.aud !== config.resource || claims.role !== 'evsharps_mcp' || claims.evsharps_mcp !== true
          || typeof claims.sub !== 'string' || !UUID.test(claims.sub)
          || claims.exp - claims.iat > 300
          || claims.is_anonymous !== false) throw new Error('Wrong token purpose');
      } catch { throw new ConnectorError(401, 'Reconnect your EV Sharps account to continue.'); }
      signal?.throwIfAborted();
      stage?.('client_registration');
      if (!await clientAllowed(claims.client_id, signal)) throw new ConnectorError(401, 'Reconnect your EV Sharps account to continue.');
      signal?.throwIfAborted();
      stage?.('membership');
      await requireMember(claims.sub, signal);
      return { userId: claims.sub, clientId: claims.client_id, expiresAt: claims.exp };
    },
    async websiteMember(header, signal) {
      const token = bearerToken(header);
      if (!token || isConnectorToken(header)) throw new ConnectorError(401, 'Sign in to EV Sharps to continue.');
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user?.id) throw new ConnectorError(401, 'Sign in to EV Sharps to continue.');
      await requireMember(data.user.id, signal);
      return data.user.id;
    },
  };
}

// Fixed windows; bounded entries and lazy expiry avoid timers and unbounded per-user state.
export function createConnectorLimiter({ limit = 120, maxUsers = 10000, now = Date.now } = {}) {
  const users = new Map();
  return user => {
    const time = now();
    let entry = users.get(user);
    if (!entry || entry.until <= time) {
      for (const [key, value] of users) if (value.until <= time) users.delete(key);
      if (users.size >= maxUsers) throw new ConnectorError(429, 'The connector is busy. Try again shortly.');
      entry = { count: 0, until: time + 60000 }; users.set(user, entry);
    }
    if (++entry.count > limit) throw new ConnectorError(429, 'Too many connector requests. Try again in a minute.');
  };
}
