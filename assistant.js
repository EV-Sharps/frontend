(() => {
  'use strict';
  PAGE = 'assistant';
  const $ = id => document.getElementById(id);
  const connectorSwitch = document.querySelector('.assistant-connector-switch');
  const feedback = $('assistant-connector-copy-status');
  connectorSwitch.hidden = false;
  for (const choice of connectorSwitch.children) {
    choice.addEventListener('click', () => {
      for (const button of connectorSwitch.children) {
        button.setAttribute('aria-pressed', String(button === choice));
        $(button.getAttribute('aria-controls')).hidden = button !== choice;
      }
      feedback.textContent = '';
    });
  }
  document.querySelectorAll('[data-assistant-copy]').forEach(button => {
    button.hidden = false;
    button.addEventListener('click', async () => {
      const source = $(button.dataset.assistantCopy);
      const panel = button.closest('[id$="-setup"]');
      const app = panel.id === 'assistant-claude-setup' ? 'Claude' : 'ChatGPT';
      if (!source || button.disabled) return;
      button.textContent = 'Copy';
      feedback.textContent = '';
      try {
        await navigator.clipboard.writeText(source.textContent.trim());
        if (panel.hidden) return;
        button.textContent = 'Copied';
        setTimeout(() => { button.textContent = 'Copy'; }, 2000);
        feedback.textContent = `${button.dataset.copyLabel} copied. Paste it in ${app}.`;
      } catch (_) {
        if (panel.hidden) return;
        const selection = window.getSelection(), range = document.createRange();
        range.selectNodeContents(source);
        if (selection) { selection.removeAllRanges(); selection.addRange(range); }
        feedback.textContent = `${button.dataset.copyLabel} selected. Copy it and paste it in ${app}.`;
      }
    });
  });
  let history = [], controller = null, available = false, sessionUser = null, version = 0;
  const presets = window.ASSISTANT_PRESETS || [];
  for (const sport of window.ASSISTANT_SPORTS || []) {
    const option = document.createElement('option'); option.value = sport.id; option.textContent = sport.label;
    $('assistant-preset-sport').append(option);
  }
  let presetTopic = 'popular';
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
    $('assistant-intro').open = true;
    $('assistant-question').value = '';
    $('assistant-allowance').textContent = '';
    controls();
  }
  function renderPresets() {
    const search = $('assistant-preset-search').value.trim().toLowerCase(), sport = $('assistant-preset-sport').value;
    const method = $('assistant-preset-method').selectedOptions[0]?.textContent || 'Worst';
    const showMethod = ['popular', 'all', 'ev'].includes(presetTopic)
      && presets.some(preset => preset.topic === 'ev' && (sport === 'all' || preset.sport === sport));
    $('assistant-preset-method-control').hidden = !showMethod;
    $('assistant-preset-method-control').parentElement.classList.toggle('has-method', showMethod);
    const choices = presets.map(preset => preset.topic === 'ev' ? { ...preset,
      question: preset.question.replace('{devig_method}', method.toLowerCase()),
      description: `${preset.description} · ${method}` } : preset);
    const matches = choices.filter(preset => (sport === 'all' || preset.sport === sport)
      && (presetTopic === 'all' || (presetTopic === 'popular' ? !!search || preset.popular : preset.topic === presetTopic))
      && search.split(/\s+/).every(word => `${preset.title} ${preset.description} ${preset.question}`.toLowerCase().includes(word)));
    $('assistant-preset-total').textContent = `${presets.length} shortcuts`;
    $('assistant-preset-count').textContent = `${matches.length} ${matches.length === 1 ? 'question' : 'questions'}${presetTopic === 'popular' && !search ? ' to get started' : ' found'}`;
    $('assistant-preset-empty').hidden = matches.length > 0;
    $('assistant-preset-list').replaceChildren(...matches.map(preset => {
      const button = document.createElement('button'), title = document.createElement('strong'), detail = document.createElement('span');
      button.type = 'button'; button.dataset.question = preset.question; button.dataset.presetId = preset.id;
      button.title = preset.question; button.setAttribute('aria-label', `Ask: ${preset.title}. ${preset.description}`);
      button.disabled = !available || !!controller;
      title.textContent = preset.title; detail.textContent = preset.description; button.append(title, detail);
      return button;
    }));
    document.querySelectorAll('[data-topic]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.topic === presetTopic)));
    $('assistant-preset-list').scrollTop = 0;
  }
  function inlineText(parent, content) {
    // Build only text/formatting nodes; model-provided HTML and URLs remain text.
    for (const part of content.split(/(\*\*[\s\S]+?\*\*|__[\s\S]+?__|`[^`\n]+`)/g)) {
      const bold = /^(\*\*|__)[\s\S]+\1$/.test(part), code = /^`[^`\n]+`$/.test(part);
      if (bold || code) {
        const element = document.createElement(bold ? 'strong' : 'code');
        element.textContent = bold ? part.slice(2, -2) : part.slice(1, -1); parent.append(element);
      } else parent.append(document.createTextNode(part));
    }
  }
  function formattedAnswer(content) {
    const body = document.createElement('div'); body.className = 'assistant-message-body';
    let paragraph = [], list = null;
    const cells = line => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/).map(value => value.trim().replace(/\\\|/g, '|'));
    const flush = () => {
      if (!paragraph.length) return;
      const p = document.createElement('p'); inlineText(p, paragraph.join('\n')); body.append(p); paragraph = [];
    };
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index], header = cells(line), separators = cells(lines[index + 1] || '');
      if (line.includes('|') && header.length > 1 && separators.length === header.length
        && separators.every(value => /^:?-{3,}:?$/.test(value))) {
        flush(); list = null;
        const wrapper = document.createElement('div'), table = document.createElement('table');
        wrapper.className = 'assistant-message-table'; wrapper.tabIndex = 0;
        wrapper.setAttribute('role', 'region'); wrapper.setAttribute('aria-label', 'Scrollable answer table');
        const head = document.createElement('thead'), tbody = document.createElement('tbody');
        const addRow = (parent, values, heading = false) => {
          const row = document.createElement('tr');
          values.forEach((value, column) => {
            const cell = document.createElement(heading ? 'th' : 'td');
            if (heading) cell.scope = 'col';
            cell.style.textAlign = separators[column].endsWith(':') ? separators[column].startsWith(':') ? 'center' : 'right' : 'left';
            inlineText(cell, value); row.append(cell);
          });
          parent.append(row);
        };
        addRow(head, header, true); index++;
        while (index + 1 < lines.length && lines[index + 1].includes('|') && cells(lines[index + 1]).length === header.length) {
          addRow(tbody, cells(lines[++index]));
        }
        table.append(head, tbody); wrapper.append(table); body.append(wrapper); continue;
      }
      const bullet = /^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/.exec(line), heading = /^#{1,3}\s+(.+)$/.exec(line);
      if (!line.trim()) { flush(); list = null; }
      else if (bullet) {
        flush();
        const tag = bullet[2] ? 'OL' : 'UL';
        if (list?.tagName !== tag) {
          list = document.createElement(tag.toLowerCase());
          if (bullet[2]) list.start = Number(bullet[2]);
          body.append(list);
        }
        const item = document.createElement('li'); inlineText(item, bullet[3]); list.append(item);
      } else if (heading) {
        flush(); list = null;
        const title = document.createElement('h3'); inlineText(title, heading[1]); body.append(title);
      } else { list = null; paragraph.push(line); }
    }
    flush(); return body;
  }
  const sourceDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  function sourceUpdated(updated) {
    if (typeof updated === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(updated)) return `Source updated: ${updated}`;
    const values = updated && typeof updated === 'object' ? Object.values(updated) : [updated];
    const dates = values.filter(value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value))
      .map(value => Date.parse(value)).filter(Number.isFinite).sort((a, b) => a - b);
    if (!dates.length) return 'Source date unavailable';
    const first = sourceDate.format(dates[0]), last = sourceDate.format(dates.at(-1));
    const missing = values.length - dates.length;
    return `Source updated: ${first}${first === last ? '' : ` – ${last}`}${values.length > 1 ? ` · ${dates.length} books` : ''}${missing ? ` · ${missing} undated` : ''}`;
  }
  function append(role, content, sources = [], charts = []) {
    const article = document.createElement('article');
    article.className = 'assistant-message'; article.dataset.role = role;
    const heading = document.createElement('h2'); heading.textContent = role === 'user' ? 'You' : '+EV Sharps';
    const text = role === 'assistant' ? formattedAnswer(content) : document.createElement('p');
    if (role !== 'assistant') text.textContent = content;
    article.append(heading, text);
    if (role === 'assistant') {
      for (const chart of charts.slice(0, 3)) {
        // Only bounded PNGs returned by the API are accepted, never model-provided URLs or HTML.
        if (chart?.mimeType !== 'image/png' || typeof chart.data !== 'string' || chart.data.length > 699052
          || chart.data.length % 4 !== 0 || !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(chart.data)) continue;
        const figure = document.createElement('figure'), image = document.createElement('img');
        figure.className = 'assistant-chart';
        image.src = `data:image/png;base64,${chart.data}`;
        image.alt = typeof chart.alt === 'string' ? chart.alt.slice(0, 350) : 'Recorded sportsbook price history';
        image.width = 1120; image.height = 640; image.loading = 'lazy'; image.decoding = 'async';
        const caption = document.createElement('figcaption'), label = document.createElement('span'), download = document.createElement('a');
        label.textContent = typeof chart.caption === 'string' ? chart.caption.slice(0, 600) : 'Recorded prices. Times shown in Eastern time.';
        download.href = image.src; download.download = `ev-sharps-price-history-${article.querySelectorAll('.assistant-chart').length + 1}.png`;
        download.textContent = 'Download graph';
        caption.append(label, download); figure.append(image, caption); article.append(figure);
      }
    }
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
        stamp.textContent = sourceUpdated(source.updated);
        item.append(stamp); links.append(item);
      }
      if (links.childElementCount) article.append(links);
    }
    $('assistant-messages').append(article);
    $('assistant-intro').open = false;
    return article;
  }
  async function checkAvailability() {
    const current = version;
    available = false; controls();
    $('assistant-signin').hidden = IS_LOCALHOST || !!ACCESS_TOKEN;
    if (!ACCESS_TOKEN && !IS_LOCALHOST) { status('Sign in to use Ask AI.'); return; }
    try {
      const response = await fetch(`${API_BASE}/api/assistant/status`, {
        headers: ACCESS_TOKEN ? { Authorization: `Bearer ${ACCESS_TOKEN}` } : {}, signal: AbortSignal.timeout(15000),
      });
      const data = await response.json();
      if (current !== version) return;
      available = response.ok && data.available === true;
      if (available && !history.length && Number.isInteger(data.daily_limit)) $('assistant-allowance').textContent = `${data.daily_limit} questions per day`;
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
    userBubble.tabIndex = -1;
    userBubble.focus({ preventScroll: true });
    userBubble.scrollIntoView({ block: 'nearest' });
    try {
      const response = await fetch(`${API_BASE}/api/assistant/chat`, {
        method: 'POST', headers: { ...(ACCESS_TOKEN ? { Authorization: `Bearer ${ACCESS_TOKEN}` } : {}), 'Content-Type': 'application/json' },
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
      append('assistant', data.answer, Array.isArray(data.sources) ? data.sources : [], Array.isArray(data.charts) ? data.charts : []);
      history = [...messages, { role: 'assistant', content: data.answer.slice(0, 2500) }];
      $('assistant-allowance').textContent = Number.isInteger(data.remaining_today) ? `${data.remaining_today} questions left today` : '';
      status('');
    } catch (error) {
      if (current !== version) return;
      userBubble.remove();
      $('assistant-intro').open = $('assistant-messages').childElementCount === 0;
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
  $('assistant-preset-search').addEventListener('input', renderPresets);
  $('assistant-preset-method').addEventListener('change', renderPresets);
  $('assistant-preset-sport').addEventListener('change', () => {
    if (presetTopic === 'popular') presetTopic = 'all';
    renderPresets();
  });
  $('assistant-preset-topics').addEventListener('click', event => {
    const button = event.target.closest('[data-topic]');
    if (button) { presetTopic = button.dataset.topic; renderPresets(); }
  });
  $('assistant-preset-reset').addEventListener('click', () => {
    presetTopic = 'all'; $('assistant-preset-search').value = ''; $('assistant-preset-sport').value = 'all'; renderPresets();
  });
  $('assistant-preset-list').addEventListener('click', event => {
    const button = event.target.closest('[data-question]');
    if (!button || button.disabled || !available || controller) return;
    $('assistant-question').value = button.dataset.question; send();
  });
  renderPresets();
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
    if (IS_LOCALHOST) checkAvailability();
    try {
      if (!SB) throw new Error('Sign-in service unavailable');
      const { data, error } = await SB.auth.getSession();
      if (error) throw error;
      setSession(data.session);
      SB.auth.onAuthStateChange((_event, session) => { queueMicrotask(() => setSession(session)); });
    } catch (_) {
      if (!IS_LOCALHOST) { available = false; controls(); status('Sign-in service unavailable. Reload the page to try again.'); }
    }
  }
  boot();
})();
