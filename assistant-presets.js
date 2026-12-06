(() => {
  'use strict';
  const presets = [];
  const add = (id, topic, sport, title, description, question, popular = false) =>
    presets.push(Object.freeze({ id, topic, sport, title, description, question, popular }));

  for (const [sport, markets] of [
    ['nhl', [['atgs', 'ATGS', 'anytime goalscorer'], ['sog', 'SOG', 'shots on goal'], ['ast', 'assists', 'assists'], ['pts', 'points', 'points']]],
    ['nba', [['pts', 'points', 'points'], ['reb', 'rebounds', 'rebounds'], ['ast', 'assists', 'assists']]],
  ]) for (const [market, label, name] of markets) for (const [book, reference] of [['circa', 'Circa'], ['pn', 'Pinnacle']]) {
    const popular = sport === 'nhl' && (market === 'atgs' || market === 'sog' && book === 'pn')
      || sport === 'nba' && market === 'pts' && book === 'pn';
    add(`${sport}-${market}-${book}`, 'ev', sport, `${sport.toUpperCase()} ${label} vs ${reference}`,
      `Top 5 +EV plays · ${market === 'atgs' ? 'Over 0.5 goals' : 'Either side'}`,
      `Show up to 5 current positive-EV ${sport.toUpperCase()} ${name} plays versus ${reference}, using the best available betting book and the {devig_method} devig method. ${market === 'atgs' ? 'Only over 0.5 goals (to score).' : 'Check both overs and unders.'} Include the player, line, side, offered odds, betting book and EV.`, popular);
  }

  for (const sport of ['nhl', 'nba', 'nfl', 'mlb']) {
    for (const [direction, title, wording] of [
      ['all', 'Biggest moves', 'largest absolute moves in either direction'],
      ['shortening', 'Biggest shortening moves', 'largest increases in fair probability'],
      ['drifting', 'Biggest drifting moves', 'largest decreases in fair probability'],
    ]) {
      if (sport === 'mlb' && direction !== 'all') continue;
      add(`movement-${sport}-${direction}`, 'movement', sport, `${sport.toUpperCase()}: ${title}`,
        'Last 6 hours · Sportsbook consensus',
        `From the Movement page, show the top 5 ${sport.toUpperCase()} ${wording} over the last 6 hours. Use sportsbook consensus and the first market side (side 0). Include the player or team, game, market, line, side, fair probabilities before and after, change in percentage points and latest capture time.`, sport === 'nhl' && direction === 'all');
    }
  }
  for (const [market, label] of [['atgs', 'ATGS'], ['sog', 'SOG']]) {
    add(`movement-nhl-${market}`, 'movement', 'nhl', `NHL ${label}: Biggest moves`,
      'Today · Overs · Sportsbook consensus',
      `From the Movement page, show the top 5 NHL ${market === 'atgs' ? 'anytime goalscorer over 0.5' : 'shots on goal over'} moves today. Use sportsbook consensus, side 0, and rank by absolute change in fair probability. Include the player, line, first and latest fair prices, change in percentage points and capture times.`);
  }

  for (const sport of ['all', 'nhl', 'nba', 'nfl']) {
    add(`recommendations-${sport}`, 'recommendations', sport,
      sport === 'all' ? 'Latest recommendations' : `${sport.toUpperCase()} recommendations`,
      'Published picks · Ranked by floor EV',
      `Show up to 5 current published ${sport === 'all' ? '' : sport.toUpperCase() + ' '}recommendations across all markets, ranked by floor EV then EV. Include the betting book, odds, EV, floor EV and reference books.`, sport === 'all');
  }

  for (const [sport, markets] of [
    ['nhl', [['sog', 'SOG', 'shots on goal'], ['ast', 'assists', 'assists'], ['atgs', 'ATGS', 'anytime goalscorer']]],
    ['nba', [['pts', 'points', 'points'], ['reb', 'rebounds', 'rebounds'], ['ast', 'assists', 'assists']]],
  ]) for (const [market, label, name] of markets) {
    add(`${sport}-${market}-hit-rate`, 'hit-rates', sport, `${sport.toUpperCase()} ${label}: 70%+ L10`,
      'Last 10 games · Historical hit rates',
      `Show up to 5 ${sport.toUpperCase()} ${name} props with a last-10 hit rate of at least 70%. ${market === 'atgs' ? 'Only show overs.' : 'Consider both sides.'} Include each line, side and sample size. These are historical hit rates, not EV estimates.`);
  }

  for (const sport of ['nhl', 'nba', 'nfl']) {
    const league = sport.toUpperCase();
    for (const [id, title, source, staking, metric, minimum] of [
      ['profit', 'Most profit', 'archived', 'flat 1u', 'profit in units', 50],
      ['roi', 'Highest ROI', 'archived', 'flat 1u', 'ROI', 100],
      ['opening', 'Opening-price results', 'opening', 'flat 1u', 'profit in units', 50],
      ['kelly', 'Quarter-Kelly ROI', 'archived', 'quarter-Kelly', 'ROI', 50],
    ]) add(`${sport}-results-${id}`, 'results', sport, `${league}: ${title}`,
      `Devig Results · ${minimum}+ settled bets`,
      `From the published ${league} Devig Results build, rank the top 5 individual market/reference strategies by ${metric}. Use the best-price betting strategy, probit, ${source} prices, ${staking} stakes, the entire published date range and at least ${minimum} settled bets. Show profit, ROI and settled bets separately for each strategy.`, sport === 'nhl' && id === 'profit');
    add(`${sport}-presets-l30`, 'results', sport, `${league}: Last 30 days`,
      'Cheat-sheet presets · Flat 1u profit',
      `From the older ${league} cheat-sheet preset records, rank the top 5 closing presets by total profit over L30. Use the best-price strategy, probit, flat 1u stakes and at least 50 settled bets. Show profit, ROI and settled bets.`);
  }

  for (const [id, title, description, question] of [
    ['ev', 'EV vs hit rate', 'What each number tells you', 'Explain positive EV versus historical hit rate. Why is a 70% hit rate not automatically a profitable bet?'],
    ['devig', 'Understand devig methods', 'Worst, additive and multiplicative', 'Explain the site’s worst, additive and multiplicative devig methods and how removing the margin changes a fair probability.'],
    ['roi', 'ROI vs total units', 'Compare returns and sample sizes', 'Explain ROI versus total profit in units, and why they can rank two presets differently. Include why sample size matters.'],
    ['kelly', 'Flat stakes vs quarter Kelly', 'How staking changes recorded returns', 'Explain flat 1u versus quarter-Kelly staking in the site’s historical results, including settled stakes, the fixed bankroll and no compounding.'],
    ['prices', 'Why a price may be excluded', 'Freshness, game starts and missing sides', 'Explain why a displayed price might not qualify for a current +EV search, including quote freshness, game start times and missing two-sided reference prices.'],
    ['fees', 'How fees affect EV', 'Displayed odds vs effective odds', 'Explain why exchange fees can make the effective betting odds and EV different from the displayed raw price.'],
  ]) add(`learn-${id}`, 'learn', 'all', title, description, question);

  window.ASSISTANT_PRESETS = Object.freeze(presets);
})();
