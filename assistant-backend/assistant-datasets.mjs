// The allowlist is shared by tool discovery, routing and access checks.
export const ODDS_SPORTS = Object.freeze(['nba', 'nhl', 'nfl', 'mlb', 'wnba', 'ncaaf', 'ncaab', 'soccer', 'cup']);
export const HISTORY_SPORTS = Object.freeze(['nba', 'nhl', 'nfl']);
export const MOVEMENT_SPORTS = Object.freeze(['mlb', 'nfl', 'preseason', 'nhl', 'nba', 'wnba',
  'ncaaf', 'ncaab', 'baseball_ncaa', 'soccer', 'cup', 'ufc']);
export const MOVEMENT_WINDOWS = Object.freeze(['1h', '3h', '6h', '12h', 'today']);
export const DATASETS = Object.freeze({
  nba: Object.freeze({ kind: 'odds', sport: 'nba', page: 'nba', label: 'NBA props', free: true }),
  nhl: Object.freeze({ kind: 'odds', sport: 'nhl', page: 'nhl', label: 'NHL props', free: true }),
  atgs: Object.freeze({ kind: 'odds', sport: 'nhl', page: 'atgs', label: 'NHL ATGS', market: 'atgs', free: true }),
  nfl: Object.freeze({ kind: 'odds', sport: 'nfl', page: 'nfl', label: 'NFL props', free: true }),
  attd: Object.freeze({ kind: 'odds', sport: 'nfl', page: 'tds', label: 'NFL anytime touchdowns', market: 'attd', free: true }),
  mlb: Object.freeze({ kind: 'odds', sport: 'mlb', page: 'mlb', label: 'MLB props', free: true }),
  dingers: Object.freeze({ kind: 'odds', sport: 'mlb', page: 'dingers', label: 'MLB home runs', market: 'hr', free: true }),
  strikeouts: Object.freeze({ kind: 'odds', sport: 'mlb', page: 'strikeouts', label: 'MLB strikeouts', market: 'k' }),
  wnba: Object.freeze({ kind: 'odds', sport: 'wnba', page: 'wnba', label: 'WNBA props', free: true }),
  ncaaf: Object.freeze({ kind: 'odds', sport: 'ncaaf', page: 'ncaaf', label: 'College football props', free: true }),
  ncaab: Object.freeze({ kind: 'odds', sport: 'ncaab', page: 'ncaab', label: 'College basketball props', free: true }),
  soccer: Object.freeze({ kind: 'odds', sport: 'soccer', page: 'soccer', label: 'Soccer props', sharp: true }),
  cup: Object.freeze({ kind: 'odds', sport: 'cup', page: 'cup', label: 'World Cup props', free: true }),
  recommendations: Object.freeze({ kind: 'recommendations', page: 'recommendations', label: 'Published recommendations', sharp: true }),
  ...Object.fromEntries(MOVEMENT_SPORTS.map(sport => [`line_movement_${sport}`,
    Object.freeze({ kind: 'movement', sport, page: `movement?sport=${sport}`, label: `${sport.toUpperCase()} line movement`, sharp: true })])),
  ...Object.fromEntries(HISTORY_SPORTS.map(sport => [`devig_results_${sport}`,
    Object.freeze({ kind: 'history', sport, page: `devig-results?sport=${sport}`, label: `${sport.toUpperCase()} devig results` })])),
});

export function marketCode(prop = '', sport = '') {
  const code = String(prop).trim().toLowerCase();
  if (code === 'shots') return !sport || sport === 'nhl' ? 'sog' : 'shots';
  if (code === 'shots on goal') return ['soccer', 'cup'].includes(sport) ? 'sot' : 'sog';
  return ({ 'anytime goal scorer': 'atgs', 'anytime goalscorer': 'atgs', 'anytime goals': 'atgs',
    'shots on target': 'sot', points: 'pts', assists: 'ast', rebounds: 'reb',
    'anytime touchdown': 'attd', 'anytime touchdowns': 'attd', touchdowns: 'attd',
    'passing yards': 'pass_yd', pass_yds: 'pass_yd', 'rushing yards': 'rush_yd', rush_yds: 'rush_yd',
    'receiving yards': 'rec_yd', rec_yds: 'rec_yd', receptions: 'rec', 'passing touchdowns': 'pass_td',
    'passing attempts': 'pass_att', 'rushing attempts': 'rush_att', 'passing completions': 'pass_cmp',
    'home run': 'hr', 'home runs': 'hr', homers: 'hr', strikeouts: 'k', 'pitcher strikeouts': 'k',
    'three pointers': '3ptm', 'made threes': '3ptm' })[code] || code;
}

export function oddsDatasets(sport) {
  if (!ODDS_SPORTS.includes(sport)) throw new Error('Unsupported odds sport');
  return Object.entries(DATASETS).filter(([, item]) => item.kind === 'odds' && item.sport === sport).map(([key]) => key);
}

export function oddsDataset(sport, prop) {
  const datasets = oddsDatasets(sport), market = marketCode(prop, sport);
  return datasets.find(key => DATASETS[key].market === market) || datasets.find(key => !DATASETS[key].market);
}

export function normalizeOddsFeed(feed, dataset) {
  const market = DATASETS[dataset]?.market;
  if (!market || !Array.isArray(feed?.data)) return feed;
  // Legacy dedicated scorer feeds omit the market or their fixed 0.5 threshold.
  return { ...feed, data: feed.data.map(row => {
    if (!row || typeof row !== 'object') throw new Error('Invalid odds row');
    const prop = row.prop || market;
    return { ...row, prop,
      ...(['atgs', 'attd', 'hr'].includes(market) && prop === market
        && (row.handicap == null || row.handicap === '') ? { handicap: .5 } : {}) };
  }) };
}

export function datasetAccess(dataset, tier) {
  const descriptor = Object.hasOwn(DATASETS, dataset) ? DATASETS[dataset] : null;
  if (!descriptor || descriptor.sharp && tier !== 'sharp') throw new Error('Dataset is not available to this account');
  const free = descriptor.free && tier !== 'sharp';
  return { descriptor, expected: `${dataset}${free ? '_free' : ''}`,
    request: descriptor.kind === 'odds' ? { props: dataset, free: !!free } : { props: dataset } };
}
