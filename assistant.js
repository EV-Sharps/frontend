(() => {
  'use strict';
  PAGE = 'assistant';
  const $ = id => document.getElementById(id);
  let history = [], controller = null, available = false, sessionUser = null, version = 0;
  const status = message => { $('assistant-status').textContent = message; };
  const controls = () => {
    $('assistant-question').disabled = !available || !!controller;
    $('assistant-send').disabled = !available || !!controller;
    $('assistant-stop').hidden = !controller;
    document.querySelectorAll('[data-question]').forEach(button => { button.disabled = !available || !!controller; });
    $('assistant-messages').setAttribute('aria-busy', String(!!controller));
  };
  function reset() {
    version++;
    controller?.abort(); controller = null;
    history = [];
    $('assistant-messages').replaceChildren();
    $('assistant-intro').hidden = false;
    $('assistant-question').value = '';
    $('assistant-allowance').textContent = '';
    controls();
  }
  function append(role, content, sources = []) {
    const article = document.createElement('article');
    article.className = 'assistant-message'; article.dataset.role = role;
    const heading = document.createElement('h2'); heading.textContent = role === 'user' ? 'You' : '+EV Sharps';
    const text = document.createElement('p'); text.textContent = content;
    article.append(heading, text);
    if (role === 'assistant' && sources.length) {
      const links = document.createElement('div'); links.className = 'assistant-sources';
      links.setAttribute('aria-label', 'Sources');
      for (const source of sources.slice(0, 6)) {
        let url;
        try { url = new URL(source.url); } catch (_) { continue; }
        const productionSource = url.protocol === 'https:' && ['evsharps.com', 'www.evsharps.com'].includes(url.hostname);
        const localSource = IS_LOCALHOST && ['http:', 'https:'].includes(url.protocol) && url.origin === location.origin;
        if (!productionSource && !localSource) continue;
        const item = document.createElement('div'), link = document.createElement('a');
        link.href = url.href; link.textContent = source.label || 'View source'; link.target = '_blank'; link.rel = 'noopener noreferrer';
        item.append(link);
        const stamp = document.createElement('small');
        stamp.textContent = source.updated == null ? 'Source date unavailable' : `Source updated: ${typeof source.updated === 'object' ? JSON.stringify(source.updated) : source.updated}`;
        item.append(stamp); links.append(item);
      }
      if (links.childElementCount) article.append(links);
    }
    $('assistant-messages').append(article);
    $('assistant-intro').hidden = true;
    return article;
  }
  async function checkAvailability() {
    const current = version;
    available = false; controls();
    $('assistant-signin').hidden = !!ACCESS_TOKEN;
    if (!ACCESS_TOKEN) { status('Sign in to use Ask AI.'); return; }
    try {
      const response = await fetch(`${API_BASE}/api/assistant/status`, {
        headers: { Authorization: `Bearer ${ACCESS_TOKEN}` }, signal: AbortSignal.timeout(15000),
      });
      const data = await response.json();
      if (current !== version) return;
      available = response.ok && data.available === true;
      status(available ? '' : data.error || data.message || 'The assistant is being prepared. Please check back soon.');
      if (response.status === 401) $('assistant-signin').hidden = false;
    } catch (_) {
      if (current === version) status('The assistant is not available right now. Reload to try again.');
    }
    if (current === version) controls();
  }
  async function send(event) {
    event?.preventDefault();
    const question = $('assistant-question').value.trim();
    if (!question || !available || controller) return;
    if (question.length > 2500) { status('Keep your question under 2,500 characters.'); return; }
    const current = version, request = new AbortController(); controller = request;
    const message = { role: 'user', content: question };
    const messages = [...history.slice(-8), message];
    const userBubble = append('user', question);
    $('assistant-question').value = '';
    status('Checking site data…'); controls();
    try {
      const response = await fetch(`${API_BASE}/api/assistant/chat`, {
        method: 'POST', headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages }), signal: AbortSignal.any([request.signal, AbortSignal.timeout(65000)]),
      });
      const data = await response.json();
      if (current !== version) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          available = false;
          $('assistant-signin').hidden = response.status !== 401;
        }
        throw new Error(data.error || 'Unable to answer right now. Please try again.');
      }
      if (typeof data.answer !== 'string' || !data.answer.trim()) throw new Error('No answer was returned. Please try again.');
      append('assistant', data.answer, Array.isArray(data.sources) ? data.sources : []);
      history = [...messages, { role: 'assistant', content: data.answer.slice(0, 2500) }];
      $('assistant-allowance').textContent = Number.isInteger(data.remaining_today) ? `${data.remaining_today} questions left today` : '';
      status('');
    } catch (error) {
      if (current !== version) return;
      userBubble.remove();
      $('assistant-intro').hidden = $('assistant-messages').childElementCount > 0;
      $('assistant-question').value = question;
      status(request.signal.aborted ? 'Stopped. You can edit your question and try again.' : error.name === 'TimeoutError' ? 'The answer took too long. Please try a narrower question.' : error.message);
    } finally {
      if (current === version) { controller = null; controls(); }
    }
  }
  $('assistant-form').addEventListener('submit', send);
  $('assistant-question').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
  });
  $('assistant-stop').addEventListener('click', () => controller?.abort());
  $('assistant-clear').addEventListener('click', () => { reset(); status(''); checkAvailability(); });
  document.querySelectorAll('[data-question]').forEach(button => button.addEventListener('click', () => {
    $('assistant-question').value = button.dataset.question; $('assistant-question').focus();
  }));
  $('assistant-account').href = `profile${HTML}`;
  $('assistant-signin').href = `profile${HTML}`;
  function setSession(session) {
    const nextUser = session?.user?.id || null;
    if (sessionUser !== nextUser) reset();
    sessionUser = nextUser;
    ACCESS_TOKEN = session?.access_token || '';
    $('assistant-account').textContent = ACCESS_TOKEN ? 'My account' : 'Sign in';
    checkAvailability();
  }
  async function boot() {
    controls();
    try {
      if (!SB) throw new Error('Sign-in service unavailable');
      const { data, error } = await SB.auth.getSession();
      if (error) throw error;
      setSession(data.session);
      SB.auth.onAuthStateChange((_event, session) => { queueMicrotask(() => setSession(session)); });
    } catch (_) { available = false; controls(); status('Sign-in service unavailable. Reload the page to try again.'); }
  }
  boot();
})();
