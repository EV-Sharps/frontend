// The allowlist is shared by tool discovery, routing and access checks.
export const ODDS_SPORTS = Object.freeze(['nba', 'nhl']);
export const HISTORY_SPORTS = Object.freeze(['nba', 'nhl', 'nfl']);
export const MOVEMENT_SPORTS = Object.freeze(['mlb', 'nfl', 'preseason', 'nhl', 'nba', 'wnba',
  'ncaaf', 'ncaab', 'baseball_ncaa', 'soccer', 'cup', 'ufc']);
export const MOVEMENT_WINDOWS = Object.freeze(['1h', '3h', '6h', '12h', 'today']);
export const DATASETS = Object.freeze({
  nba: Object.freeze({ kind: 'odds', sport: 'nba', page: 'nba', label: 'NBA props', free: true }),
  nhl: Object.freeze({ kind: 'odds', sport: 'nhl', page: 'nhl', label: 'NHL props', free: true }),
  atgs: Object.freeze({ kind: 'odds', sport: 'nhl', page: 'atgs', label: 'NHL ATGS', market: 'atgs', free: true }),
  recommendations: Object.freeze({ kind: 'recommendations', page: 'recommendations', label: 'Published recommendations', sharp: true }),
  ...Object.fromEntries(MOVEMENT_SPORTS.map(sport => [`line_movement_${sport}`,
    Object.freeze({ kind: 'movement', sport, page: `movement?sport=${sport}`, label: `${sport.toUpperCase()} line movement`, sharp: true })])),
  ...Object.fromEntries(HISTORY_SPORTS.map(sport => [`devig_results_${sport}`,
    Object.freeze({ kind: 'history', sport, page: `devig-results?sport=${sport}`, label: `${sport.toUpperCase()} devig results` })])),
});

export function marketCode(prop = '') {
  const code = String(prop).trim().toLowerCase();
  return ({ 'anytime goal scorer': 'atgs', 'anytime goalscorer': 'atgs', 'anytime goals': 'atgs',
    'shots on goal': 'sog', shots: 'sog', points: 'pts', assists: 'ast', rebounds: 'reb' })[code] || code;
}

export function oddsDatasets(sport) {
  if (!ODDS_SPORTS.includes(sport)) throw new Error('Unsupported odds sport');
  return Object.entries(DATASETS).filter(([, item]) => item.kind === 'odds' && item.sport === sport).map(([key]) => key);
}

export function oddsDataset(sport, prop) {
  const datasets = oddsDatasets(sport), market = marketCode(prop);
  return datasets.find(key => DATASETS[key].market === market) || datasets.find(key => !DATASETS[key].market);
}

export function datasetAccess(dataset, tier) {
  const descriptor = Object.hasOwn(DATASETS, dataset) ? DATASETS[dataset] : null;
  if (!descriptor || descriptor.sharp && tier !== 'sharp') throw new Error('Dataset is not available to this account');
  const free = descriptor.free && tier !== 'sharp';
  return { descriptor, expected: `${dataset}${free ? '_free' : ''}`,
    request: descriptor.kind === 'odds' ? { props: dataset, free: !!free } : { props: dataset } };
}
