// Generate home-screen icons from the uploaded icon-512.png:
// node scripts/build-favicons.mjs
// favicon.ico and favicon-32.png are used as uploaded; keep their tab-sized artwork.
// Uses the renderer already installed in assistant-backend; no fonts or network.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../assistant-backend/package.json', import.meta.url));
const { Resvg } = require('@resvg/resvg-js');
const root = new URL('../', import.meta.url);
const source = await readFile(new URL('icon-512.png', root));
if (source.length < 24 ||
    !source.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    source.readUInt32BE(16) !== 512 || source.readUInt32BE(20) !== 512) {
  throw new Error('icon-512.png must be a 512x512 PNG.');
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><image width="512" height="512" href="data:image/png;base64,${source.toString('base64')}"/></svg>`;
const render = size => new Resvg(svg, {
  fitTo: { mode: 'width', value: size },
  background: '#000000',
}).render().asPng();

await mkdir(new URL('assets/brand/', root), { recursive: true });
const files = [
  ['apple-touch-icon.png', render(180)],
  ['assets/brand/icon-192.png', render(192)],
  ['assets/brand/icon-512.png', source],
];
for (const [name, bytes] of files) {
  await writeFile(new URL(name, root), bytes);
  console.log(`${name}: ${bytes.length} bytes`);
}
