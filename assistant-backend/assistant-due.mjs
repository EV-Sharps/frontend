// Published gap statistics only. Keep these separate from fair probabilities/EV.
const metrics = ['streak', 'med', 'avg', 'sd', 'z_median', 'z', 'diff'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numeric = value => ['number', 'string'].includes(typeof value) && String(value).trim() !== ''
  && Number.isFinite(Number(value)) ? Number(value) : null;

function group(value) {
  if (!object(value)) return null;
  const pairs = metrics.filter(key => Object.hasOwn(value, key)).map(key => [key, numeric(value[key])]);
  return pairs.length ? Object.fromEntries(pairs) : null;
}

// Retain small scalar summaries, not the potentially large btwn gap histories.
export function compactDue(row) {
  const result = {};
  for (const [field, groups, dateField] of [['due', ['g'], 'lastGoalDt'], ['homerLogs', ['pa', 'bbe'], 'lastHRDt']]) {
    const source = row[field];
    if (!object(source)) continue;
    const values = {};
    for (const key of groups) {
      const summary = group(source[key]);
      if (summary) values[key] = summary;
    }
    if (typeof source[dateField] === 'string' && source[dateField].trim() && source[dateField].length <= 64)
      values[dateField] = source[dateField];
    if (field === 'homerLogs') for (const key of ['close', 'close3', 'close5', 'close7']) {
      if (Object.hasOwn(source, key)) values[key] = numeric(source[key]);
    }
    if (Object.keys(values).length) result[field] = values;
  }
  return result;
}

export function rowDueFields(row) {
  const values = compactDue(row);
  // Match the displayed Due columns. Do not substitute mean-based z or BBE for
  // the median-based games/PA score, or reverse its sign on an under selection.
  const source = values.due?.g ? 'due.g' : values.homerLogs?.pa ? 'homerLogs.pa' : null;
  const summary = source === 'due.g' ? values.due.g : values.homerLogs?.pa;
  return { ...values, due_z_score: summary?.z_median ?? null,
    due_z_score_source: source ? `${source}.z_median` : null,
    due_gap_unit: source === 'due.g' ? 'games' : source ? 'plate_appearances' : null };
}
