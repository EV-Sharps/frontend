(() => {
  'use strict';
  PAGE = 'health';
  const $ = id => document.getElementById(id);
  $('account').href = 'profile' + HTML;
  $('account').onclick = () => rememberAuthReturn();
  $('google').onclick = () => loginWithGoogle();
  $('discord').onclick = () => loginWithDiscord();
  let report, now, kind = 'all', generation = 0, controller, timer, lastToken;
  const names = { attd: 'Anytime touchdowns', atgs: 'Anytime goals', nhl: 'Player props',
    nfl: 'Player props', nba: 'Player props', ncaab: 'Odds', ncaaf: 'Player props',
    mlb: 'Player props', soccer: 'Odds', ufc: 'Odds' };
  const states = { healthy: 'Healthy', failed: 'Failed', waiting: 'Waiting', stale: 'Stale',
    empty: 'Empty', disabled: 'Disabled', cooldown: '403 cooldown' };
  const labels = ['Feed', 'Status', 'Last success', 'Last attempt', 'Volume', 'Duration'];
  const number = x => x == null ? '-' : x.toLocaleString();
  const seconds = x => x == null ? '-' : x.toFixed(2) + 's';
  const when = x => new Date(x * 1000).toLocaleString();
  function age(stamp) {
    if (!stamp) return '-';
    const n = Math.max(0, now - stamp);
    if (n < 60) return n + 's ago';
    if (n < 3600) return Math.floor(n / 60) + 'm ago';
    return Math.floor(n / 3600) + 'h ' + Math.floor(n % 3600 / 60) + 'm ago';
  }
  function add(parent, tag, text, cls = '') {
    const node = document.createElement(tag);
    node.textContent = text; node.className = cls;
    parent.append(node);
    return node;
  }
  function label(row) {
    if (row.kind === 'fetch') return 'Odds API';
    if (row.kind === 'feed') return names[row.name] || 'Main markets';
    const book = { prophetx: 'ProphetX', kalshi: 'Kalshi', novig: 'Novig' }[row.name.split('_')[1]];
    return book + ' / ' + (row.name.includes('_main_') ? 'Main' : row.name.includes('_props_') ? 'Props' : 'Scorers');
  }
  const missing = row => row.rows > 0 && row.b365 === 0;
  const issue = row => !['healthy', 'disabled'].includes(row.status) || missing(row);
  function renderRows() {
    $('rows').replaceChildren();
    if (!report) return;
    const visible = report.rows.filter(r => (kind === 'all' || kind === r.kind) &&
      (!$('league').value || r.sport === $('league').value) && (!$('issues').checked || issue(r)));
    visible.sort((a, b) => Number(issue(b)) - Number(issue(a)) || a.sport.localeCompare(b.sport));
    $('empty').hidden = visible.length > 0;
    for (const row of visible) {
      const tr = $('rows').insertRow();
      const cells = labels.map((title, i) => {
        const cell = tr.insertCell();
        if (i > 1) cell.dataset.label = title;
        return cell;
      });
      cells[0].textContent = row.sport.toUpperCase() + ' / ' + label(row);
      add(cells[0], 'small', { fetch: 'Collector', feed: 'Published', depth: 'Depth' }[row.kind]);
      const flag = missing(row) && row.status === 'healthy';
      add(cells[1], 'span', flag ? 'No Bet365' : states[row.status], 'badge ' + (flag ? 'warning' : row.status));
      [row.success, row.attempt].forEach((v, i) => {
        cells[i + 2].textContent = age(v);
        if (v) cells[i + 2].title = when(v);
      });
      cells[4].textContent = row.kind === 'fetch' ? number(row.credits) + ' credits' :
        row.rows == null ? '-' : number(row.rows) + (row.kind === 'depth' ? ' games' : ' rows');
      if (row.b365 != null) add(cells[4], 'small', 'Bet365: ' + number(row.b365), missing(row) ? 'warning' : '');
      if (row.previous != null && row.rows != null && row.previous !== row.rows) {
        const change = row.rows - row.previous;
        add(cells[4], 'small', (change > 0 ? '+' : '') + number(change) + ' vs. prior');
      }
      cells[5].textContent = seconds(row.seconds) + (row.kind === 'feed' && row.seconds != null ? ' upload' : '');
      if (row.build != null) add(cells[5], 'small', seconds(row.build) + ' sport build');
    }
  }
  function renderProfile(profile) {
    const tasks = $('tasks');
    tasks.replaceChildren();
    $('cycle').textContent = $('running').textContent = '';
    $('profile').hidden = !(profile?.cycles || profile?.current || profile?.tasks?.length);
    if ($('profile').hidden) return;
    const { cycles, current } = profile;
    const name = task => (task.sport ? task.sport.toUpperCase() : 'Shared') + ' / ' + task.function;
    $('cycle').textContent = cycles ? [
      cycles.count + (cycles.count === 1 ? ' cycle' : ' cycles') + ' in 1h',
      'Last ' + seconds(cycles.last), 'P95 ' + seconds(cycles.p95),
      'Last CPU ' + seconds(cycles.cpu)
    ].join(' · ') : 'Waiting for a completed cycle';
    $('running').textContent = current ? 'At last check · ' + name(current) + ' running for ' +
      seconds(current.seconds) : 'No foreground task running at last check.';
    const columns = ['', 'Runs', 'Total', 'Average', 'P95', 'Slowest', 'Errors', 'Max RSS change'];
    for (const task of profile.tasks) {
      const row = tasks.insertRow();
      const delta = task.rss_delta == null ? '-' :
        (task.rss_delta > 0 ? '+' : '') + (task.rss_delta / 1048576).toFixed(1) + ' MiB';
      [name(task), number(task.count), seconds(task.total), seconds(task.mean), seconds(task.p95),
        seconds(task.maximum), number(task.errors), delta].forEach((value, i) => {
        const cell = row.insertCell();
        cell.textContent = value;
        if (i > 0) cell.dataset.label = columns[i];
        if (i === 6 && task.errors) cell.className = 'failed';
      });
    }
  }
  function render(data) {
    report = data.report; now = data.now;
    $('dashboard').hidden = !report;
    renderProfile(report?.profile);
    if (!report) { $('status').textContent = 'Waiting for the first collector report.'; return; }
    const stale = now - report.at > 180;
    $('status').textContent = 'Reported ' + when(report.at) + ' / Refreshes every minute';
    const notices = [];
    const discordNotice = {
      disabled: 'Moderator alerts are off. Check the API bot and server configuration.',
      access: 'Discord denied access. Give Sharps bot View Channel and Send Messages in the private moderator channel.',
      privacy: 'Moderator alerts are blocked. Verify the Discord server, channel type and private visibility settings.',
      retry: 'Discord is unavailable or rate limited. Moderator alerts will retry automatically.'
    }[data.alerts];
    if (discordNotice) notices.push(discordNotice);
    if (stale) notices.push('No recent check-in. These are the last reported values.');
    if (report.pause) notices.push('ProphetX received HTTP 403. Retry after ' + when(report.at + report.pause) + '.');
    $('notice').hidden = !notices.length; $('notice').textContent = notices.join(' ');
    $('metrics').replaceChildren();
    const balance = report.balance;
    for (const [title, value, observed] of [
      ['Needs attention', report.rows.filter(issue).length + ' / ' + report.rows.length],
      ['API credits today', number(report.credits)],
      ['Plan credits left', balance ? number(balance.remaining) : 'Unavailable', balance?.at],
      ['Queued batches', number(report.queue)],
      ['Loop memory', report.rss == null ? 'Unavailable' : (report.rss / 1048576).toFixed(0) + ' MB']
    ]) {
      const box = add($('metrics'), 'div', '');
      add(box, 'dt', title); add(box, 'dd', value);
      if (observed) add(box, 'small', 'Updated ' + age(observed)).title = when(observed);
    }
    const sport = $('league').value;
    $('league').replaceChildren(new Option('All sports', ''));
    for (const key of [...new Set(report.rows.map(row => row.sport))].sort())
      $('league').add(new Option(key.toUpperCase(), key));
    $('league').value = sport; if ($('league').selectedIndex < 0) $('league').value = '';
    renderRows();
  }
  function clear() {
    report = null; $('dashboard').hidden = true;
    renderProfile(null);
    for (const id of ['rows', 'metrics', 'notice', 'league']) $(id).replaceChildren();
  }
  async function refresh() {
    const request = ++generation;
    clearTimeout(timer); controller?.abort();
    controller = new AbortController();
    $('refresh').disabled = true;
    let repeat = false;
    try {
      if (!window.supabase || !SB) throw new Error();
      const { data, error } = await SB.auth.getSession();
      if (request !== generation) return;
      if (error) throw error;
      lastToken = data.session?.access_token;
      $('login').hidden = Boolean(lastToken);
      if (!lastToken) { clear(); $('status').textContent = 'Sign in with an administrator account.'; return; }
      const response = await fetch(API_BASE + '/api/admin/health', {
        headers: { Authorization: 'Bearer ' + lastToken }, cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
      });
      if (request !== generation) return;
      if (response.status === 403 || response.status === 401) {
        clear(); $('status').textContent = response.status === 403 ? 'Administrator access required.' : 'Sign in again to continue.';
        $('login').hidden = response.status !== 401;
        return;
      }
      if (!response.ok) throw new Error();
      const dataReport = await response.json();
      if (request !== generation) return;
      repeat = true; render(dataReport);
    } catch {
      if (request !== generation) return;
      clear(); repeat = true; $('status').textContent = 'Unable to load feed health. Retrying in a minute.';
    } finally {
      if (request === generation) {
        $('refresh').hidden = !repeat; $('refresh').disabled = false;
        if (repeat && !document.hidden) timer = setTimeout(refresh, 60000);
      }
    }
  }
  $('refresh').onclick = refresh;
  $('league').onchange = $('issues').onchange = renderRows;
  document.querySelectorAll('[data-kind]').forEach(tab => tab.onclick = () => {
    kind = tab.dataset.kind;
    document.querySelectorAll('[data-kind]').forEach(btn => btn.setAttribute('aria-pressed', String(btn === tab)));
    renderRows();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer); else refresh();
  });
  window.addEventListener('pagehide', () => { ++generation; controller?.abort(); clearTimeout(timer); clear(); });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  if (typeof SB !== 'undefined' && SB) SB.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION' || session?.access_token === lastToken) return;
    ++generation; controller?.abort(); clearTimeout(timer); clear();
    $('status').textContent = 'Checking access...';
    setTimeout(refresh, 0);
  });
  refresh();
})();
