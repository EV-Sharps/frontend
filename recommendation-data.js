// Use the same publication rules for the full recommendations table, Best Plays and dashboard.
const RecommendationData = (() => {
  'use strict';
  const books = { pn: 'Pinnacle', circa: 'Circa', dk: 'DraftKings', fd: 'FanDuel',
    nv: 'Novig', px: 'ProphetX', kal: 'Kalshi', poly: 'Polymarket', hr: 'Hard Rock',
    br: 'BetRivers', kambi: 'Kambi', b365: 'bet365', espn: 'theScore Bet',
    cz: 'Caesars', mgm: 'BetMGM', fn: 'Fanatics', bv: 'Bovada', bol: 'BetOnline',
    re: 'ReBet', fl: 'Fliff', mb: 'Matchbook', hr_az: 'Hard Rock', hr_oh: 'Hard Rock' };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  const numeric = value => value !== null && value !== '' && Number.isFinite(Number(value));
  const pct = value => numeric(value) ? `${Number(value).toFixed(1)}%` : '-';
  const odds = value => numeric(value) ? oddsDisplay(`${Number(value) > 0 ? '+' : ''}${Math.round(Number(value))}`) : '-';
  const title = text => String(text || '').replace(/\b[a-z]/g, char => char.toUpperCase());
  const propLabels = { rec_yd: 'receiving yards', rush_yd: 'rushing yards', pass_yd: 'passing yards',
    pass_td: 'passing TDs', pass_att: 'pass attempts', pass_cmp: 'completions', pass_int: 'interceptions',
    rush_att: 'rush attempts', rec: 'receptions', hr: 'home runs', tb: 'total bases', k: 'strikeouts',
    h: 'hits', hits: 'hits allowed', r: 'runs', r_scored: 'runs scored', rbi: 'RBIs', bb: 'walks',
    sb: 'stolen bases', er: 'earned runs', outs: 'outs recorded', pts: 'points', reb: 'rebounds',
    ast: 'assists', '3ptm': 'threes', sot: 'shots on target', sog: 'shots on goal', pitcher_walks: 'walks allowed',
    rec_yds: 'receiving yards', rush_yds: 'rushing yards', pass_yds: 'passing yards',
    attd: 'anytime touchdown', atgs: 'anytime goalscorer', '2+td': '2+ touchdowns', '3+td': '3+ touchdowns' };
  const propLabel = prop => propLabels[prop] || String(prop || '').split('+').map(p => propLabels[p] || p.replaceAll('_', ' ')).join(' + ');
  const validLink = value => {
    if (typeof value !== 'string' || /[{}]/.test(value)) return null;
    try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; }
    catch (_) { return null; }
  };
  const localDay = (now, tz) => new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const timeLabel = (value, tz) => new Date(value).toLocaleTimeString('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
  function validate(data) {
    if (!data || !Array.isArray(data.picks) || !data.criteria || !Number.isFinite(Date.parse(data.generated_at))
        || !/^\d{4}-\d{2}-\d{2}$/.test(data.date) || !numeric(data.criteria.max_age_minutes)
        || !numeric(data.criteria.min_minutes_to_start) || !numeric(data.criteria.min_references)) {
      throw new Error('The recommendation snapshot is not available yet.');
    }
    localDay(Date.now(), data.criteria.timezone); // Validate the timezone before installing.
    return data;
  }
  function availablePicks(report, now = Date.now()) {
    if (!report) return [];
    const c = report.criteria, generated = Date.parse(report.generated_at);
    if (report.date !== localDay(now, c.timezone) || generated > now) return [];
    return report.picks.filter(pick => {
      const quote = Date.parse(pick.quote_updated), start = Date.parse(pick.start);
      const elapsed = (now - generated) / 60000;
      const referenceAges = Object.values(pick.reference_age_minutes || {});
      return Number.isFinite(quote) && Number.isFinite(start) && quote <= now
        && (now - quote) / 60000 <= c.max_age_minutes
        && elapsed <= c.max_age_minutes
        && start > now + c.min_minutes_to_start * 60000
        && referenceAges.length >= c.min_references
        && referenceAges.every(age => numeric(age) && Number(age) >= 0 && Number(age) + elapsed <= c.max_age_minutes);
    });
  }
  // The publisher caps offers per book. Compare only the published offers in scope,
  // never the raw reference quotes, which are used to estimate the fair price.
  function bestOffers(picks, { sport, market, allowedBooks, soonest } = {}) {
    const groups = new Map();
    for (const pick of picks) {
      if ((sport && pick.sport !== sport) || (market && !!pick.main !== (market === 'main'))
          || (allowedBooks && !allowedBooks.includes(pick.book))) continue;
      if (!pick.game || !pick.book || !pick.prop || !pick.sport || !numeric(pick.floor_ev)
          || !numeric(pick.odds) || Math.abs(pick.odds) < 100 || !numeric(pick.minimum_odds)
          || Math.abs(pick.minimum_odds) < 100 || americanToDecimal(pick.odds) < americanToDecimal(pick.minimum_odds)) continue;
      const net = Number(pick.net_decimal ?? americanToDecimal(pick.odds));
      if (!Number.isFinite(net) || net <= 1) continue;
      const key = JSON.stringify([pick.sport, pick.game, pick.eventId || Date.parse(pick.start), !!pick.main,
        (pick.player || '').trim().toLowerCase(), pick.prop, numeric(pick.handicap) ? Number(pick.handicap) : null, !!pick.under]);
      if (!groups.has(key)) groups.set(key, new Map());
      const offers = groups.get(key);
      const previous = offers.get(pick.book);
      if (!previous || Date.parse(previous.quote_updated) < Date.parse(pick.quote_updated)) {
        offers.set(pick.book, { ...pick, net });
      }
    }
    const rank = (a, b) => b.floor_ev - a.floor_ev || b.ev - a.ev || b.reference_groups - a.reference_groups;
    return [...groups].map(([key, group]) => {
      const offers = [...group.values()].sort((a, b) => b.net - a.net || rank(a, b));
      return { key, offers, best: offers[0] };
    }).sort(({ best: a }, { best: b }) => (soonest && Date.parse(a.start) - Date.parse(b.start))
      || rank(a, b) || Date.parse(a.start) - Date.parse(b.start));
  }
  return { books, esc, numeric, pct, odds, propLabel, title, validLink, localDay, timeLabel, validate, availablePicks, bestOffers };
})();
