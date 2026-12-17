(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const authorizationId = new URLSearchParams(location.search).get('authorization_id');
  let details, version = 0, busy = false;
  const status = text => { $('connect-status').textContent = text; };
  const controls = disabled => {
    $('connect-approve').disabled = disabled; $('connect-deny').disabled = disabled;
  };
  $('connect-signin').href = IS_LOCALHOST ? 'profile.html' : 'profile';
  $('connect-signin').addEventListener('click', () => rememberAuthReturn());
  $('connect-login').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('connect-submit');
    const password = $('connect-password');
    if (button.disabled) return;
    button.disabled = true;
    status('Signing in…');
    try {
      // SIGNED_IN resumes the original authorization request on this page.
      const { data, error } = await SB.auth.signInWithPassword({
        email: $('connect-address').value.trim(), password: password.value
      });
      if (error || !data?.session) throw new Error();
    } catch {
      status('Could not sign in. Check your email and password and try again.');
    } finally {
      password.value = '';
      button.disabled = false;
    }
  });
  async function checkAccess(clientId) {
    const { data, error } = await SB.auth.getSession();
    if (error || !data?.session?.access_token) throw new Error('Sign in to EV Sharps to continue.');
    const url = new URL(`${API_BASE}/api/assistant/mcp/access`);
    if (clientId) url.searchParams.set('client_id', clientId);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${data.session.access_token}` },
      cache: 'no-store', signal: AbortSignal.timeout(12000) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.allowed !== true) throw new Error(result.error || 'The connector is not available yet. Try again later.');
  }
  function redirect(url) {
    // Only accept the provider's authenticated response; never take redirect targets from the page URL.
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password) throw new Error('The app returned an invalid redirect.');
    location.assign(target.href);
  }
  async function decision(allow) {
    if (busy || !details) return;
    busy = true; controls(true);
    const revision = version;
    try {
      if (allow) await checkAccess(details.client.id);
      if (revision !== version) return;
      const method = allow ? 'approveAuthorization' : 'denyAuthorization';
      const { data, error } = await SB.auth.oauth[method](authorizationId, { skipBrowserRedirect: true });
      if (error || !data?.redirect_url) throw new Error('The connection request expired. Start again from your app.');
      if (revision === version) redirect(data.redirect_url);
    } catch (error) { status(error.message); }
    finally { busy = false; controls(!details); }
  }
  $('connect-approve').addEventListener('click', () => decision(true));
  $('connect-deny').addEventListener('click', () => decision(false));
  async function showGrants(revision) {
    const { data, error } = await SB.auth.oauth.listGrants();
    if (revision !== version) return;
    if (error) throw new Error('Connected apps could not be loaded. Try again later.');
    $('connect-grants').hidden = false;
    $('connect-grant-list').replaceChildren(...(data || []).map(grant => {
      const li = document.createElement('li'), label = document.createElement('span'), button = document.createElement('button');
      label.textContent = grant.client.name; button.textContent = 'Disconnect'; button.type = 'button'; button.className = 'secondary';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const result = await SB.auth.oauth.revokeGrant({ clientId: grant.client.id });
          if (result.error) throw result.error;
          if (revision === version) { li.remove(); status('App disconnected. Existing access may last up to five minutes.'); }
        } catch { if (revision === version) { status('Could not disconnect this app. Try again.'); button.disabled = false; } }
      });
      li.append(label, button); return li;
    }));
    status(data?.length ? 'Manage the apps connected to your account.' : 'No apps are connected. Start a connection from ChatGPT or Claude using the EV Sharps connector URL.');
  }
  async function render(session) {
    const revision = ++version;
    details = null; controls(true); $('connect-consent').hidden = true; $('connect-grants').hidden = true;
    $('connect-signin').hidden = !!session;
    $('connect-email').hidden = !!session;
    if (!session) { status('Sign in with your EV Sharps account to continue.'); return; }
    try {
      if (!SB.auth.oauth) throw new Error('The connection service is unavailable. Reload this page to try again.');
      // Revocation remains available to members whose subscription has ended.
      if (!authorizationId) { await showGrants(revision); return; }
      if (!/^[a-zA-Z0-9_-]{8,200}$/.test(authorizationId)) throw new Error('This connection request is invalid. Start again from your app.');
      await checkAccess();
      if (revision !== version) return;
      const { data, error } = await SB.auth.oauth.getAuthorizationDetails(authorizationId);
      if (revision !== version) return;
      if (error || !data) throw new Error('The connection request expired. Start again from your app.');
      if (data.redirect_url) { redirect(data.redirect_url); return; }
      await checkAccess(data.client.id);
      if (revision !== version) return;
      details = data;
      $('connect-app').textContent = `Connect ${data.client.name}`;
      const scopes = (data.scope || '').split(/\s+/).filter(Boolean);
      const labels = { openid: 'Account identity', email: 'Email address', profile: 'Basic profile' };
      $('connect-scopes').textContent = scopes.length ? `Identity permissions requested: ${scopes.map(scope => labels[scope] || scope).join(', ')}.` : '';
      $('connect-consent').hidden = false; controls(false); status('Your Sharp membership is active. Review the connection below.');
    } catch (error) { if (revision === version) status(error.message); }
  }
  async function boot() {
    try {
      if (!SB) throw new Error();
      const { data, error } = await SB.auth.getSession(); if (error) throw error;
      SB.auth.onAuthStateChange((_event, session) => { if (_event !== 'INITIAL_SESSION') setTimeout(() => render(session), 0); });
      await render(data.session);
    } catch { status('Sign-in is unavailable. Reload the page to try again.'); }
  }
  boot();
})();
