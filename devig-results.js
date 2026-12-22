/* One reference/method per view; strategy comparisons are never pooled. */
(function (root) {
  'use strict';
  const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const metrics = ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded', 'profit_units', 'ev_sum'];
  const kellyMetrics = ['kelly_stake_units', 'kelly_profit_units'];
  const compactDimensions = ['date', 'book', 'prop', 'reference', 'method', 'odds_band', 'share_odds_bucket'];
  const compactHits = ['best_hit', 'highest_odds_hit', 'lowest_odds_hit'];
  const compactFields = [...compactDimensions, ...metrics, ...compactHits];
  const kellyCompactFields = [...compactDimensions, ...metrics, ...kellyMetrics, ...compactHits];
  const normalizedReports = new WeakMap();
  const decodedReports = new WeakMap();
  const reportFilterOptions = new WeakMap();
  function referenceKey(id) {
    if (typeof id !== 'string') return null;
    const parts = id.trim().split(';');
    if (parts.length > 2) return null;
    const books = parts[0].split('+').map(book => book.trim().toLowerCase());
    if (books.some(book => !/^[a-z][a-z0-9_]*$/.test(book)) || new Set(books).size !== books.length) return null;
    const tokens = parts.length === 2 ? parts[1].split('+') : books.map(() => '1');
    if (tokens.length !== books.length) return null;
    // Exact decimal ratios avoid merging genuinely different weights because
    // of a floating-point rounding tolerance. Display names are not identity.
    const values = [];
    for (const raw of tokens) {
      const token = raw.trim(), match = /^(\d+(?:\.\d*)?|\.\d+)(?:e(-?\d+))?$/i.exec(token);
      if (!match || token.length > 100 || !Number.isFinite(Number(token)) || Number(token) <= 0) return null;
      const exponent = Number(match[2] || 0);
      if (Math.abs(exponent) > 400) return null;
      const decimals = (match[1].split('.')[1] || '').length;
      values.push({ amount: BigInt(match[1].replace('.', '')), scale: decimals - exponent });
    }
    const scale = Math.max(...values.map(value => value.scale));
    const weights = values.map(value => value.amount * 10n ** BigInt(scale - value.scale));
    const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
    const divisor = weights.reduce(gcd);
    return books.map((book, index) => [book, String(weights[index] / divisor)])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
      .map(([book, weight]) => `${book}:${weight}`).join('|');
  }
  function uniqueReferences(data) {
    if (!Array.isArray(data?.references) || !Array.isArray(data.cells)
      || (data.best_cells !== undefined && !Array.isArray(data.best_cells))
      || data.references.some(reference => !reference || typeof reference !== 'object')) return data;
    const references = [], keys = new Map(), aliases = new Map(), priority = new Map();
    for (const reference of data.references) {
      const key = referenceKey(reference.id);
      if (key !== null && keys.has(key)) {
        aliases.set(reference.id, keys.get(key).id);
        if (!priority.has(reference.id)) priority.set(reference.id, priority.size);
      } else {
        references.push(reference);
        if (key !== null) keys.set(key, reference);
        priority.set(reference.id, 0);
      }
    }
    if (references.length === data.references.length) return data;
    const affected = new Set([...aliases.keys(), ...aliases.values()]);
    const deduplicate = rows => {
      const selected = new Map(), result = [];
      for (const cell of rows) {
        if (!affected.has(cell.reference)) { result.push(cell); continue; }
        const reference = aliases.get(cell.reference) || cell.reference;
        const key = JSON.stringify(compactDimensions.map(field => field === 'reference' ? reference : cell[field]));
        const rank = priority.get(cell.reference) || 0, previous = selected.get(key);
        if (!previous || rank < previous.rank) {
          const index = previous ? previous.index : result.length;
          result[index] = reference === cell.reference ? cell : { ...cell, reference };
          selected.set(key, { rank, index });
        }
      }
      return result;
    };
    const result = { ...data, references, cells: deduplicate(data.cells || []) };
    if (data.best_cells !== undefined) result.best_cells = deduplicate(data.best_cells);
    return result;
  }
  function selectedReference(report, id) {
    if (report.references?.some(reference => reference.id === id)) return id;
    const key = referenceKey(id);
    return key === null ? id : report.references?.find(reference => referenceKey(reference.id) === key)?.id || id;
  }
  function decodeReport(data) {
    if (data?.version !== 2) return data;
    if (decodedReports.has(data)) return decodedReports.get(data);
    const invalid = () => { throw new Error('The published report contains invalid result rows. Please refresh after it is rebuilt.'); };
    const fields = data.kelly_version === 1 ? kellyCompactFields : compactFields;
    const numericFields = data.kelly_version === 1 ? [...metrics, ...kellyMetrics] : metrics;
    const hitStart = compactDimensions.length + numericFields.length;
    if (data.cell_encoding !== 'indexed-v1' || !Array.isArray(data.cell_fields)
      || data.cell_fields.length !== fields.length || data.cell_fields.some((field, index) => field !== fields[index])
      || !data.cell_dictionaries || typeof data.cell_dictionaries !== 'object' || Array.isArray(data.cell_dictionaries)
      || !Array.isArray(data.hit_table) || !Array.isArray(data.cells)
      || (data.best_cells !== undefined && !Array.isArray(data.best_cells))) invalid();
    const dictionaries = compactDimensions.map(field => {
      const dictionary = data.cell_dictionaries[field];
      if (!Array.isArray(dictionary) || dictionary.some(value => typeof value !== 'string')) invalid();
      return dictionary;
    });
    const hits = data.hit_table.map(hit => {
      if (!hit || typeof hit !== 'object' || Array.isArray(hit)) invalid();
      return { ...hit };
    });
    const indexed = (values, index) => {
      if (!Number.isInteger(index) || index < 0 || index >= values.length) invalid();
      return values[index];
    };
    const decode = rows => rows.map(row => {
      if (!Array.isArray(row) || row.length < hitStart || row.length > fields.length) invalid();
      const cell = {};
      for (let i = 0; i < compactDimensions.length; i++) {
        if (i === 6 && row[i] === null) continue;
        cell[compactDimensions[i]] = indexed(dictionaries[i], row[i]);
      }
      for (let i = 0; i < numericFields.length; i++) {
        const value = row[compactDimensions.length + i];
        if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
        cell[numericFields[i]] = value;
      }
      for (let i = hitStart; i < row.length; i++) {
        if (row[i] !== null) cell[fields[i]] = indexed(hits, row[i]);
      }
      return cell;
    });
    const { cell_encoding, cell_fields, cell_dictionaries, hit_table, ...metadata } = data;
    const result = { ...metadata, version: 1, cells: decode(data.cells) };
    if (data.best_cells !== undefined) result.best_cells = decode(data.best_cells);
    decodedReports.set(data, result);
    return result;
  }
  function normalizeReport(data) {
    if (!data || typeof data !== 'object') return data;
    if (normalizedReports.has(data)) return normalizedReports.get(data);
    const result = uniqueReferences(decodeReport(data));
    if (result !== data) {
      normalizedReports.set(data, result);
      normalizedReports.set(result, result);
    }
    return result;
  }
  const reportCells = report => {
    report = normalizeReport(report);
    return [...report.cells, ...(report.best_cells || [])];
  };
  function reportForSource(data, priceSource = data?.price_source || 'archive', checkpoint) {
    data = normalizeReport(data);
    if (priceSource === 'historical' || data?.price_source === 'historical' || checkpoint != null) {
      if (priceSource !== 'historical' || data?.price_source !== 'historical'
        || (checkpoint != null && data.checkpoint !== checkpoint)) throw new Error('The published report does not match the requested historical checkpoint.');
      return data;
    }
    if (priceSource === 'archive' && data?.price_source === 'opening') throw new Error('The server returned opening prices instead of archived prices. Please refresh.');
    if (priceSource !== 'opening' || data?.price_source === 'opening') return data;
    if (!data?.opening_report) throw new Error('Opening odds results are unavailable. Refresh after the report is rebuilt with opening snapshots.');
    return normalizeReport(data.opening_report);
  }
  const priceSourceLabel = (source, checkpoint) => source === 'historical' ? `Historical · ${checkpointLabel(checkpoint)}`
    : source === 'opening' ? 'Opening odds' : 'Archived odds';
  const exportSuffix = f => f.priceSource === 'historical' ? `-historical-${f.checkpoint}` : f.priceSource === 'opening' ? '-opening' : '';
  const nflAliases = { pass_yds: 'pass_yd', rush_yds: 'rush_yd', rec_yds: 'rec_yd',
    pass_comp: 'pass_cmp', pass_completions: 'pass_cmp', receptions: 'rec' };
  const canonicalNflProp = prop => String(prop).split('+').map(part => nflAliases[part] || part).join('+');
  const nflPropNames = {
    attd: 'ATTD (Anytime touchdown)', no_td: 'No touchdown (under 0.5)',
    pass_yd: 'Passing yards', pass_td: 'Passing touchdowns', pass_cmp: 'Pass completions',
    pass_att: 'Pass attempts', pass_int: 'Interceptions thrown', longest_pass: 'Longest completion',
    rush_yd: 'Rushing yards', rush_att: 'Rush attempts', rush_td: 'Rushing touchdowns', longest_rush: 'Longest rush',
    rec_yd: 'Receiving yards', rec: 'Receptions', targets: 'Receiving targets', rec_td: 'Receiving touchdowns', longest_rec: 'Longest reception',
    'pass_yd+rush_yd': 'Passing + rushing yards', 'rush_yd+rec_yd': 'Rushing + receiving yards',
    'pass_yd+rush_yd+rec_yd': 'Passing + rushing + receiving yards',
    'tackles+ast': 'Tackles + assists',
    ml: 'Moneyline', spread: 'Point spread', total: 'Game total', tt: 'Team total', team_total: 'Team total',
    home_total: 'Home team total', away_total: 'Away team total',
  };
  function nflMarketLabel(prop) {
    prop = canonicalNflProp(prop);
    const touchdowns = /^([1-9]\d*)\+td$/.exec(prop);
    if (touchdowns) return `${touchdowns[1]}+ touchdowns`;
    const tdLine = /^tds_(under|over)_(.+)$/.exec(prop);
    if (tdLine) return `${tdLine[1] === 'under' ? 'Under' : 'Over'} ${tdLine[2]} touchdowns`;
    const period = /^([12])h_(.+)$/.exec(prop) || /^([1-4])q_(.+)$/.exec(prop);
    if (period) {
      const label = nflMarketLabel(period[2]);
      return label ? `${['1st', '2nd', '3rd', '4th'][Number(period[1]) - 1]} ${prop[1] === 'h' ? 'half' : 'quarter'} · ${label}` : null;
    }
    return nflPropNames[prop] || null;
  }
  const nflMainProps = ['ml', 'spread', 'total', 'tt', 'team_total', 'away_total', 'home_total'];
  const propOrder = ['attd', 'no_td', 'pass_yd', 'pass_td', 'pass_cmp', 'pass_att', 'pass_int', 'longest_pass',
    'rush_yd', 'rush_att', 'rush_td', 'longest_rush', 'rec_yd', 'rec', 'targets', 'rec_td', 'longest_rec',
    'pass_yd+rush_yd', 'rush_yd+rec_yd', 'pass_yd+rush_yd+rec_yd', 'tackles+ast', ...nflMainProps,
    ...['1h', '2h', '1q', '2q', '3q', '4q'].flatMap(period => nflMainProps.map(prop => `${period}_${prop}`)),
    'atgs', 'sog', 'pts', 'ast', 'sv', 'saves', 'pp_pts', 'fgs', 'no_goal'];
  const nhlPropOrder = ['attd', 'atgs', 'sog', 'pts', 'ast', 'sv', 'saves', 'pp_pts', 'fgs', 'no_goal'];
  const nbaPropNames = {
    pts: 'Points', reb: 'Rebounds', oreb: 'Offensive rebounds', dreb: 'Defensive rebounds',
    ast: 'Assists', '3ptm': 'Made threes', '3pta': 'Three-point attempts',
    fgm: 'Field goals made', fga: 'Field goal attempts', ftm: 'Free throws made', fta: 'Free throw attempts',
    'pts+reb': 'Points + rebounds', 'pts+ast': 'Points + assists', 'reb+ast': 'Rebounds + assists',
    'pts+reb+ast': 'Points + rebounds + assists', stl: 'Steals', blk: 'Blocks',
    'blk+stl': 'Blocks + steals', 'stl+blk': 'Blocks + steals', to: 'Turnovers',
    dd: 'Double-double', td: 'Triple-double', ml: 'Moneyline', spread: 'Point spread',
    total: 'Game total', tt: 'Team total', team_total: 'Team total',
    home_total: 'Home team total', away_total: 'Away team total',
  };
  function nbaMarketLabel(prop) {
    const period = /^([12])h_(.+)$/.exec(prop) || /^([1-4])q_(.+)$/.exec(prop);
    if (period) {
      const label = nbaMarketLabel(period[2]);
      return label ? `${['1st', '2nd', '3rd', '4th'][Number(period[1]) - 1]} ${prop[1] === 'h' ? 'half' : 'quarter'} · ${label}` : null;
    }
    return nbaPropNames[prop] || null;
  }
  const nbaFullGameOrder = Object.keys(nbaPropNames);
  const nbaPropOrder = [...nbaFullGameOrder,
    ...['1h', '2h', '1q', '2q', '3q', '4q'].flatMap(period => nbaFullGameOrder.map(prop => `${period}_${prop}`))];
  const goalTier = prop => prop === 'atgs' ? 1 : /^[1-9]\d*\+goals$/.test(prop) ? Number.parseInt(prop, 10) : null;
  const goalMarketLabel = prop => goalTier(prop) === null ? null : `ATGS - ${goalTier(prop)}+ goals`;
  const openingTimes = ['marketopen', 'strategyopen'];
  const sampledOpen = key => openingTimes.includes(key);
  const checkpoints = {
    nhl: ['early', 't360', 't240', 't180', 't120', 't60', 't30', 't15', 't5', ...openingTimes],
    nba: ['early', 't60', 't30', 't5', ...openingTimes],
    nfl: ['t360', 't60', 't30', 't5', ...openingTimes],
    mlb: ['t360', 't240', 't180', 't120', 't60', 't30', 't5', ...openingTimes],
    ncaab: ['h10', 'h12', 'h14', 'h16', 'h18', 'h20', 'h22', 't30', 'last'],
  };
  const supportedSports = Object.keys(checkpoints);
  const historicalOnly = league => league === 'mlb' || league === 'ncaab';
  const defaultCheckpoint = league => league === 'ncaab' ? 'last' : 't5';
  const checkpointLabel = key => {
    if (key === 'marketopen') return 'Market open · sampled';
    if (key === 'strategyopen') return 'Strategy open · sampled';
    if (key === 'last') return 'Last pre-tip';
    if (key === 'early') return '10 AM ET';
    if (key?.startsWith('h')) {
      const hour = Number(key.slice(1));
      return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'} ET`;
    }
    const minutes = Number(key?.slice(1));
    return minutes >= 60 ? `${minutes / 60}h before` : `${minutes}m before`;
  };
  function checkpointFromSearch(search, league) {
    const params = new URLSearchParams(search);
    if (!params.has('historical') && !historicalOnly(league)) return null;
    return params.get('historical') || defaultCheckpoint(league);
  }
  function reportPath(league, checkpoint, part) {
    const params = new URLSearchParams({ sport: league });
    if (checkpoint != null) params.set('historical', checkpoint);
    if (part) params.set('part', part);
    return '/api/devig-results?' + params;
  }
  const sportFromSearch = search => {
    const requested = new URLSearchParams(search).get('sport');
    return supportedSports.includes(requested) ? requested : 'nhl';
  };
  const compareProps = (a, b, league = 'nhl') => {
    const order = league === 'nba' || league === 'ncaab' ? nbaPropOrder
      : league === 'mlb' ? ['hr', '2+hr', '3+hr'] : league === 'nfl' ? propOrder : nhlPropOrder;
    const tdTier = prop => prop === 'attd' ? 1 : /^[1-9]\d*\+td$/.test(prop) ? Number.parseInt(prop, 10) : null;
    const index = prop => {
      if (league === 'nfl') prop = canonicalNflProp(prop);
      if (league !== 'nba' && goalTier(prop) !== null) return order.indexOf('atgs');
      if (league === 'nfl' && (tdTier(prop) !== null || prop.startsWith('tds_over_'))) return order.indexOf('attd');
      if (league === 'nfl' && prop.startsWith('tds_under_')) return order.indexOf('no_td');
      return order.includes(prop) ? order.indexOf(prop) : order.length;
    };
    return index(a) - index(b) || (goalTier(a) || tdTier(a) || 0) - (goalTier(b) || tdTier(b) || 0) || a.localeCompare(b);
  };
  const hasKellyMetrics = cell => kellyMetrics.every(key => typeof cell[key] === 'number' && Number.isFinite(cell[key]))
    && cell.kelly_stake_units >= 0;
  function supportsKelly(report) {
    report = normalizeReport(report);
    return report?.kelly_version === 1 && report.cells.every(hasKellyMetrics) && (report.best_cells || []).every(hasKellyMetrics);
  }
  const stakingLabel = mode => mode === 'quarter-kelly' ? '¼ Kelly' : 'Flat 1u';
  function aggregate(cells, staking = 'flat') {
    const total = Object.fromEntries(metrics.map(key => [key, 0]));
    for (const cell of cells) for (const key of metrics) total[key] += number(cell[key]);
    total.settled = total.wins + total.losses + total.pushes;
    total.stake_units = total.settled;
    if (staking === 'quarter-kelly') {
      if (!cells.every(hasKellyMetrics)) throw new Error('¼ Kelly staking data is unavailable. Refresh after the report is rebuilt.');
      total.stake_units = cells.reduce((sum, cell) => sum + cell.kelly_stake_units, 0);
      total.profit_units = cells.reduce((sum, cell) => sum + cell.kelly_profit_units, 0);
    }
    total.roi = total.stake_units ? 100 * total.profit_units / total.stake_units : null;
    total.win_rate = total.wins + total.losses ? 100 * total.wins / (total.wins + total.losses) : null;
    total.average_ev = total.selected ? total.ev_sum / total.selected : null;
    return total;
  }
  function selectedBooks(value) {
    if (value == null || value === '') return null; // All real books, as separate offers.
    const books = [...new Set(String(value).split(',').map(book => book.trim().toLowerCase())
      .filter(book => /^[a-z][a-z0-9_]*$/.test(book)))];
    // Best available is a precomputed sample and must never be pooled with books.
    return books.includes('best') ? ['best'] : books.filter(book => book !== 'none');
  }
  function bookSelection(value) {
    const books = selectedBooks(value);
    return books === null ? '' : books.join(',') || 'none';
  }
  const mains = new Set(['ml', 'spread', 'total']);
  const matchesMarket = (prop, market) => !market || (market === 'mains' ? mains.has(prop) : prop === market);
  function matches(cell, filters, books) {
    return (!filters.start || cell.date >= filters.start) && (!filters.end || cell.date <= filters.end)
      && (books === null ? cell.book !== 'best' : books.includes(cell.book)) && matchesMarket(cell.prop, filters.prop);
  }
  function group(cells, keys, staking) {
    const groups = new Map();
    for (const cell of cells) {
      const key = JSON.stringify(keys.map(field => cell[field]));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(cell);
    }
    return [...groups.values()].map(rows => ({ ...Object.fromEntries(keys.map(key => [key, rows[0][key]])), ...aggregate(rows, staking) }));
  }
  function ranked(rows, minimum, profitableOnly) {
    return rows.filter(row => row.roi !== null && row.settled >= Math.max(1, number(minimum)) && (!profitableOnly || row.profit_units > 0))
      .sort((a, b) => b.roi - a.roi || b.settled - a.settled || b.profit_units - a.profit_units
        || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  function buildView(report, filters) {
    report = reportForSource(report, filters.priceSource, filters.checkpoint);
    const staking = filters.staking || 'flat';
    if (staking === 'quarter-kelly' && !supportsKelly(report)) throw new Error('¼ Kelly staking data is unavailable. Refresh after the report is rebuilt.');
    const books = selectedBooks(filters.book);
    const cells = books?.includes('best') ? reportCells(report) : report.cells;
    const scope = cells.filter(cell => matches(cell, filters, books));
    const reference = selectedReference(report, filters.reference);
    const chosen = scope.filter(cell => cell.reference === reference && cell.method === filters.method);
    const rank = rows => ranked(rows, filters.minimum ?? 10, filters.profitableOnly);
    const byProp = [...new Set(scope.map(cell => cell.prop))].sort((a, b) => compareProps(a, b, report.sport)).map(prop => {
      const rows = chosen.filter(cell => cell.prop === prop);
      const bookSamples = group(rows, ['book'], staking), bandSamples = group(rows, ['odds_band'], staking);
      return { prop, total: aggregate(rows, staking), books: rank(bookSamples), bands: rank(bandSamples), bookSamples, bandSamples };
    });
    return {
      byProp,
      total: aggregate(chosen, staking),
      strategies: rank(group(scope.filter(cell => !filters.strategyMethod || cell.method === filters.strategyMethod), ['reference', 'method'], staking)),
      books: rank(group(chosen, ['book'], staking)),
      bands: rank(group(chosen, ['odds_band'], staking)),
      markets: rank(group(chosen, ['prop'], staking)),
      days: group(chosen, ['date'], staking).sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
  const shareBookOrder = ['fd', 'dk', 'b365', 'mgm', 'cz', 'hr', 'fn', 'br', 'espn'];
  const compareShareBooks = (a, b) => {
    const order = book => shareBookOrder.includes(book) ? shareBookOrder.indexOf(book) : shareBookOrder.length;
    return order(a) - order(b) || a.localeCompare(b);
  };
  const shareBuckets = [
    { id: 'short', label: 'Short EV', description: 'Odds below +400' },
    { id: 'mid', label: 'Mid EV', description: 'Odds +400 through +1000' },
    { id: 'long', label: 'Long EV', description: 'Odds above +1000' },
  ];
  const legacyBuckets = { 'Below -200': 'short', '-200 to -101': 'short', '+100 to +199': 'short',
    '+200 to +399': 'short', '+400 to +699': 'mid', '+700 to +999': 'mid' };
  function shareBucket(cell, report) {
    const legacy = legacyBuckets[cell.odds_band];
    if (report.share_odds_version !== 1) return legacy || null;
    const bucket = cell.share_odds_bucket;
    if (!shareBuckets.some(item => item.id === bucket)) return null;
    if (legacy) return bucket === legacy ? bucket : null;
    return cell.odds_band === '+1000 and above' && ['mid', 'long'].includes(bucket) ? bucket : null;
  }
  function validBestHit(cell) {
    const hit = cell.best_hit;
    if (!hit || cell.wins <= 0 || typeof hit.player !== 'string' || (!hit.player.trim() && (typeof hit.game !== 'string' || !hit.game.trim()))
      || !validDate(hit.date) || hit.date !== cell.date || hit.prop !== cell.prop
      || typeof hit.book !== 'string' || !hit.book || hit.book === 'best'
      || (cell.book !== 'best' && hit.book !== cell.book)
      || typeof hit.odds !== 'number' || !Number.isFinite(hit.odds) || Math.abs(hit.odds) < 100
      || typeof hit.profit_units !== 'number' || !Number.isFinite(hit.profit_units) || hit.profit_units <= 0
      || typeof hit.under !== 'boolean'
      || !['number', 'string'].includes(typeof hit.line) || !Number.isFinite(Number(hit.line)) || String(hit.line).trim() === '') return null;
    return { player: hit.player.trim(), player_id: typeof hit.player_id === 'string' ? hit.player_id : '',
      date: hit.date, game: typeof hit.game === 'string' ? hit.game : '', prop: hit.prop,
      line: hit.line, under: hit.under, odds: hit.odds, profit_units: hit.profit_units, book: hit.book };
  }
  function bestHit(rows, report, bucket = 'all') {
    const wins = rows.filter(cell => cell.wins > 0);
    if (!wins.length) return { best_hit: null, hit_status: 'none' };
    if (report.best_hit_version !== 1) return { best_hit: null, hit_status: 'rebuild' };
    const hits = wins.map(cell => {
      const hit = validBestHit(cell);
      const hitBucket = hit ? hit.odds < 400 ? 'short' : hit.odds <= 1000 ? 'mid' : 'long' : null;
      const cellBucket = shareBucket(cell, report);
      const legacyLong = report.share_odds_version !== 1 && cell.odds_band === '+1000 and above' && hit?.odds >= 1000;
      return hit && (hitBucket === cellBucket || bucket === 'all' && legacyLong) ? hit : null;
    });
    if (hits.some(hit => !hit)) return { best_hit: null, hit_status: 'unavailable' };
    hits.sort((a, b) => b.profit_units - a.profit_units
      || JSON.stringify([a.date, a.player, a.book, a.prop, a.line, a.under, a.odds]).localeCompare(JSON.stringify([b.date, b.player, b.book, b.prop, b.line, b.under, b.odds])));
    return { best_hit: hits[0], hit_status: 'available' };
  }
  function shareReferencePriority(reference) {
    const books = [...new Set(reference.books || reference.id.split(';')[0].split('+'))].sort();
    const key = books.join('+');
    const preferred = ['circa', 'pn', 'circa+pn', 'kal', 'nv', 'px', 'poly', 'mb'];
    const index = preferred.indexOf(key);
    return index >= 0 ? index : books.some(book => book === 'circa' || book === 'pn') ? 8 : 9;
  }
  function buildPerformers(report, filters = {}) {
    report = reportForSource(report, filters.priceSource, filters.checkpoint);
    if (filters.staking === 'quarter-kelly' && !supportsKelly(report)) throw new Error('¼ Kelly staking data is unavailable. Refresh after the report is rebuilt.');
    const method = filters.method || 'probit', bucket = filters.bucket || 'all';
    const columns = [...report.references].sort((a, b) => shareReferencePriority(a) - shareReferencePriority(b) || a.id.localeCompare(b.id));
    const requestedBooks = selectedBooks(filters.book);
    const cells = requestedBooks?.includes('best') ? reportCells(report) : report.cells;
    const bookProps = reportFilterOptions.get(report)?.book_props;
    const books = requestedBooks ?? [...new Set(bookProps
      ? bookProps.filter(([book, prop]) => book !== 'best' && matchesMarket(prop, filters.prop)).map(([book]) => book)
      : cells.filter(cell => cell.book !== 'best' && matchesMarket(cell.prop, filters.prop)).map(cell => cell.book))].sort(compareShareBooks);
    const combinations = new Map(), ambiguous = new Set();
    for (const cell of cells.filter(cell => matches(cell, filters, requestedBooks) && cell.method === method)) {
      const cellBucket = shareBucket(cell, report), key = JSON.stringify([cell.book, cell.reference]);
      if (bucket !== 'all' && !cellBucket) {
        // Old +1000-and-above cells cannot reveal which offers were exactly
        // +1000. Never shift them into the wrong column or omit them silently.
        const affected = cell.odds_band === '+1000 and above' ? ['mid', 'long'] : shareBuckets.map(item => item.id);
        if (affected.includes(bucket)) ambiguous.add(key);
        continue;
      }
      if (bucket !== 'all' && cellBucket !== bucket) continue;
      if (!combinations.has(key)) combinations.set(key, []);
      combinations.get(key).push(cell);
    }
    return { method, bucket, columns, rows: books.map(book => ({ book, cells: columns.map(({ id: reference }) => {
      const key = JSON.stringify([book, reference]);
      if (ambiguous.has(key)) return { reference, row: null, reason: 'rebuild' };
      const rows = combinations.get(key) || [], total = aggregate(rows, filters.staking);
      if (!total.settled) return { reference, row: null, reason: 'empty' };
      if (filters.profitableOnly && total.profit_units <= 0) return { reference, row: null, reason: 'unprofitable' };
      return { reference, reason: null, row: { book, reference, method, bucket, ...total, ...bestHit(rows, report, bucket) } };
    }) })) };
  }
  function defaultStrategy(report, strategies) {
    report = normalizeReport(report);
    const pairs = new Set(strategies ? strategies.map(([reference, method]) => JSON.stringify([selectedReference(report, reference), method]))
      : reportCells(report).map(cell => JSON.stringify([cell.reference, cell.method])));
    if (pairs.has(JSON.stringify(['pn;1', 'worst']))) return { reference: 'pn;1', method: 'worst', fallback: false };
    for (const reference of report.references) for (const method of report.methods) {
      if (pairs.has(JSON.stringify([reference.id, method.id]))) return { reference: reference.id, method: method.id, fallback: true };
    }
    return { reference: report.references[0]?.id || '', method: report.methods[0]?.id || '', fallback: true };
  }
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value + 'T12:00:00Z')) && new Date(value + 'T12:00:00Z').toISOString().slice(0, 10) === value;
  function dateRange(start, end) {
    if (!validDate(start) || !validDate(end) || end < start) return [];
    const days = [];
    for (let day = Date.parse(start + 'T12:00:00Z'); day <= Date.parse(end + 'T12:00:00Z') && days.length < 3660; day += 86400000) days.push(new Date(day).toISOString().slice(0, 10));
    return days;
  }
  function availableDates(data) {
    // Source filenames identify snapshots; event dates determine actual coverage.
    const missing = new Set(data.coverage?.missing_dates || []);
    const reported = data.coverage?.event_dates;
    const dates = Array.isArray(reported) ? reported : dateRange(data.window.start, data.window.end);
    return new Set(dates.filter(date => date >= data.window.start && date <= data.window.end && !missing.has(date)));
  }
  function chartDates(data, start, end) {
    const days = dateRange(start, end), available = availableDates(data);
    return days.length > 31 ? days.filter(day => available.has(day)) : days;
  }
  function easternDate(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const part = type => parts.find(value => value.type === type).value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  }
  function offsetDate(day, offset) { return new Date(Date.parse(day + 'T12:00:00Z') + offset * 86400000).toISOString().slice(0, 10); }
  function historicalSeasons(data) {
    const calendar = data.sport === 'mlb';
    const years = new Set([...availableDates(data)].map(day =>
      Number(day.slice(0, 4)) - (!calendar && day.slice(5, 7) < '07' ? 1 : 0)));
    return [...years].sort((a, b) => b - a).map(year => [
      `season-${year}`, calendar ? String(year) : `${year}–${String(year + 1).slice(-2)}`,
    ]);
  }
  function historicalRange(preset, data) {
    const events = [...availableDates(data)].sort();
    const latest = events.at(-1) || data.window.end;
    if (preset === 'all') return { start: events[0] || data.window.start, end: latest, available: true };
    if (preset === 'published') return { ...data.window, available: true };
    if (preset === 'yesterday') return { start: latest, end: latest, available: true };
    if (preset === 'l7' || preset === 'l30') {
      const start = offsetDate(latest, preset === 'l7' ? -6 : -29);
      return { start: start < data.window.start ? data.window.start : start, end: latest, available: true };
    }
    const year = /^season-(\d{4})$/.exec(preset)?.[1];
    if (!year) return null;
    const calendar = data.sport === 'mlb';
    const start = year + (calendar ? '-01-01' : '-07-01');
    const end = calendar ? year + '-12-31' : `${Number(year) + 1}-06-30`;
    const dates = events.filter(day => day >= start && day <= end);
    return { start: dates[0] || start, end: dates.at(-1) || end, available: dates.length > 0 };
  }
  const defaultPreset = data => data.price_source === 'historical' ? 'l30' : data.sport === 'nfl' ? 'season' : 'l7';
  function presetRange(preset, data, now = new Date()) {
    if (data.price_source === 'historical') return historicalRange(preset, data);
    const today = easternDate(now), end = offsetDate(today, -1);
    // Match Analysis's July 1 season boundary, including Jan-June.
    const year = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < 7 ? 1 : 0);
    const seasonStart = `${year}-07-01`;
    const ranges = { yesterday: { start: end, end }, l7: { start: offsetDate(end, -6), end },
      season: { start: seasonStart, end }, published: { start: data.window.start, end: data.window.end } };
    const range = ranges[preset];
    if (!range) return null;
    if (preset === 'season') {
      // Keep SZN usable while publication lags, without borrowing another season.
      const start = range.start < data.window.start ? data.window.start : range.start;
      const end = range.end > data.window.end ? data.window.end : range.end;
      if (start <= end) return { start, end, available: true,
        ...(start !== range.start || end !== range.end ? { partial: true } : {}) };
    }
    return { ...range, available: range.start <= range.end && range.start >= data.window.start && range.end <= data.window.end };
  }
  function configDescription(c = {}, sport = 'nhl', priceSource = 'archive') {
    const ev = c.max_ev == null ? `EV ≥ ${c.min_ev ?? 0}%; no upper limit`
      : `EV from ${c.min_ev ?? 0}% to ${c.max_ev}%`;
    const oneSided = c.one_sided === 'site' ? 'missing opposite prices use the site’s 7% assumed vig'
      : c.one_sided === 'exclude' ? 'excluded' : 'see report notes';
    if (priceSource === 'historical') {
      const rule = c.one_sided === 'exclude' ? 'One-sided reference prices are excluded.'
        : c.one_sided === 'site' && Number.isFinite(c.assumed_vig)
          ? `One-sided references use up to ${Number((100 * c.assumed_vig).toFixed(2))}% assumed margin.`
          : 'See the report notes for how one-sided prices are handled.';
      return `Historical ${sport.toUpperCase()} offers with estimated ${ev}. ${rule}`;
    }
    return `${priceSource === 'opening' ? 'Opening' : 'Archived'} ${sport.toUpperCase()} offers with estimated ${ev}. Recorded exchange liquidity minimum: $${c.min_liquidity ?? 50}. `
      + `One-sided reference prices: ${oneSided}. `
      + `Fees: ${typeof c.fee_policy === 'string' ? c.fee_policy : 'exchange fee estimates are included where supported; see the report notes below'}.`;
  }
  function validateReport(data, expectedSport, nested = false, deduplicate = true) {
    data = deduplicate ? normalizeReport(data) : decodeReport(data);
    if (data?.version !== 1 || !supportedSports.includes(data.sport)
      || (data.price_source !== undefined && !['archive', 'opening', 'historical'].includes(data.price_source))
      || (data.price_source === 'historical'
        ? !checkpoints[data.sport].includes(data.checkpoint) || nested || data.opening_report !== undefined
        : historicalOnly(data.sport) || data.checkpoint !== undefined)
      || !validDate(data.window?.start) || !validDate(data.window?.end)
      || data.window.start > data.window.end || !Array.isArray(data.cells)
      || (data.best_cells !== undefined && !Array.isArray(data.best_cells))
      || !Array.isArray(data.references) || !Array.isArray(data.methods)) throw new Error('The published report format is not supported. Refresh after the next report is published.');
    if (expectedSport && data.sport !== expectedSport) throw new Error(`The server returned a different sport. Refresh to load the ${expectedSport.toUpperCase()} report.`);
    if ((data.best_cells || []).some(cell => cell?.book !== 'best')) throw new Error('The published report contains invalid best-available result rows. Please refresh after it is rebuilt.');
    // Each date repeats across thousands of books, strategies and lines.
    let lastDate = null;
    for (const rows of [data.cells, data.best_cells || []]) for (const cell of rows) {
      if (!cell || !cell.date || (cell.date !== lastDate && !validDate(cell.date)) || cell.date < data.window.start || cell.date > data.window.end
        || ['book', 'prop', 'reference', 'method', 'odds_band'].some(key => typeof cell[key] !== 'string')
        || metrics.some(key => typeof cell[key] !== 'number' || !Number.isFinite(cell[key]))
        || (data.kelly_version === 1 && !hasKellyMetrics(cell))
        || ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded'].some(key => cell[key] < 0)) throw new Error('The published report contains invalid result rows. Please refresh after it is rebuilt.');
      lastDate = cell.date;
    }
    if (data.opening_report !== undefined) {
      if (nested || data.price_source === 'opening' || !data.opening_report || typeof data.opening_report !== 'object') throw new Error('The published opening report is invalid. Please refresh after it is rebuilt.');
      const opening = validateReport(data.opening_report, data.sport, true, deduplicate);
      if (opening.price_source !== 'opening' || opening.window.start !== data.window.start || opening.window.end !== data.window.end) throw new Error('The published opening report has a different source or date window. Please refresh after it is rebuilt.');
    }
    return data;
  }
  async function resolveReport(data, { expectedSport, fetchPart, signal, priceSource, checkpoint, start, end, metadataOnly = false, mainsOnly = false, onProgress } = {}) {
    const checkAbort = () => {
      if (signal?.aborted) {
        const error = new Error('The results request was cancelled.');
        error.name = 'AbortError';
        throw error;
      }
    };
    checkAbort();
    if (data?.version !== 3) {
      const report = validateReport(data, expectedSport);
      if (priceSource !== undefined || checkpoint != null) reportForSource(report, priceSource, checkpoint);
      return report;
    }
    const invalid = () => { throw new Error('The published report has invalid result parts. Please refresh after it is rebuilt.'); };
    if (data.report_encoding !== 'chunked-indexed-v1' || !supportedSports.includes(data.sport)
      || (expectedSport && data.sport !== expectedSport) || !data.report || data.report.version !== 1
      || data.report.sport !== data.sport || !Array.isArray(data.parts) || typeof fetchPart !== 'function') invalid();
    // Validate publication counts/metadata before normalizing references; aliases
    // can be split across parts and must collapse only after assembly.
    const shell = validateReport(data.report, data.sport, false, false);
    const baseSource = shell.price_source || 'archive';
    if (baseSource === 'historical' || priceSource === 'historical' || checkpoint != null) {
      reportForSource(shell, priceSource, checkpoint);
      if (data.range_index_version !== 1 || !data.filter_options?.historical
        || Object.keys(data.filter_options).some(key => key !== 'historical')) invalid();
    }
    const shells = { [baseSource]: shell };
    if (shell.opening_report !== undefined) shells.opening = shell.opening_report;
    const scoped = priceSource !== undefined || start !== undefined || end !== undefined;
    const source = priceSource || baseSource;
    if (scoped && (!Object.hasOwn(shells, source) || (start !== undefined && !validDate(start))
      || (end !== undefined && !validDate(end)) || (start && end && start > end))) invalid();
    if (data.range_index_version !== undefined && data.range_index_version !== 1) invalid();
    if (data.filter_options !== undefined) {
      if (!data.filter_options || typeof data.filter_options !== 'object' || Array.isArray(data.filter_options)) invalid();
      for (const source of Object.keys(shells)) {
        const choices = data.filter_options[source];
        if (!choices || !['books', 'props'].every(key => Array.isArray(choices[key])
          && choices[key].every(value => typeof value === 'string'))) invalid();
        for (const key of ['strategies', 'book_props']) {
          if (choices[key] !== undefined && (!Array.isArray(choices[key]) || choices[key].some(pair => !Array.isArray(pair)
            || pair.length !== 2 || pair.some(value => typeof value !== 'string')))) invalid();
        }
      }
    }
    for (const source of Object.values(shells)) {
      if (source.version !== 1 || source.cells.length || (source.best_cells || []).length) invalid();
    }
    // Object-key order is not part of the JSON metadata contract.
    const stable = value => value && typeof value === 'object'
      ? Array.isArray(value) ? value.map(stable)
        : Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
      : value;
    const metadata = report => {
      const { cells, best_cells, opening_report, ...rest } = report;
      return JSON.stringify(stable(rest));
    };
    const expectedMetadata = Object.fromEntries(Object.entries(shells).map(([source, report]) => [source, metadata(report)]));
    for (const part of data.parts) {
      if (!part || !Object.hasOwn(shells, part.source)
        || typeof part.digest !== 'string' || !/^[a-f0-9]{64}$/.test(part.digest)
        || part.dataset !== `devig_results_${data.sport}_part_${part.digest}`
        || !['cells', 'best_cells'].every(key => Number.isSafeInteger(part[key]) && part[key] >= 0)
        || !Number.isSafeInteger(part.raw_bytes) || part.raw_bytes <= 0 || part.raw_bytes > 128 * 1024 * 1024
        || !Number.isSafeInteger(part.gzip_bytes) || part.gzip_bytes <= 0 || part.gzip_bytes > 16 * 1024 * 1024
        || (part.best_cells && shells[part.source].best_cells === undefined)) invalid();
      if (data.range_index_version === 1 && (!validDate(part.start) || !validDate(part.end)
        || part.start > part.end || part.start < shell.window.start || part.end > shell.window.end)) invalid();
    }
    const parts = metadataOnly ? [] : scoped ? data.parts.filter(part => part.source === source && (data.range_index_version !== 1
      || ((!start || part.end >= start) && (!end || part.start <= end)))) : data.parts;
    const decoded = new Array(parts.length);
    let cursor = 0, completed = 0, failed = false;
    const worker = async () => {
      while (!failed && cursor < parts.length) {
        const index = cursor++, descriptor = parts[index];
        try {
          checkAbort();
          const part = await fetchPart(descriptor);
          checkAbort();
          if (!part || part.version !== 2 || part.cell_encoding !== 'indexed-v1' || part.opening_report !== undefined) invalid();
          const report = validateReport(part, data.sport, false, false);
          if ((report.price_source || 'archive') !== descriptor.source
            || metadata(report) !== expectedMetadata[descriptor.source]
            || report.cells.length !== descriptor.cells || (report.best_cells || []).length !== descriptor.best_cells) invalid();
          if (data.range_index_version === 1 && [report.cells, report.best_cells || []]
            .some(rows => rows.some(cell => cell.date < descriptor.start || cell.date > descriptor.end))) invalid();
          // Validate the complete part first. A multi-year mains query can discard
          // player props here instead of keeping millions of unused rows in memory.
          if (mainsOnly) {
            const isMain = cell => mains.has(cell.prop);
            decoded[index] = { cells: report.cells.filter(isMain), best_cells: report.best_cells?.filter(isMain) };
          } else decoded[index] = report;
          onProgress?.(++completed, parts.length);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
    checkAbort();
    const assembled = Object.fromEntries(Object.entries(shells).map(([source, report]) => [source, {
      ...report, cells: [], ...(report.best_cells !== undefined ? { best_cells: [] } : {}),
    }]));
    // Requests finish independently, but sums and tie-breaks retain publication order.
    for (let index = 0; index < decoded.length; index++) {
      const destination = assembled[parts[index].source];
      for (const row of decoded[index].cells) destination.cells.push(row);
      for (const row of decoded[index].best_cells || []) destination.best_cells.push(row);
    }
    if (shell.opening_report !== undefined) assembled[baseSource].opening_report = assembled.opening;
    const result = validateReport(assembled[baseSource], data.sport);
    for (const source of Object.keys(shells)) {
      if (data.filter_options?.[source]) reportFilterOptions.set(reportForSource(result, source), data.filter_options[source]);
    }
    return result;
  }
  function csvField(value) {
    let text = String(value ?? '');
    // Keep spreadsheet programs from executing arbitrary string dimensions.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  function exportCSV(view, filters) {
    const headings = ['section', 'segment', 'reference', 'method', 'start', 'end', 'book_filter', 'market_filter', 'selected', 'settled', 'wins', 'losses', 'pushes', 'pending', 'ungraded', 'net_units', 'roi_percent', 'prop', 'staking', 'settled_stake_units', 'price_source', 'win_rate_percent', 'average_ev_percent', 'strategy_method_filter'];
    const line = (section, segment, row) => [section, segment, row.reference ?? filters.reference, row.method ?? filters.method,
      filters.start, filters.end, filters.book || 'all', filters.prop || 'all', row.selected, row.settled, row.wins, row.losses,
      row.pushes, row.pending, row.ungraded, row.profit_units, row.roi, row.prop || '', filters.staking || 'flat', row.stake_units, filters.priceSource || 'archive', row.win_rate, row.average_ev, filters.strategyMethod || 'all'];
    const rows = [headings, line('summary', 'selected strategy', view.total)];
    for (const [section, key, data] of [['strategies', 'reference', view.strategies],
      ['markets', 'prop', view.markets], ['days', 'date', view.days]]) {
      for (const row of data) rows.push(line(section, row[key], row));
    }
    for (const { prop, books, bands } of view.byProp) {
      for (const row of books) rows.push(line('books', row.book, { ...row, prop }));
      for (const row of bands) rows.push(line('odds_ranges', row.odds_band, { ...row, prop }));
    }
    if (filters.priceSource === 'historical') {
      headings.push('checkpoint');
      for (const row of rows.slice(1)) row.push(filters.checkpoint);
    }
    return rows.map(row => row.map(csvField).join(',')).join('\r\n') + '\r\n';
  }
  const api = { aggregate, buildView, buildPerformers, shareBuckets, defaultStrategy, dateRange, availableDates, chartDates, easternDate, presetRange, historicalSeasons, sportFromSearch, checkpointFromSearch, reportPath, configDescription, goalMarketLabel, nflMarketLabel, nbaMarketLabel, normalizeReport, validateReport, resolveReport, exportCSV, supportsKelly, reportForSource };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DevigResults = api;
  if (typeof document === 'undefined') return;

  PAGE = 'devig-results';
  let sport = sportFromSearch(location.search);
  let checkpoint = checkpointFromSearch(location.search, sport);
  SPORT = sport;
  const localPreview = IS_LOCALHOST && new URLSearchParams(location.search).get('preview') === '1';
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const count = value => number(value).toLocaleString('en-US');
  const signed = (value, suffix = '') => value === null ? '-' : `${value > 0 ? '+' : ''}${number(value).toFixed(2)}${suffix}`;
  const percent = value => value === null ? '-' : signed(value, '%');
  const rate = value => value === null ? '-' : `${number(value).toFixed(1)}%`;
  const record = row => `${count(row.wins)}–${count(row.losses)}–${count(row.pushes)}`;
  const tone = value => value > 0 ? 'dv-positive' : value < 0 ? 'dv-negative' : '';
  const bookNames = { best: 'Best available', pn: 'Pinnacle', circa: 'Circa', dk: 'DraftKings', fd: 'FanDuel', nv: 'Novig', px: 'ProphetX', kal: 'Kalshi',
    poly: 'Polymarket', hr: 'Hard Rock', br: 'BetRivers', kambi: 'Kambi', b365: 'bet365', espn: 'theScore Bet', cz: 'Caesars',
    mgm: 'BetMGM', fn: 'Fanatics', bv: 'Bovada', bol: 'BetOnline', re: 'ReBet', fl: 'Fliff', mb: 'Matchbook' };
  const bookName = book => bookNames[book] || String(book).toUpperCase();
  function bookSelectionName(value, allLabel = 'All books') {
    const books = selectedBooks(value);
    return books === null ? allLabel : books.length ? books.map(bookName).join(' + ') : 'No books selected';
  }
  const logoBooks = new Set(Object.keys(bookNames).filter(book => book !== 'best'));
  function bookLogo(book) {
    const key = { kambi: 'parx', hr_az: 'hr', hr_oh: 'hr' }[book] || book;
    if (!logoBooks.has(book) && !['hr_az', 'hr_oh'].includes(book)) return '';
    return `<img class="dv-book-logo" src="logos/${key}.png" width="16" height="16" alt="" title="${esc(bookName(book))}">`;
  }
  const bookIdentity = (book, label = bookName(book)) => `<span class="dv-identity">${bookLogo(book)}<span>${esc(label)}</span></span>`;
  const shareBookNames = { best: 'Best available', fd: 'FD', dk: 'DK', b365: 'bet365', mgm: 'MGM', cz: 'Caesars', hr: 'HR',
    fn: 'Fanatics', br: 'BetRivers', espn: 'theScore', pn: 'Pinnacle', circa: 'Circa', nv: 'Novig', px: 'ProphetX',
    kal: 'Kalshi', poly: 'Polymarket', bv: 'Bovada', bol: 'BetOnline', re: 'ReBet', fl: 'Fliff', mb: 'Matchbook' };
  const shareBookName = book => shareBookNames[book] || bookName(book);
  const sharePlayerName = name => name === name.toLowerCase() ? name.split(' ').map(word => {
    if (['aj', 'cj', 'dj', 'dk', 'jj', 'pj', 'tj', 'ii', 'iii', 'iv', 'vi'].includes(word)) return word.toUpperCase();
    return word.replace(/(^|[-'])[a-z]/g, letter => letter.toUpperCase()).replace(/^Mc([a-z])/, (_, letter) => 'Mc' + letter.toUpperCase());
  }).join(' ') : name;
  const propNames = { attd: 'ATTD (Anytime touchdown)', no_td: 'No touchdown (under 0.5)', ftd: 'First touchdown', '2+td': '2+ touchdowns', '3+td': '3+ touchdowns', pass_yds: 'Passing yards', rush_yds: 'Rushing yards', rec_yds: 'Receiving yards', rec: 'Receptions', pass_td: 'Passing touchdowns', atgs: 'ATGS (Anytime goalscorer)', no_goal: 'No goal (under 0.5)', fgs: 'First goal', '2+goals': '2+ goals', '3+goals': '3+ goals', sog: 'Shots on goal', saves: 'Goalie saves', sv: 'Goalie saves', pts: 'Points',
    ast: 'Assists', goals: 'Goals', assists: 'Assists', points: 'Points', ml: 'Moneyline', spread: 'Puck line', total: 'Game total', tt: 'Team total',
    blocks: 'Blocked shots', bs: 'Blocked shots', hits: 'Hits', 'sog+bs': 'Shots + blocks', home_total: 'Home team total', away_total: 'Away team total', pp_pts: 'Power-play points' };
  const propName = prop => {
    if (prop === 'mains') return 'Main lines';
    if (sport === 'nba' || sport === 'ncaab') return nbaMarketLabel(prop) || String(prop).replaceAll('_', ' ');
    if (sport === 'mlb') return ({ ml: 'Moneyline', spread: 'Run line', total: 'Game total', hr: 'Home run', '2+hr': '2+ home runs', '3+hr': '3+ home runs' })[prop] || String(prop).replaceAll('_', ' ');
    if (sport === 'nfl' && nflMarketLabel(prop)) return nflMarketLabel(prop);
    if (goalMarketLabel(prop)) return goalMarketLabel(prop);
    if (prop.startsWith('goals_under_')) return `Under ${prop.slice('goals_under_'.length)} goals`;
    const period = /^([123])p_(.+)$/.exec(prop);
    return period ? `P${period[1]} · ${propName(period[2])}` : propNames[prop] || String(prop).replaceAll('_', ' ');
  };
  const dayFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const historicalDayFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const dayLabel = day => (checkpoint ? historicalDayFormat : dayFormat).format(new Date(day + 'T12:00:00Z'));
  const timestamp = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET' : 'Time unavailable';
  let report = null, view = null, requestVersion = 0, controller = null, pending = null;
  let publishedReport = null, priceSource = checkpoint ? 'historical' : 'archive', priceSourcePreference = 'archive';
  const savedFilters = new Map();
  let archivePreset = 'published';
  const capturedAvailability = new Map();
  const filterGroup = () => checkpoint ? 'historical' : 'standard';
  let explicitOpening = false;
  let publishedManifest = null, loadedScope = null, activeScopeKey = null;
  const mainsScope = f => f.checkpoint === 't30' && (f.prop === 'mains' || mains.has(f.prop));
  const scopeKey = f => JSON.stringify([f.priceSource, f.checkpoint, f.start, f.end, mainsScope(f)]);
  const scopeCovers = f => loadedScope && loadedScope.priceSource === f.priceSource
    && (!loadedScope.mainsOnly || mainsScope(f))
    && loadedScope.checkpoint === f.checkpoint && f.start >= loadedScope.start && f.end <= loadedScope.end;
  const sourceOptions = () => publishedManifest?.filter_options?.[priceSource];
  try { if (localStorage.getItem('devig_results_price_source') === 'opening') priceSourcePreference = 'opening'; } catch (_) {}
  let staking = 'flat', stakingPreference = 'flat';
  try { if (localStorage.getItem('devig_results_staking') === 'quarter-kelly') stakingPreference = 'quarter-kelly'; } catch (_) {}
  const referenceName = id => { const reference = report?.references.find(item => item.id === id); return reference?.books?.length === 1 ? bookName(reference.books[0]) : reference?.name || id; };
  function referenceLogos(id) {
    const reference = report?.references.find(item => item.id === id);
    const books = reference?.books?.length ? reference.books : String(id).split(';')[0].split('+');
    return `<span class="dv-book-logos">${[...new Set(books)].map(bookLogo).join('')}</span>`;
  }
  const referenceIdentity = (id, label = referenceName(id)) => `<span class="dv-identity">${referenceLogos(id)}<span>${esc(label)}</span></span>`;
  const methodName = id => report?.methods.find(item => item.id === id)?.name || id;
  let performersModel = null, performersRevision = 0, performersPage = 0, performersDevigPage = 0, performersFilterKey = '';
  let performersBackdropPressed = false;
  const performerReferenceName = reference => {
    const books = reference.books || [];
    if (books.length === 1) return bookName(books[0]);
    if (books.length === 2 && books.includes('circa') && books.includes('pn') && reference.id.split(';')[1] === '1+1') return 'Circa + Pinnacle';
    return reference.name || reference.id;
  };
  function closePerformers() {
    performersBackdropPressed = false;
    performersRevision++;
    performersModel = null;
    performersPage = 0; performersDevigPage = 0; performersFilterKey = '';
    if ($('performers-dialog').open) $('performers-dialog').close();
    $('performers-rows').replaceChildren();
    $('performers-head').replaceChildren();
    for (const id of ['performers-subtitle', 'performers-period', 'performers-generated', 'performers-scope', 'performers-criteria', 'performers-status', 'performers-footnotes', 'performers-page', 'performers-description']) $(id).textContent = '';
    $('performers-copy').disabled = $('performers-download').disabled = true;
    $('performers-prev').disabled = $('performers-next').disabled = true;
    $('performers-devigs-prev').disabled = $('performers-devigs-next').disabled = true;
    $('performers-devigs-page').textContent = '';
  }
  function renderPerformers() {
    if (!report || filterError(filters())) { closePerformers(); return; }
    performersRevision++;
    const f = { ...filters(), method: $('performers-method').value || 'probit', bucket: $('performers-range').value || 'all' };
    const filterKey = JSON.stringify([f.start, f.end, f.book, f.prop, f.profitableOnly, f.method, f.bucket, f.staking, f.priceSource, f.checkpoint]);
    if (filterKey !== performersFilterKey) { performersPage = 0; performersDevigPage = 0; }
    performersFilterKey = filterKey;
    const matrix = buildPerformers(report, f), groups = matrix.rows, requested = $('performers-limit').value;
    const requestedColumns = Number($('performers-columns').value);
    const devigsPerPage = [4, 8, 12].includes(requestedColumns) ? requestedColumns : 8;
    const devigPageCount = Math.max(1, Math.ceil(matrix.columns.length / devigsPerPage));
    performersDevigPage = Math.max(0, Math.min(performersDevigPage, devigPageCount - 1));
    const columns = matrix.columns.slice(performersDevigPage * devigsPerPage, (performersDevigPage + 1) * devigsPerPage);
    const pageSize = [1, 3, 6].includes(Number(requested)) ? Number(requested) : Math.max(1, groups.length);
    const pageCount = Math.max(1, Math.ceil(groups.length / pageSize));
    performersPage = Math.max(0, Math.min(performersPage, pageCount - 1));
    const pageGroups = groups.slice(performersPage * pageSize, (performersPage + 1) * pageSize);
    const prettyDate = day => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
    const windowName = $('date-preset').selectedOptions[0]?.textContent || 'Custom dates';
    const range = shareBuckets.find(item => item.id === f.bucket);
    const rangeLabel = range ? `${range.label} · ${range.description}` : 'All odds';
    const devigPageLabel = `Devigs ${matrix.columns.length ? performersDevigPage * devigsPerPage + 1 : 0}–${Math.min((performersDevigPage + 1) * devigsPerPage, matrix.columns.length)} of ${matrix.columns.length}`;
    const hitLabels = row => {
      const hit = row.best_hit;
      if (!hit) return { hitLabel: { rebuild: 'Rebuild report for best hits', none: 'No settled wins', unavailable: 'Best hit unavailable' }[row.hit_status] || 'Best hit unavailable', hitDetail: '' };
      const odds = `${hit.odds > 0 ? '+' : ''}${hit.odds}`;
      const market = hit.prop.replace(/^(?:[123]p|[12]h|[1-4]q)_/, '');
      const lineLabel = market === 'ml' ? '' : market === 'spread'
        ? ` ${Number(hit.line) > 0 ? '+' : ''}${hit.line}` : ` ${hit.under ? 'u' : 'o'}${hit.line}`;
      return { hitLabel: `${hit.player ? sharePlayerName(hit.player) : hit.game} ${odds}`, hitDetail: `${propName(hit.prop).replace(/ \(.*\)$/, '')}${lineLabel} · ${dayLabel(hit.date)}${row.book === 'best' ? ` · ${shareBookName(hit.book)}` : ''}` };
    };
    performersModel = {
      sport, method: f.method, bucket: f.bucket, staking: f.staking, priceSource: f.priceSource, title: 'Devig performance', subtitle: `${sport.toUpperCase()} · ${f.prop ? propName(f.prop) : 'All markets'} · ${windowName}`,
      period: (f.start === f.end ? prettyDate(f.start) : `${prettyDate(f.start)} – ${prettyDate(f.end)}`) + ' · ET',
      scope: `${bookSelectionName(f.book, 'All betting books')} · ${devigPageLabel}`,
      description: `${methodName(f.method)} · ${rangeLabel} · ${stakingLabel(f.staking)} · ${priceSourceLabel(f.priceSource, f.checkpoint)}`,
      criteria: `${groups.length ? `Books ${performersPage * pageSize + 1}–${Math.min((performersPage + 1) * pageSize, groups.length)} of ${groups.length}` : 'No books in this market'}${f.profitableOnly ? ' · Profitable only' : ''}`,
      generated: `Updated ${timestamp(report.generated_at)}`,
      pageNumber: performersPage + 1, pageCount, devigPageNumber: performersDevigPage + 1,
      pageLabel: `Book page ${performersPage + 1} of ${pageCount} · Devig page ${performersDevigPage + 1} of ${devigPageCount}`,
      columns: columns.map(column => ({ id: column.id, label: performerReferenceName(column) })),
      footnotes: [
        ...(f.priceSource === 'historical' ? [checkpointNote(f.checkpoint)] : []),
        ...(f.priceSource === 'opening' ? ['Opening odds: first saved checkpoint after four sportsbooks quote a selection, not necessarily the first line posted. Missing opening prices are excluded.'] : []),
        f.staking === 'quarter-kelly' ? 'Historical replay · ¼ Kelly · Fixed 100u bankroll; 1u = 1%; no compounding. Modeled fees included.'
          : 'Historical replay · Flat 1u · 1u risk per settled offer · Modeled fees included.',
        'Each cell uses the selected method and odds range for that betting book and devig.',
        'Pending / ungraded offers are excluded from ROI. W–L–P includes pushes.',
        ...(f.staking === 'quarter-kelly' ? ['ROI = net profit / settled stake. Stakes rounded to 0.01u per offer. Best hit ranks the return on 1u.'] : []),
        'Strategies can overlap and are not a combined betting record. Past results do not establish a future edge.',
      ],
      rows: pageGroups.map(group => ({ book: group.book, bookLabel: shareBookName(group.book), bookName: bookName(group.book),
        cells: columns.map(column => {
          const cell = group.cells.find(item => item.reference === column.id), row = cell.row;
          return { reference: column.id,
          emptyLabel: cell.reason === 'rebuild' ? 'Rebuild report' : '-',
          emptyDetail: cell.reason === 'rebuild' ? 'Rebuild report to separate +1000 from higher odds.'
            : cell.reason === 'unprofitable' ? 'Not profitable in this selection.' : 'No settled offers in this selection.',
          entry: row ? { ...row, referenceLabel: performerReferenceName(column), methodLabel: methodName(row.method),
            recordLabel: `${count(row.wins)}–${count(row.losses)}–${count(row.pushes)}`,
            profit: row.profit_units, profitLabel: signed(row.profit_units, 'u'), roiLabel: percent(row.roi),
            unresolvedLabel: `${count(row.pending + row.ungraded)} unresolved`, ...hitLabels(row) } : null,
        }; }),
      })),
    };
    for (const [id, key] of [['subtitle', 'subtitle'], ['period', 'period'], ['generated', 'generated'], ['scope', 'scope'], ['criteria', 'criteria'], ['description', 'description']]) $('performers-' + id).textContent = performersModel[key];
    $('performers-page').textContent = `Books: page ${performersPage + 1} of ${pageCount}`;
    $('performers-books-pagination').hidden = pageCount <= 1;
    $('performers-devigs-page').textContent = devigPageLabel;
    $('performers-devigs-prev').disabled = performersDevigPage === 0;
    $('performers-devigs-next').disabled = performersDevigPage >= devigPageCount - 1;
    $('performers-prev').disabled = performersPage === 0;
    $('performers-next').disabled = performersPage >= pageCount - 1;
    $('performers-card').style.setProperty('--dv-share-min-width', `${Math.max(760, 142 + columns.length * 132)}px`);
    $('performers-head').innerHTML = '<th scope="col">Betting book</th>' + performersModel.columns.map(column => `<th scope="col" data-reference="${esc(column.id)}">${referenceIdentity(column.id, column.label)}</th>`).join('');
    $('performers-rows').innerHTML = performersModel.rows.map(group => `<tr data-book="${esc(group.book)}"><th scope="row"><strong>${bookIdentity(group.book, group.bookLabel)}</strong>${group.bookName !== group.bookLabel ? `<small>${esc(group.bookName)}</small>` : ''}</th>${group.cells.map(cell => {
      const row = cell.entry;
      return `<td data-reference="${esc(cell.reference)}">${row ? `<div class="dv-share-leader" data-reference="${esc(row.reference)}" data-method="${esc(row.method)}"><div class="dv-share-financials"><b class="${tone(row.profit)}">${esc(row.profitLabel)}</b><span class="${tone(row.roi)}">${esc(row.roiLabel)} ROI</span></div><small>${esc(row.recordLabel)} · ${count(row.settled)} settled</small><div class="dv-share-hit" title="${esc(row.hitDetail)}">Best hit: ${esc(row.hitLabel)}</div></div>`
        : `<p class="dv-share-missing" title="${esc(cell.emptyDetail)}">${esc(cell.emptyLabel)}</p>`}</td>`;
    }).join('')}</tr>`).join('') || `<tr><td colspan="${columns.length + 1}" class="dv-share-empty">No betting books have archived offers for this market.</td></tr>`;
    $('performers-footnotes').replaceChildren(...performersModel.footnotes.map(text => { const li = document.createElement('li'); li.textContent = text; return li; }));
    $('performers-status').textContent = '';
    $('performers-copy').disabled = $('performers-download').disabled = !performersModel.rows.some(row => row.cells.some(cell => cell.entry));
  }
  function downloadPerformers(blob, filename) {
    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
    anchor.href = url; anchor.download = filename; document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function exportPerformers(copy) {
    if (!performersModel?.rows.some(row => row.cells.some(cell => cell.entry)) || !report || !$('performers-dialog').open) return;
    const revision = performersRevision, model = performersModel, f = filters();
    const current = () => revision === performersRevision && report && $('performers-dialog').open;
    $('performers-copy').disabled = $('performers-download').disabled = true;
    $('performers-status').textContent = 'Preparing image…';
    try {
      const canvas = root.DevigResultsShare.drawCard(model);
      const blob = await new Promise((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Image unavailable')), 'image/png'));
      if (!current()) return;
      const filename = `${model.sport}-devigs-${model.method}-${model.bucket}-${f.start}-${f.end}${exportSuffix(f)}${f.staking === 'quarter-kelly' ? '-quarter-kelly' : ''}-books-${model.pageNumber}-devigs-${model.devigPageNumber}.png`;
      if (copy) {
        try {
          if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('Clipboard unavailable');
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          if (current()) $('performers-status').textContent = 'Image copied. Paste it into your post.';
        } catch (_) {
          if (!current()) return;
          downloadPerformers(blob, filename);
          $('performers-status').textContent = 'Clipboard unavailable; PNG downloaded.';
        }
      } else {
        downloadPerformers(blob, filename);
        $('performers-status').textContent = 'PNG downloaded.';
      }
    } catch (_) {
      if (current()) $('performers-status').textContent = 'Could not create the image. Try again or screenshot the table.';
    } finally {
      if (current()) $('performers-copy').disabled = $('performers-download').disabled = false;
    }
  }
  function notice(id, text) { $(id).textContent = text; $(id).hidden = !text; }
  function filters() {
    return { start: $('date-start').value, end: $('date-end').value, preset: $('date-preset').value, checkpoint, book: $('book-filter').value, prop: $('market-filter').value,
      reference: $('reference-filter').value, method: $('method-filter').value, strategyMethod: $('strategy-method-filter').value, staking, priceSource,
      minimum: Math.max(1, Math.floor(number($('min-settled').value))), profitableOnly: $('profitable-only').checked };
  }
  function renderStaking() {
    const available = report && supportsKelly(report), kelly = staking === 'quarter-kelly';
    $('staking-flat').setAttribute('aria-pressed', String(!kelly));
    $('staking-kelly').setAttribute('aria-pressed', String(kelly));
    $('staking-kelly').disabled = !available;
    $('staking-note').textContent = !report ? '' : !available
      ? 'Flat 1u · ¼ Kelly will be available when this report is updated with staking data.'
      : kelly ? '¼ Kelly · Fixed 100u bankroll; 1u = 1%. Stakes rounded to 0.01u per offer; no compounding.'
        : 'Flat 1u · 1 unit risked per offer.';
    $('staking-mode-label').textContent = stakingLabel(staking);
    $('summary-profit-note').textContent = kelly ? '¼ Kelly · fixed 100u bankroll' : '1 unit risked per offer';
    $('staking-methodology').textContent = (kelly
      ? '¼ Kelly sizes each archived offer using its devig probability and payout after modeled fees, against a fixed 100u bankroll (1u = 1%). Stakes are rounded to 0.01u per offer, with no compounding. Zero-sized offers remain in the record but add no stake or profit. '
      : 'Flat 1u risks one unit on each qualifying offer. ')
      + 'ROI is net profit divided by total stake on settled offers, including pushes. Pending and ungraded offers contribute neither stake nor profit. The summary and breakdowns use exactly one reference and method.';
  }
  function options(id, entries, placeholder, preferred, missingLabel) {
    const select = $(id), previous = preferred ?? select.value;
    select.replaceChildren();
    if (placeholder) select.add(new Option(placeholder, ''));
    for (const [value, label] of entries) select.add(new Option(label, value));
    if (previous && missingLabel && ![...select.options].some(option => option.value === previous)) select.add(new Option(`${missingLabel} (no offers)`, previous));
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  }
  function setBookFilter(value) {
    const select = $('book-filter'), selection = bookSelection(value);
    if (![...select.options].some(option => option.value === selection)) select.add(new Option(bookSelectionName(selection), selection));
    select.value = selection;
    syncBookFilter();
  }
  function syncBookFilter() {
    const value = $('book-filter').value, books = selectedBooks(value), label = bookSelectionName(value);
    $('book-filter-value').textContent = books?.length > 1 ? `${books.length} books` : label;
    $('book-filter-button').title = label;
    $('book-filter-logos').innerHTML = (books || []).slice(0, 3).map(bookLogo).join('');
    $('book-filter-options').querySelectorAll('input').forEach(input => { input.checked = books === null || books.includes(input.value); });
    $('book-filter-menu').querySelectorAll('[data-book-mode]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.bookMode === value));
    });
  }
  function populateBookFilter(books, preferred) {
    const value = bookSelection(preferred ?? $('book-filter').value);
    options('book-filter', books.map(book => [book, bookName(book)]), 'All books · separate offers', value, bookSelectionName(value));
    const available = new Set(books), chosen = selectedBooks(value) || [];
    const entries = [...new Set([...books, ...chosen])].filter(book => book !== 'best').sort((a, b) => bookName(a).localeCompare(bookName(b)));
    $('book-filter-options').innerHTML = entries.map(book => `<label class="dv-book-option"><input type="checkbox" value="${esc(book)}">${bookLogo(book)}<span>${esc(bookName(book))}${available.has(book) ? '' : ' (no offers)'}</span></label>`).join('');
    setBookFilter(value);
  }
  function closeBookMenu(focus = false) {
    $('book-filter-menu').hidden = true;
    $('book-filter-button').setAttribute('aria-expanded', 'false');
    if (focus) $('book-filter-button').focus();
  }
  function positionBookMenu() {
    const menu = $('book-filter-menu');
    if (menu.hidden) return;
    menu.style.left = '0px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(12 - rect.left, Math.min(0, innerWidth - 12 - rect.right))}px`;
  }
  function resetFilters(book = '') {
    if (!report) return;
    const strategy = defaultStrategy(report, sourceOptions()?.strategies);
    $('date-start').value = report.window.start;
    $('date-end').value = report.window.end;
    $('date-preset').value = checkpoint ? 'all' : 'published';
    const initialPreset = defaultPreset(report);
    const initialRange = presetRange(initialPreset, report);
    if (initialRange.available) {
      $('date-preset').value = initialPreset;
      $('date-start').value = initialRange.start;
      $('date-end').value = initialRange.end;
    }
    setBookFilter(book);
    $('market-filter').value = '';
    $('reference-filter').value = strategy.reference;
    $('method-filter').value = strategy.method;
    $('strategy-method-filter').value = '';
    $('min-settled').value = '10';
    $('profitable-only').checked = false;
    $('strategy-note').textContent = strategy.fallback ? 'Pinnacle / Worst-case unavailable; using the first available strategy.' : 'Default: Pinnacle / Worst-case';
    render();
  }
  function applyDatePreset() {
    if (!report) return;
    const range = presetRange($('date-preset').value, report);
    if (range) { $('date-start').value = range.start; $('date-end').value = range.end; }
    render();
  }
  function filterError(f) {
    if (f.preset.startsWith('season-') && !presetRange(f.preset, report)?.available) return 'This checkpoint has no results for the selected season. Choose another season or checkpoint.';
    if ($('date-preset').value === 'season' && !presetRange('season', report).available) return 'No published results are available for the current season yet.';
    if (!validDate(f.start) || !validDate(f.end) || f.start > f.end) return 'Choose a valid date range with From on or before Through.';
    if (f.start < report.window.start || f.end > report.window.end) return `The requested dates (${f.start} through ${f.end}) are not fully available. The published ${sport.toUpperCase()} report covers ${report.window.start} through ${report.window.end}. Choose ${checkpoint || priceSource === 'opening' ? 'All-time' : 'Published window'} or dates inside that window.`;
    if (!$('min-settled').checkValidity()) return 'Minimum settled must be a whole number from 1 to 1,000,000.';
    return '';
  }
  function tableEmpty(id, columns) {
    const message = id === 'strategy-rows'
      ? 'No strategies meet these filters. Try another method, lower the minimum sample, or turn off “Profitable only”.'
      : 'No groups meet these filters. Lower the minimum sample or turn off “Profitable only” to explore more results.';
    $(id).innerHTML = `<tr><td colspan="${columns}" class="dv-table-empty">${message}</td></tr>`;
  }
  function renderRanks(id, rows, dimension, label) {
    if (!rows.length) return tableEmpty(id, 7);
    $(id).innerHTML = rows.map(row => `<tr><td>${esc(label(row[dimension]))}</td>${rankMetrics(row)}</tr>`).join('');
  }
  function rankMetrics(row) {
    return `<td>${count(row.settled)}</td><td>${record(row)}</td><td class="${tone(row.profit_units)}">${signed(row.profit_units)}u</td><td class="${tone(row.roi)}">${percent(row.roi)}</td><td>${percent(row.average_ev)}</td><td>${count(row.pending)} / ${count(row.ungraded)}</td>`;
  }
  function renderPropRanks(id, dimension, label, f) {
    if (!view.byProp.length) return tableEmpty(id, 7);
    const isBook = dimension === 'book', kind = isBook ? 'books' : 'odds ranges';
    $(id).innerHTML = view.byProp.map(group => {
      const rows = isBook ? group.books : group.bands;
      const samples = isBook ? group.bookSamples : group.bandSamples;
      const smaller = ranked(samples, 1, f.profitableOnly).filter(row => row.settled < f.minimum);
      const total = group.total;
      const heading = `<tr class="dv-prop-group" data-prop="${esc(group.prop)}"><th colspan="7" scope="rowgroup"><button type="button" data-prop-filter="${esc(group.prop)}" title="Filter all results to ${esc(propName(group.prop))}">${esc(propName(group.prop))}</button><small>${count(total.settled)} settled offers · ${count(total.pending)} pending / ${count(total.ungraded)} ungraded</small></th></tr>`;
      const rankedRows = rows.map(row => `<tr data-prop="${esc(group.prop)}" data-segment="${esc(row[dimension])}"><td>${isBook ? bookIdentity(row.book) : esc(label(row[dimension]))}</td>${rankMetrics(row)}</tr>`).join('');
      const empty = rows.length ? '' : `<tr><td colspan="7" class="dv-table-empty">${!total.selected ? 'No qualifying offers for this reference and method.' : !total.settled ? 'No settled offers yet.' : `No ${f.profitableOnly ? 'profitable ' : ''}${kind} reach ${count(f.minimum)} settled offers for this prop.`}</td></tr>`;
      const more = smaller.length ? `<tr class="dv-small-samples"><td colspan="7">${count(smaller.length)} ${kind} have fewer than ${count(f.minimum)} settled offers. <button type="button" data-small-samples="${esc(group.prop)}">View smaller samples</button></td></tr>` : '';
      return heading + rankedRows + empty + more;
    }).join('');
  }
  function coverageDates() { return availableDates(report); }
  function renderDaily(f) {
    const days = chartDates(report, f.start, f.end), available = coverageDates(), results = new Map(view.days.map(day => [day.date, day]));
    const condensed = dateRange(f.start, f.end).length > 31;
    $('daily-caption').hidden = !condensed;
    $('daily-caption').textContent = condensed ? 'Long windows show every date with archived event data, including dates with no qualifying offers. See coverage for dates without event data.' : '';
    const maximum = Math.max(1, ...view.days.map(day => Math.abs(day.profit_units)));
    $('daily-chart').innerHTML = days.map(date => {
      const day = results.get(date), profit = day?.profit_units || 0, missing = !available.has(date);
      const label = missing ? 'No event data' : !day?.settled ? 'No settled offers' : signed(profit) + 'u';
      const description = `${dayLabel(date)}: ${label}${day?.settled ? `; ${count(day.settled)} settled offers` : ''}`;
      return `<div class="dv-day ${missing ? 'is-missing' : ''}" role="listitem" aria-label="${esc(description)}"><span>${esc(dayLabel(date))}</span><div class="dv-bar-track" aria-hidden="true"><span class="dv-bar ${profit < 0 ? 'is-negative' : ''}" style="width:${Math.abs(profit) / maximum * 49}%"></span></div><span class="${tone(profit)}">${esc(label)}</span></div>`;
    }).join('');
  }
  function renderCoverage(f) {
    const days = dateRange(f.start, f.end), available = coverageDates(), missing = days.filter(date => !available.has(date));
    const covered = days.length - missing.length, coverage = report.coverage || {};
    $('coverage-badge').textContent = `${covered} / ${days.length} days`;
    const opening = priceSource === 'opening', offers = checkpoint ? 'historical snapshots' : opening ? 'saved opening snapshots' : 'archived event offers';
    $('coverage-summary').textContent = covered ? `${covered} of ${days.length} calendar dates have ${offers}.` : `No ${offers} are available for these calendar dates.`;
    $('coverage-days').innerHTML = days.map(date => `<span class="dv-coverage-day ${available.has(date) ? '' : 'is-missing'}" title="${esc(date)}: ${available.has(date) ? 'Event data available' : 'Event data missing'}"><i aria-hidden="true"></i><span>${esc(dayLabel(date))}</span><span class="sr-only">${available.has(date) ? 'Event data available' : 'Event data missing'}</span></span>`).join('');
    if (!checkpoint) $('coverage-caution').textContent = missing.length ? `Dates without ${opening ? 'saved opening snapshots' : 'archived offers'} (including off days): ${missing.map(dayLabel).join(', ')}. Missing data is not a zero-profit result.` : 'Event-date coverage does not guarantee every market or book was captured.';
    if (opening) $('coverage-caution').textContent += ' Results only include captured opening prices; earlier history and missing books are not filled from later odds.';
    if (checkpoint) {
      $('coverage-caution').textContent = 'Dates without snapshots include off days. The set of available games, markets and books varies by checkpoint.';
      $('coverage-latest').textContent = `Latest event in this report · ${[...available].sort().at(-1) || 'Unavailable'} · ET`;
      return;
    }
    $('coverage-latest').textContent = opening
      ? (coverage.first_opening_capture ? `Opening captures in this report: ${timestamp(coverage.first_opening_capture)}${coverage.last_opening_capture && coverage.last_opening_capture !== coverage.first_opening_capture ? ` through ${timestamp(coverage.last_opening_capture)}` : ''}.` : 'No opening captures are available in this report.')
      : (coverage.latest_archive_date ? `Latest archive: ${coverage.latest_archive_date}. Dates use Eastern time.` : 'No latest archive date was reported. Dates use Eastern time.');
  }
  function render() {
    if (!report) return;
    const requested = filters(), requestedError = filterError(requested);
    if (priceSource === 'archive') archivePreset = requested.preset;
    if (!requestedError && publishedManifest && !scopeCovers(requested)) {
      if (loadedScope?.priceSource !== requested.priceSource || (loadedScope?.mainsOnly && !mainsScope(requested))) clearResults();
      else closePerformers();
      $('export').disabled = $('best-performers').disabled = true;
      notice('request-status', 'Loading results for the selected dates and prices…');
      if (activeScopeKey !== scopeKey(requested)) refresh(true, requested);
      return;
    }
    if (pending && activeScopeKey && activeScopeKey !== scopeKey(requested)) {
      requestVersion++;
      controller?.abort(); pending = null; controller = null; activeScopeKey = null;
      $('refresh').disabled = false;
      $('report-content').setAttribute('aria-busy', 'false');
      notice('request-status', '');
    }
    renderStaking();
    syncBookFilter();
    const url = new URL(location.href), selected = $('book-filter').value;
    if (selected) url.searchParams.set('book', selected); else url.searchParams.delete('book');
    if (url.href !== location.href) history.replaceState(null, '', url);
    const f = filters(), error = filterError(f);
    const season = $('date-preset').value === 'season' ? presetRange('season', report) : null;
    notice('filter-status', error || (season?.partial
      ? `Showing available SZN results: ${f.start} through ${f.end}. The report does not cover the full season to date.` : ''));
    $('export').disabled = Boolean(error);
    $('best-performers').disabled = Boolean(error);
    if (error) {
      clearResults();
      $('empty-state').hidden = false;
      $('empty-message').textContent = error;
      return;
    }
    view = buildView(report, f);
    const total = view.total;
    $('selected-strategy').innerHTML = `${referenceIdentity(f.reference)} / ${esc(methodName(f.method))}`;
    $('reference-filter-logos').innerHTML = referenceLogos(f.reference);
    $('selection-caption').textContent = `${dayLabel(f.start)}–${dayLabel(f.end)} · ${bookSelectionName(f.book)} · ${f.prop ? propName(f.prop) : 'All markets'} · ${priceSourceLabel(f.priceSource, f.checkpoint)}`;
    $('summary-roi').textContent = percent(total.roi);
    $('summary-roi').className = tone(total.roi);
    $('summary-profit').textContent = signed(total.profit_units, 'u');
    $('summary-profit').className = tone(total.profit_units);
    $('summary-roi-note').textContent = `Net profit / ${total.stake_units.toFixed(2)}u risked`;
    $('summary-settled').textContent = count(total.settled);
    $('summary-record').textContent = `${count(total.wins)} W · ${count(total.losses)} L · ${count(total.pushes)} P`;
    $('summary-unresolved').textContent = `${count(total.pending)} / ${count(total.ungraded)}`;
    $('summary-stake').textContent = `${total.stake_units.toFixed(2)}u`;
    $('summary-win-rate').textContent = rate(total.win_rate);
    $('summary-ev-note').textContent = `Avg. EV ${percent(total.average_ev)} · all qualifying offers`;
    $('offer-note').textContent = f.book === 'best' ? `${count(total.selected)} qualifying saved lines/sides, each counted once at the best payout after fees. Match reference, method, dates and book when comparing with Analysis.`
      : f.book ? `${count(total.selected)} qualifying offers at ${bookSelectionName(f.book)} for this strategy.${selectedBooks(f.book).length > 1 ? ' The same bet at different books counts as separate offers.' : ''} Match reference, method, dates and book when comparing with Analysis.`
      : `${count(total.selected)} qualifying offers. The same bet at different books is an alternative offer, not a unique-bet portfolio. Books can qualify different selections.`;
    if (priceSource === 'opening') $('offer-note').textContent = `${count(total.selected)} qualifying opening offers. Both betting and reference prices use saved opening checkpoints. Books can have different selections; opening results are a separate sample from archived-odds results.`;
    if (checkpoint) $('offer-note').textContent = `${count(total.selected)} qualifying historical offers. ${f.book === 'best' ? 'Each line and side counts once at the best available price.' : 'Offers at different books count separately.'} Coverage varies by checkpoint.`;
    $('book-ranking-title').textContent = f.book === 'best' ? 'Best available by prop' : 'Best betting books by prop';
    $('book-ranking-caption').textContent = f.book === 'best' ? 'One highest net payout per saved line/side, after fees.'
      : 'Each prop is ranked separately. Qualifying selections differ by book.';
    $('empty-state').hidden = total.selected > 0;
    $('empty-message').textContent = priceSource === 'opening'
      ? `No qualifying opening offers for ${referenceName(f.reference)} / ${methodName(f.method)} match these filters. Opening references must be available in the saved checkpoints. Try another reference, method, date or betting book, or switch to Archived odds. Check opening coverage below.`
      : 'Try another date, market, betting book or strategy. Check coverage below for missing archives.';
    $('export').disabled = false;
    renderDaily(f);
    renderCoverage(f);
    $('strategy-count').textContent = `${count(view.strategies.length)} strategies`;
    if (!view.strategies.length) tableEmpty('strategy-rows', 10);
    else $('strategy-rows').innerHTML = view.strategies.map((row, index) => {
      const selected = row.reference === f.reference && row.method === f.method;
      return `<tr class="${selected ? 'is-selected' : ''}" data-reference="${esc(row.reference)}" data-method="${esc(row.method)}"><td><button type="button" class="dv-strategy-button" data-index="${index}" aria-pressed="${selected}" aria-label="Analyze ${esc(referenceName(row.reference))} / ${esc(methodName(row.method))}">${referenceIdentity(row.reference)}</button></td><td><span class="dv-method-tag">${esc(methodName(row.method))}</span></td><td>${count(row.settled)}</td><td>${record(row)}</td><td>${rate(row.win_rate)}</td><td>${row.stake_units.toFixed(2)}u</td><td class="${tone(row.profit_units)}">${signed(row.profit_units)}u</td><td class="${tone(row.roi)}">${percent(row.roi)}</td><td>${percent(row.average_ev)}</td><td>${count(row.pending)} / ${count(row.ungraded)}</td></tr>`;
    }).join('');
    renderPropRanks('odds-rows', 'odds_band', value => value, f);
    renderPropRanks('book-rows', 'book', bookName, f);
    renderRanks('market-rows', view.markets, 'prop', propName);
    if ($('performers-dialog').open) renderPerformers();
  }
  function renderMethodology() {
    const c = report.config || {}, coverage = report.coverage || {};
    $('config-note').textContent = configDescription(c, sport, priceSource);
    $('price-source-methodology').textContent = priceSource === 'opening'
      ? 'Opening results use each selection’s first saved checkpoint after four sportsbooks quoted it, with independently captured sides. Opposite-side opening quotes are used only when captured no later than the selected side; otherwise the one-sided devig policy applies. No later reference quotes, betting prices or liquidity are substituted. These are captured opening prices, not guaranteed sportsbook launch prices. Select Archived odds when comparing this page with Analysis.'
      : 'To compare counts with Analysis, match reference, method, dates and book. Best available counts each saved line/side once at the highest payout after fees. All books counts offers separately at each book.';
    if (checkpoint) $('price-source-methodology').textContent = checkpointNote(checkpoint) + (sampledOpen(checkpoint)
      ? ' Each line and side is evaluated separately. Prices come from one snapshot and must be at most 60 minutes old. Best available uses the first eligible snapshot for each reference. Sportsbooks may have posted earlier.'
      : ' Each report uses one historical checkpoint. Changes across checkpoints can reflect which markets and books were available, as well as price movement.');
    $('coverage-totals').textContent = `Full published window: ${count(coverage.raw_rows)} raw rows; ${count(coverage.valid_rows)} valid; ${count(coverage.graded_rows)} graded; ${count(coverage.unresolved_rows)} unresolved. Counts describe source rows, not sums across strategies.`;
    $('report-notes').replaceChildren(...(report.notes || []).map(note => { const li = document.createElement('li'); li.textContent = note; return li; }));
    const reasons = [['Archive', coverage.reasons || {}], ['Grading', coverage.grading_reasons || {}]];
    $('coverage-reasons').replaceChildren(...reasons.flatMap(([source, entries]) => Object.entries(entries).sort((a, b) => number(b[1]) - number(a[1])).map(([key, value]) => {
      const li = document.createElement('li'); li.textContent = `${source} · ${key.replaceAll('_', ' ')}: ${count(value)}`; return li;
    })));
    $('coverage-files').innerHTML = (coverage.files || []).map(file => `<tr><td>${esc(file.date)}</td><td>${esc(file.feed)}</td><td>${count(file.rows)}</td></tr>`).join('')
      || '<tr><td colspan="3" class="dv-table-empty">No archived files in the report window.</td></tr>';
  }
  function checkpointNote(key) {
    if (key === 'marketopen') return 'Market open · First historical sample with at least four sportsbooks on the same line and side. Later books are excluded.';
    if (key === 'strategyopen') return 'Strategy open · First historical sample with at least four sportsbooks, including the betting book and every devig book. Prices freeze before EV is checked.';
    if (key === 'last') return 'Last pre-tip snapshot on the two-hour grid from 10 AM to 10 PM ET. Actual time before tip varies by game.';
    if (key === 'early' || key.startsWith('h')) return `Historical prices at or before ${checkpointLabel(key)} on each event date. Only pregame snapshots are included.`;
    const mins = Number(key.slice(1));
    const lead = mins < 60 ? `${mins} minutes` : mins === 60 ? '1 hour' : `${mins / 60} hours`;
    return `The cutoff is ${lead} before the scheduled start. Snapshots may be earlier.`;
  }
  function sourceControls() {
    const opening = priceSource === 'opening' || sampledOpen(checkpoint);
    document.body.classList.toggle('dv-historical', !!checkpoint);
    $('price-source').value = opening ? 'opening' : priceSource;
    $('price-source').querySelector('option[value="archive"]').disabled = historicalOnly(sport);
    $('price-source').querySelector('option[value="opening"]').disabled = !checkpoints[sport].includes('strategyopen');
    $('checkpoint-control').hidden = !opening && !checkpoint;
    if (opening) {
      const choices = openingTimes.map(key => [key, checkpointLabel(key)]);
      if (!historicalOnly(sport) && capturedAvailability.get(sport) !== false) choices.unshift(['captured', 'Market open · captured']);
      options('checkpoint-filter', choices, null, checkpoint || 'captured');
    } else if (checkpoint) {
      const valid = checkpoints[sport].includes(checkpoint);
      options('checkpoint-filter', checkpoints[sport].filter(key => !sampledOpen(key)).map(key =>
        [key, key === 't30' ? '30m before · main lines' : checkpointLabel(key)]), valid ? null : 'Choose time', valid ? checkpoint : '');
      if (!valid) $('checkpoint-filter').options[0].disabled = true;
    }
  }
  function acceptReport(data, nextSource, previous = report ? filters() : savedFilters.get(filterGroup())) {
    const next = validateReport(data, sport);
    const active = reportForSource(next, nextSource, checkpoint);
    publishedReport = next;
    priceSource = nextSource;
    report = active;
    staking = supportsKelly(report) ? stakingPreference : 'flat';
    sourceControls();
    $('price-source-note').textContent = checkpoint ? checkpointNote(checkpoint) : priceSource === 'opening'
      ? 'Opening odds · First saved checkpoint after four sportsbooks quote a selection, not necessarily its first posted line. Only captured opening prices are included.'
      : !publishedReport.opening_report ? 'Archived odds · Captured opens are unavailable for this report. Choose Opening odds for sampled history.'
        : 'Archived odds · Latest saved daily prices for each selection. Select Opening odds to replay the captured opening prices.';
    if (checkpoint === 't30' && report.window.start < '2021-01-01') {
      $('price-source-note').textContent += ' All-time includes main lines back to 2020. Coverage varies by market and book.';
    } else if (checkpoint && checkpoint !== 't30' && !sampledOpen(checkpoint)) {
      $('price-source-note').textContent += ' For main lines back to 2020, choose 30m before and All-time.';
    }
    $('report-content').hidden = false;
    $('report-content').setAttribute('aria-busy', 'false');
    $('report-window').textContent = `${dayLabel(report.window.start)}–${dayLabel(report.window.end)} · ${report.window.days || dateRange(report.window.start, report.window.end).length} days · ET`;
    $('generated').textContent = `Published ${timestamp(report.generated_at)}`;
    for (const id of ['date-start', 'date-end']) { $(id).min = report.window.start; $(id).max = report.window.end; }
    const presets = checkpoint
      ? [['yesterday', 'Latest event day'], ['l7', 'Latest 7 days'], ['l30', 'Latest 30 days'], ['all', 'All-time'], ...historicalSeasons(report)]
      : [['yesterday', 'Yesterday'], ['l7', 'L7'], ['season', 'SZN'], ...(priceSource === 'opening'
        ? [['published', 'All-time · captured']]
        : [['all', 'All-time · 30m before'], ['published', 'Published window']])];
    options('date-preset', [...presets, ['custom', 'Custom dates']],
      null, previous?.preset, 'Selected season');
    const choices = sourceOptions(), cells = choices ? [] : reportCells(report);
    const books = [...new Set(choices?.books || cells.map(cell => cell.book))].sort((a, b) => a === 'best' ? -1 : b === 'best' ? 1 : a.localeCompare(b));
    populateBookFilter(books, previous?.book ?? new URLSearchParams(location.search).get('book') ?? '');
    const props = [...new Set([...(sport === 'nfl' && !checkpoint ? ['attd'] : []), ...(choices?.props || cells.map(cell => cell.prop))])].sort((a, b) => compareProps(a, b, sport));
    if (props.some(prop => mains.has(prop)) && !props.includes('mains')) props.unshift('mains');
    options('market-filter', props.map(prop => [prop, propName(prop)]), 'All markets', previous?.prop, previous?.prop ? propName(previous.prop) : null);
    const previousReference = selectedReference(report, previous?.reference);
    options('reference-filter', report.references.map(item => [item.id, referenceName(item.id)]), null, previousReference, previousReference ? referenceName(previousReference) : null);
    options('method-filter', report.methods.map(item => [item.id, item.name]), null, previous?.method, previous?.method ? methodName(previous.method) : null);
    options('strategy-method-filter', report.methods.map(item => [item.id, item.name]), 'All methods', previous?.strategyMethod || '', previous?.strategyMethod ? methodName(previous.strategyMethod) : null);
    const shareMethod = previous ? $('performers-method').value || 'probit' : 'probit';
    const shareMethods = report.methods.map(item => [item.id, item.name]);
    for (const id of new Set(['probit', shareMethod])) {
      if (!shareMethods.some(item => item[0] === id)) shareMethods.push([id, `${id === 'probit' ? 'Probit' : id} (not in report)`]);
    }
    options('performers-method', shareMethods, null, shareMethod);
    if (!previous) $('performers-range').value = 'all';
    renderMethodology();
    if (!previous) resetFilters($('book-filter').value);
    else {
      // Retain custom dates exactly; a narrower replacement report must not silently clip them.
      $('date-start').value = previous.start;
      $('date-end').value = previous.end;
      $('min-settled').value = previous.minimum;
      $('profitable-only').checked = previous.profitableOnly;
      applyDatePreset();
    }
  }
  function clearResults() {
    view = null;
    closePerformers();
    $('best-performers').disabled = true;
    for (const id of ['summary-roi', 'summary-profit', 'summary-settled', 'summary-unresolved', 'summary-stake', 'summary-win-rate']) { $(id).textContent = '-'; $(id).className = ''; }
    for (const id of ['strategy-rows', 'odds-rows', 'book-rows', 'market-rows', 'daily-chart', 'coverage-days']) $(id).replaceChildren();
    for (const id of ['selected-strategy', 'selection-caption', 'strategy-count', 'coverage-badge', 'coverage-summary', 'coverage-caution', 'coverage-latest', 'offer-note', 'summary-record', 'summary-ev-note', 'reference-filter-logos', 'book-filter-logos']) $(id).textContent = '';
    $('daily-caption').textContent = '';
    $('daily-caption').hidden = true;
    $('summary-roi-note').textContent = 'Net profit / settled stake';
    $('export').disabled = true;
  }
  function clearReport() {
    closeBookMenu();
    report = null;
    publishedReport = null;
    publishedManifest = null; loadedScope = null; activeScopeKey = null;
    priceSource = checkpoint ? 'historical' : explicitOpening ? 'opening' : 'archive';
    $('price-source-note').textContent = '';
    staking = 'flat';
    renderStaking();
    clearResults();
    $('report-content').hidden = true;
    $('report-content').setAttribute('aria-busy', 'false');
    for (const id of ['coverage-files', 'coverage-reasons', 'report-notes']) $(id).replaceChildren();
    for (const id of ['coverage-totals', 'config-note', 'strategy-note']) $(id).textContent = '';
    for (const id of ['book-filter', 'market-filter', 'reference-filter', 'method-filter']) $(id).replaceChildren();
    $('date-start').value = '';
    $('date-end').value = '';
    $('date-preset').value = 'published';
    notice('filter-status', '');
  }
  function refresh(reuseManifest = false, requestedFilters = null) {
    if (checkpoint && !checkpoints[sport].includes(checkpoint)) {
      notice('request-status', `That historical checkpoint is unavailable for ${sport.toUpperCase()}. Choose another time.`);
      $('generated').textContent = 'Report unavailable';
      $('report-content').setAttribute('aria-busy', 'false');
      return;
    }
    reuseManifest = reuseManifest === true && !!publishedManifest;
    if (pending && !reuseManifest) return pending;
    if (reuseManifest) {
      requestVersion++; controller?.abort(); pending = null;
    }
    const version = requestVersion;
    const requestedSport = sport;
    const requestedCheckpoint = checkpoint;
    const endpoint = (part) => (localPreview ? '' : API_BASE) + reportPath(requestedSport, requestedCheckpoint, part);
    controller = new AbortController();
    const activeController = controller;
    const timeout = setTimeout(() => activeController.abort(), 120000);
    $('refresh').disabled = true;
    $('report-content').setAttribute('aria-busy', 'true');
    pending = (async () => {
      try {
        let raw = publishedManifest;
        if (!reuseManifest) {
          const response = await fetch(endpoint(), { cache: 'no-cache', signal: activeController.signal });
          if (version !== requestVersion) return;
          if (!response.ok && requestedCheckpoint) throw new Error(`Historical ${requestedSport.toUpperCase()} results for ${checkpointLabel(requestedCheckpoint)} are unavailable. Choose another checkpoint or refresh later.`);
          if (response.status === 404 || response.status === 503) throw new Error(`No ${requestedSport.toUpperCase()} devig report has been published yet. Results appear after the archived report is built.`);
          if (!response.ok) throw new Error('Unable to load the published results. Please try again.');
          raw = await response.json();
        }
        if (version !== requestVersion) return;
        const previous = requestedFilters || (report ? filters() : savedFilters.get(filterGroup()));
        const shell = raw?.version === 3 ? validateReport(raw.report, requestedSport) : validateReport(raw, requestedSport);
        if (requestedCheckpoint && raw?.version !== 3) throw new Error('The historical results index is unavailable. Choose another checkpoint or refresh later.');
        if (!requestedCheckpoint && shell.price_source === 'historical') throw new Error('The server returned historical prices for a different source. Please refresh.');
        if (!requestedCheckpoint) capturedAvailability.set(requestedSport, !!shell.opening_report);
        if (explicitOpening && !shell.opening_report) throw new Error('Captured opens are unavailable. Choose a sampled opening or select Archived odds.');
        const selectedSource = requestedCheckpoint ? 'historical'
          : (explicitOpening || priceSourcePreference === 'opening') && shell.opening_report ? 'opening' : 'archive';
        reportForSource(shell, selectedSource, requestedCheckpoint);
        const preset = presetRange(previous?.preset || defaultPreset(shell), shell);
        const range = previous ? preset || previous : preset.available ? preset : shell.window;
        const selection = { priceSource: selectedSource, checkpoint: requestedCheckpoint, prop: previous?.prop, start: range.start, end: range.end };
        // Keep invalid/custom dates visible for the normal filter error; never
        // silently clip them or substitute a different season's results.
        const validRange = validDate(selection.start) && validDate(selection.end) && selection.start <= selection.end
          && selection.start >= shell.window.start && selection.end <= shell.window.end;
        const scope = raw.version === 3 ? { priceSource: selectedSource, checkpoint: requestedCheckpoint, mainsOnly: mainsScope(selection),
          ...(validRange ? { start: selection.start, end: selection.end } : { metadataOnly: true }) } : {};
        activeScopeKey = scopeKey(selection);
        const data = await resolveReport(raw, {
          ...scope,
          expectedSport: requestedSport, signal: activeController.signal,
          onProgress: (done, total) => {
            if (version === requestVersion && total > 8 && requestedCheckpoint) {
              notice('request-status', `Loading historical results · ${done} of ${total} parts`);
            }
          },
          fetchPart: async part => {
            const response = await fetch(endpoint(part.dataset), {
              cache: 'force-cache', signal: activeController.signal,
            });
            if (!response.ok) {
              const error = new Error('Unable to load all published results. Please refresh to try again.');
              error.status = response.status;
              throw error;
            }
            return response.json();
          },
        });
        if (version !== requestVersion) return;
        publishedManifest = raw.version === 3 ? raw : null;
        loadedScope = raw.version === 3 && validRange ? { priceSource: selectedSource, checkpoint: requestedCheckpoint, mainsOnly: scope.mainsOnly,
          ...(raw.range_index_version === 1 ? { start: selection.start, end: selection.end } : shell.window) } : null;
        acceptReport(data, selectedSource);
        if (version === requestVersion) notice('request-status', '');
      } catch (error) {
        if (version !== requestVersion) return;
        const message = error.name === 'AbortError' ? 'The request timed out. Please refresh to try again.' : error.message;
        notice('request-status', report && view ? `Showing the previously loaded report. ${message}` : message);
        if (!report) $('generated').textContent = 'Report unavailable';
      } finally {
        clearTimeout(timeout);
        if (version === requestVersion) { pending = null; controller = null; activeScopeKey = null; $('refresh').disabled = false; $('report-content').setAttribute('aria-busy', 'false'); }
      }
    })();
    return pending;
  }
  function setSession(session) {
    // Public reports and in-progress exports are independent of account state.
    ACCESS_TOKEN = session?.access_token || '';
    $('account-link').textContent = ACCESS_TOKEN ? 'My account' : 'Sign in';
  }
  function sportHeading() {
    SPORT = sport;
    $('sport-filter').value = sport;
    $('sport-label').textContent = sport.toUpperCase();
    const goalLinesNote = $('goal-lines-note');
    if (goalLinesNote) goalLinesNote.hidden = sport !== 'nhl';
    const nflMarketsNote = $('nfl-markets-note');
    if (nflMarketsNote) nflMarketsNote.hidden = sport !== 'nfl';
    const nbaMarketsNote = $('nba-markets-note');
    if (nbaMarketsNote) nbaMarketsNote.hidden = sport !== 'nba';
    $('page-title').textContent = `${sport.toUpperCase()} devig results`;
    document.title = `${sport.toUpperCase()} devig results | +EV Sharps`;
    $('report-window').textContent = checkpoint ? 'Historical odds · ET' : sport === 'nfl' ? 'Current season · ET' : 'Last 7 complete days · ET';
    sourceControls();
  }
  function setDataset(next, nextCheckpoint, opening = false) {
    if (!supportedSports.includes(next)) return;
    if (next !== sport) {
      savedFilters.clear();
      // Keep a multi-season comparison at the same cutoff across leagues.
      if (report && checkpoint === 't30' && $('date-preset').value === 'all' && checkpoints[next].includes('t30')) {
        const previous = filters();
        nextCheckpoint = 't30';
        savedFilters.set('historical', { ...previous, prop: mainsScope(previous) ? previous.prop : '' });
      }
    } else if (report) savedFilters.set(filterGroup(), filters());
    requestVersion++;
    controller?.abort();
    controller = null;
    pending = null;
    sport = next;
    checkpoint = nextCheckpoint;
    explicitOpening = opening;
    clearReport();
    notice('request-status', '');
    $('generated').textContent = 'Loading published results…';
    $('refresh').disabled = false;
    const url = new URL(location.href); url.searchParams.set('sport', sport);
    if (checkpoint) url.searchParams.set('historical', checkpoint); else url.searchParams.delete('historical');
    history.replaceState(null, '', url);
    sportHeading();
    refresh();
  }
  sportHeading();
  $('sport-filter').addEventListener('change', () => {
    const next = $('sport-filter').value;
    if (sampledOpen(checkpoint) && checkpoints[next]?.includes(checkpoint)) return setDataset(next, checkpoint);
    if (priceSource === 'opening' && next === 'mlb') return setDataset(next, 'strategyopen');
    setDataset(next, checkpoint || historicalOnly(next) ? defaultCheckpoint(next) : null);
  });
  $('checkpoint-filter').addEventListener('change', () => {
    const next = $('checkpoint-filter').value;
    if (next === 'captured') return setDataset(sport, null, true);
    setDataset(sport, next);
  });
  window.addEventListener('popstate', () => {
    const next = sportFromSearch(location.search);
    const time = checkpointFromSearch(location.search, next);
    if (next !== sport || time !== checkpoint) setDataset(next, time);
    else { setBookFilter(new URLSearchParams(location.search).get('book') || ''); render(); }
  });
  $('book-filter-button').addEventListener('click', () => {
    if (!$('book-filter-menu').hidden) { closeBookMenu(); return; }
    $('book-filter-menu').hidden = false;
    $('book-filter-button').setAttribute('aria-expanded', 'true');
    positionBookMenu();
  });
  $('book-filter-options').addEventListener('change', event => {
    const input = event.target.closest('input[type="checkbox"]');
    if (!input) return;
    const previous = selectedBooks($('book-filter').value);
    const books = previous === null || previous.includes('best') ? [input.value]
      : input.checked ? [...previous, input.value] : previous.filter(book => book !== input.value);
    setBookFilter(books.join(',') || 'none');
    render();
  });
  $('book-filter-menu').addEventListener('click', event => {
    const mode = event.target.closest('[data-book-mode]');
    if (mode) { setBookFilter(mode.dataset.bookMode); render(); }
  });
  document.addEventListener('click', event => { if (!event.target.closest('.dv-book-filter')) closeBookMenu(); });
  document.addEventListener('focusin', event => { if (!event.target.closest('.dv-book-filter')) closeBookMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('book-filter-menu').hidden) { event.preventDefault(); closeBookMenu(true); }
  });
  window.addEventListener('resize', positionBookMenu);
  $('best-performers').addEventListener('click', () => {
    if (!report || filterError(filters())) return;
    renderPerformers();
    $('performers-dialog').showModal();
  });
  $('performers-limit').addEventListener('change', () => { performersPage = 0; renderPerformers(); });
  $('performers-columns').addEventListener('change', () => { performersDevigPage = 0; renderPerformers(); });
  $('performers-prev').addEventListener('click', () => { performersPage--; renderPerformers(); });
  $('performers-next').addEventListener('click', () => { performersPage++; renderPerformers(); });
  $('performers-devigs-prev').addEventListener('click', () => { performersDevigPage--; renderPerformers(); });
  $('performers-devigs-next').addEventListener('click', () => { performersDevigPage++; renderPerformers(); });
  for (const id of ['performers-method', 'performers-range']) $(id).addEventListener('change', renderPerformers);
  $('performers-close').addEventListener('click', closePerformers);
  $('performers-dialog').addEventListener('cancel', event => { event.preventDefault(); closePerformers(); });
  const outsidePerformers = event => {
    const dialog = $('performers-dialog'), rect = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
  };
  $('performers-dialog').addEventListener('pointerdown', event => { performersBackdropPressed = event.button === 0 && outsidePerformers(event); });
  $('performers-dialog').addEventListener('pointercancel', () => { performersBackdropPressed = false; });
  $('performers-dialog').addEventListener('click', event => {
    const dismiss = performersBackdropPressed && outsidePerformers(event);
    performersBackdropPressed = false;
    if (dismiss) closePerformers();
  });
  $('performers-copy').addEventListener('click', () => exportPerformers(true));
  $('performers-download').addEventListener('click', () => exportPerformers(false));
  $('refresh').addEventListener('click', refresh);
  $('reset-filters').addEventListener('click', () => resetFilters());
  $('price-source').addEventListener('change', () => {
    const next = $('price-source').value;
    if (next === 'historical') return setDataset(sport, defaultCheckpoint(sport));
    if (next === 'opening' && checkpoints[sport].includes('strategyopen') &&
        (checkpoint || !publishedReport?.opening_report)) {
      return setDataset(sport, 'strategyopen');
    }
    if (!['archive', 'opening'].includes(next) || historicalOnly(sport)) return;
    priceSourcePreference = next;
    try { localStorage.setItem('devig_results_price_source', next); } catch (_) {}
    if (checkpoint || !publishedReport) return setDataset(sport, null, next === 'opening');
    explicitOpening = next === 'opening';
    if (publishedManifest) { priceSource = next; render(); }
    else acceptReport(publishedReport, next);
  });
  for (const [id, mode] of [['staking-flat', 'flat'], ['staking-kelly', 'quarter-kelly']]) $(id).addEventListener('click', () => {
    if (!report || (mode === 'quarter-kelly' && !supportsKelly(report))) return;
    staking = stakingPreference = mode;
    try { localStorage.setItem('devig_results_staking', mode); } catch (_) {}
    render();
  });
  $('date-preset').addEventListener('change', () => {
    if (priceSource === 'archive' && $('date-preset').value === 'all') {
      // Daily archives are season-limited. Use one consistent pregame snapshot
      // for the entire history and restore the archive window on return.
      savedFilters.set('historical', { ...filters(), priceSource: 'historical', checkpoint: 't30' });
      $('date-preset').value = archivePreset;
      return setDataset(sport, 't30');
    }
    applyDatePreset();
  });
  for (const id of ['date-start', 'date-end']) $(id).addEventListener('change', () => { $('date-preset').value = 'custom'; render(); });
  for (const id of ['book-filter', 'market-filter', 'reference-filter', 'method-filter', 'strategy-method-filter', 'min-settled', 'profitable-only']) $(id).addEventListener('change', render);
  for (const id of ['odds-rows', 'book-rows']) $(id).addEventListener('click', event => {
    const prop = event.target.closest('[data-prop-filter]');
    if (prop) { $('market-filter').value = prop.dataset.propFilter; render(); return; }
    if (event.target.closest('[data-small-samples]')) { $('min-settled').value = '1'; render(); }
  });
  $('strategy-rows').addEventListener('click', event => {
    const button = event.target.closest('[data-index]');
    const strategy = button && view?.strategies[Number(button.dataset.index)];
    if (!strategy) return;
    $('reference-filter').value = strategy.reference;
    $('method-filter').value = strategy.method;
    render();
  });
  $('export').addEventListener('click', () => {
    if (!view || !report) return;
    const f = filters(), url = URL.createObjectURL(new Blob([exportCSV(view, f)], { type: 'text/csv;charset=utf-8;' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${sport}-devig-results-${f.start}-${f.end}${exportSuffix(f)}${f.staking === 'quarter-kelly' ? '-quarter-kelly' : ''}.csv`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $('account-link').href = `profile${HTML}`;
  function boot() {
    // Start public data immediately, even if the optional auth service is down
    // or its session lookup never resolves.
    refresh();
    if (IS_LOCALHOST) {
      $('account-link').textContent = localPreview ? 'Local preview' : 'Local development';
      return;
    }
    try {
      if (typeof SB === 'undefined' || !SB?.auth) return;
      let sessionChanged = false;
      SB.auth.onAuthStateChange((_event, session) => {
        sessionChanged = true;
        queueMicrotask(() => setSession(session));
      });
      Promise.resolve(SB.auth.getSession()).then(({ data, error }) => {
        if (!error && !sessionChanged) setSession(data?.session);
      }).catch(() => {});
    } catch (_) {
      // The account link can remain signed out; public results still load.
    }
  }
  boot();
})(typeof globalThis !== 'undefined' ? globalThis : this);
