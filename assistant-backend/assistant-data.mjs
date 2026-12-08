import { createSnapshotReader, createResultCache, selectOddsRows, stableKey } from './assistant-cache.mjs';
import { datasetAccess, oddsDataset, marketCode, normalizeOddsFeed, HISTORY_SPORTS } from './assistant-datasets.mjs';
import { searchPositiveEV, feedClock, feedTimestamp, MAX_QUOTE_AGE_MINUTES, bettingBookCode, referenceBookCode } from './assistant-odds.mjs';
import { searchRecommendations, rankDevigResults } from './assistant-reports.mjs';
import { movementOptions, biggestMoves } from './assistant-movement.mjs';
import { historySearchOptions, searchMarketHistory, priceHistory } from './assistant-price-history.mjs';

export function createAssistantDataService({ getEV, getSnapshotMetadata, movement, now = Date.now, cacheOptions = {} }) {
  const snapshots = createSnapshotReader({ getEV, getSnapshotMetadata, ...cacheOptions });
  const results = createResultCache({ now });
  const historicalWork = new Map();
  let evCalculations = 0, historyCalculations = 0;
  const read = (dataset, tier, signal) => {
    const { expected, request, descriptor } = datasetAccess(dataset, tier);
    return snapshots.read({ expected, request, kind: descriptor.kind, signal,
      ...(descriptor.kind === 'odds' ? { prepare: payload => normalizeOddsFeed(payload, dataset) } : {}),
      ...(descriptor.kind === 'movement' ? { prepare: payload => movement.prepareMovement(payload, descriptor.sport) } : {}) });
  };
  const readOdds = ({ sport, prop, tier, signal }) => read(oddsDataset(sport, prop), tier, signal);
  return {
    readOdds,
    async searchMarketHistory(args, { tier, signal } = {}) {
      if (!movement) throw new Error('Movement engine is not configured');
      const options = historySearchOptions(movement, args);
      const data = await read(`line_movement_${options.sport}`, tier, signal);
      return searchMarketHistory(movement, data, args, now());
    },
    async priceHistory(args, { tier, signal } = {}) {
      if (!movement) throw new Error('Movement engine is not configured');
      const options = movement.movementQuery({ sport: args.sport, window: args.window ?? 'today', id: args.id, side: String(args.side) });
      if (!options.id) throw new Error('A selection id is required');
      const data = await read(`line_movement_${options.sport}`, tier, signal);
      return priceHistory(movement, data, args, now());
    },
    async biggestMoves(args, { tier, signal } = {}) {
      if (!movement) throw new Error('Movement engine is not configured');
      const options = movementOptions(movement, { ...args, prop: marketCode(args.prop, args.sport) });
      const data = await read(`line_movement_${options.sport}`, tier, signal);
      // Refresh eligibility on every request; reuse only the engine's quote math.
      return biggestMoves(movement, data, options, now());
    },
    async positiveEV(args, { tier, signal } = {}) {
      args = { ...args, prop: marketCode(args.prop, args.sport), reference_book: referenceBookCode(args.reference_book),
        betting_book: bettingBookCode(args.betting_book) };
      const feed = await readOdds({ ...args, tier, signal }), at = now();
      const key = stableKey(['ev-v1', tier, feed.snapshot, args]);
      let report = results.get(key);
      if (!report) {
        evCalculations++;
        report = searchPositiveEV({ ...feed, data: selectOddsRows(feed, args) }, args, at);
        let expires = at + 60000;
        const boundary = value => { if (value > at) expires = Math.min(expires, value); };
        for (const value of Object.values(feed.times || {})) {
          const ms = feedTimestamp(value); if (ms !== null) boundary(ms);
        }
        for (const value of typeof feed.updated === 'object' ? Object.values(feed.updated || {}) : [feed.updated]) {
          const ms = feedTimestamp(value);
          if (ms !== null) { boundary(ms - 60000); boundary(ms + MAX_QUOTE_AGE_MINUTES * 60000 + 1); }
        }
        const updates = { [args.reference_book]: typeof feed.updated === 'object' ? feed.updated?.[args.reference_book] : feed.updated };
        for (const row of report.rows) updates[row.betting_book] = row.updated_at;
        report = { ...report, snapshot: feed.snapshot, source_updates: updates };
        results.set(key, report, expires);
      }
      // Cached calculations are reusable; displayed ages always use this request's clock.
      return { ...report, ...feedClock(at), rows: report.rows.map(row => ({ ...row,
        age_minutes: Math.round((at - Date.parse(row.updated_at)) / 6000) / 10,
        reference_age_minutes: Math.round((at - Date.parse(row.reference_updated_at)) / 6000) / 10 })) };
    },
    async recommendations(args, { tier, signal } = {}) {
      const report = await read('recommendations', tier, signal);
      return searchRecommendations(report, args, now());
    },
    async devigResults(args, { tier, signal } = {}) {
      if (!HISTORY_SPORTS.includes(args.sport)) throw new Error('Unsupported history sport');
      const report = await read(`devig_results_${args.sport}`, tier, signal);
      const key = stableKey(['history-v1', tier, report.snapshot, args]);
      const cached = results.get(key);
      if (cached) return cached;
      if (!historicalWork.has(key)) {
        historyCalculations++;
        // Shared historical work owns its deadline, independent of any one user's disconnect.
        const deadline = AbortSignal.timeout(45000);
        const work = rankDevigResults(report, args, { signal: deadline, readPart: descriptor => snapshots.read({
          request: { props: descriptor.dataset }, expected: descriptor.dataset, kind: 'history',
          digest: descriptor.digest, signal: deadline,
        }) }).then(value => { results.set(key, value, now() + 10 * 60000); return value; })
          .finally(() => historicalWork.delete(key));
        historicalWork.set(key, work);
      }
      const value = await historicalWork.get(key);
      signal?.throwIfAborted();
      return structuredClone(value);
    },
    stats: () => ({ snapshots: snapshots.stats(), results: results.stats(), ev_calculations: evCalculations,
      history_calculations: historyCalculations }),
  };
}
