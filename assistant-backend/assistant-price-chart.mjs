import { fileURLToPath } from 'node:url';
import { renderAsync } from '@resvg/resvg-js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const short = (value, length = 95) => String(value ?? '').slice(0, length);
const colors = ['#2563eb', '#d97706', '#059669', '#9333ea'];
const names = { dk: 'DraftKings', fd: 'FanDuel', pn: 'Pinnacle', circa: 'Circa', b365: 'bet365', mgm: 'BetMGM',
  cz: 'Caesars', nv: 'Novig', px: 'ProphetX', kal: 'Kalshi', poly: 'Polymarket' };
const probability = price => price == null ? null : price > 0 ? 100 / (100 + price) : -price / (100 - price);
const american = p => p >= .5 ? Math.round(-100 * p / (1 - p)) : Math.round(100 * (1 - p) / p);
const odds = value => `${value > 0 ? '+' : ''}${value}`;
const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

export function priceHistorySvg(report, points, scale = 'american') {
  if (!report.selection || !points.length || !report.books.length) return null;
  if (points.length > 1002 || report.books.length > 4) throw new Error('Chart exceeds rendering bounds');
  const width = 1120, height = 640, left = 105, right = 1075, top = 190, bottom = 500;
  const values = points.flatMap(point => report.books.map(book => probability(point.prices[book]))).filter(value => value !== null);
  if (!values.length) return null;
  let low = Math.min(...values), high = Math.max(...values);
  const pad = Math.max(.015, (high - low) * .15);
  low = Math.max(.001, low - pad); high = Math.min(.999, high + pad);
  const first = Date.parse(points[0].at), last = Date.parse(points.at(-1).at);
  const x = at => first === last ? (left + right) / 2 : left + (Date.parse(at) - first) / (last - first) * (right - left);
  const y = p => bottom - (p - low) / (high - low) * (bottom - top);
  const text = (px, py, value, size = 15, fill = '#475569', extra = '') =>
    `<text x="${px}" y="${py}" font-family="Noto Sans" font-size="${size}" fill="${fill}" ${extra}>${escape(value)}</text>`;
  const row = report.selection;
  const status = row.capture_status === 'recorded' ? 'Recorded observations' : row.capture_status === 'started' ? 'Pregame history - event started' : 'Recorded history - stale capture';
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<rect width="100%" height="100%" fill="#f8fafc"/>',
    text(36, 35, 'EV SHARPS / PRICE HISTORY', 14, '#0f766e'),
    text(36, 72, short(row.player ? `${row.player} / ${row.game}` : row.game), 25, '#0f172a'),
    text(36, 102, short(`${row.market} / ${row.side}${row.line === null ? '' : ` ${row.line}`} / ${report.sport.toUpperCase()}`), 19, '#1e293b'),
    text(36, 128, `${report.day} / ${status} / ${report.capture_interval_minutes}-minute capture interval`, 14),
    text(left, 177, scale === 'probability' ? 'Raw implied probability (%)' : 'American odds (probability-scaled axis)', 14)];
  report.books.forEach((book, index) => {
    const lx = 36 + index * 270;
    parts.push(`<line x1="${lx}" y1="151" x2="${lx + 22}" y2="151" stroke="${colors[index]}" stroke-width="3"/>`,
      text(lx + 30, 156, short(names[book] || book, 22), 14));
  });
  for (let i = 0; i <= 5; i++) {
    const p = low + (high - low) * i / 5, py = y(p);
    parts.push(`<line x1="${left}" y1="${py}" x2="${right}" y2="${py}" stroke="#dbe3ec"/>`,
      text(left - 12, py + 5, scale === 'probability' ? `${(p * 100).toFixed(1)}%` : odds(american(p)), 14, '#475569', 'text-anchor="end"'));
  }
  for (let i = 0; i <= (first === last ? 0 : 4); i++) {
    const at = first + (last - first) * i / 4, px = x(new Date(at).toISOString());
    parts.push(text(px, bottom + 28, clock.format(at), 13, '#475569', 'text-anchor="middle"'));
  }
  report.books.forEach((book, index) => {
    let previous = null;
    for (const point of points) {
      const p = probability(point.prices[book]);
      if (p === null) { previous = null; continue; }
      const px = x(point.at), py = y(p);
      if (previous) parts.push(`<path d="M ${previous.x} ${previous.y} H ${px} V ${py}" fill="none" stroke="${colors[index]}" stroke-width="2.5"/>`);
      parts.push(`<circle cx="${px}" cy="${py}" r="${point.carried ? 4.5 : 3}" fill="${point.carried ? '#f8fafc' : colors[index]}" stroke="${colors[index]}" stroke-width="1.5"/>`);
      previous = { x: px, y: py };
    }
  });
  parts.push(text(36, 558, 'Raw book prices before fees. Steps show captured changes; missing prices break the line.', 14),
    text(36, 582, 'Open dots are carried window-start quotes. Observation timestamps are included in the data.', 14),
    text(36, 608, `Eastern time / ${points.length} plotted points / periodic captures, not a live quote stream`, 13), '</svg>');
  return parts.join('');
}

export async function renderPriceHistoryChart(report, points, scale, signal) {
  signal?.throwIfAborted();
  const svg = priceHistorySvg(report, points, scale);
  if (!svg) return null;
  // Fixed local font and escaped SVG text: no browser, external image URLs or network requests.
  const rendered = await renderAsync(svg, { font: { loadSystemFonts: false,
    fontFiles: [fileURLToPath(new URL('./assets/NotoSans-Regular.ttf', import.meta.url))],
    defaultFontFamily: 'Noto Sans' } }, signal);
  signal?.throwIfAborted();
  const png = rendered.asPng();
  if (png.byteLength > 512 * 1024) throw new Error('Chart exceeds output limit');
  return { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
}
