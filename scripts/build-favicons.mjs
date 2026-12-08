// Regenerate from the editable vector: node scripts/build-favicons.mjs
// Uses the renderer already installed in assistant-backend; no fonts or network.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../assistant-backend/package.json', import.meta.url));
const { Resvg } = require('@resvg/resvg-js');
const root = new URL('../', import.meta.url);
const svg = await readFile(new URL('favicon.svg', root), 'utf8');
const render = (size, opaque = false) => new Resvg(svg, {
  fitTo: { mode: 'width', value: size },
  ...(opaque ? { background: '#101827' } : {}),
}).render().asPng();

// An ICO directory containing PNG images at native tab sizes.
const sizes = [16, 32, 48], images = sizes.map(size => render(size));
const header = Buffer.alloc(6 + 16 * images.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = header.length;
images.forEach((png, index) => {
  const entry = 6 + 16 * index;
  header[entry] = header[entry + 1] = sizes[index];
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(png.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += png.length;
});
await mkdir(new URL('assets/brand/', root), { recursive: true });
const files = [
  ['favicon.ico', Buffer.concat([header, ...images])],
  ['favicon-32x32.png', images[1]],
  ['apple-touch-icon.png', render(180, true)],
  ['assets/brand/icon-192.png', render(192, true)],
  ['assets/brand/icon-512.png', render(512, true)],
];
for (const [name, bytes] of files) {
  await writeFile(new URL(name, root), bytes);
  console.log(`${name}: ${bytes.length} bytes`);
}
