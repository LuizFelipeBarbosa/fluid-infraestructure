#!/usr/bin/env node
/**
 * Assemble a self-contained replay page: template.html + a frames export -> one HTML file that
 * opens from file:// with no server. Usage: node tools/viewer/build.mjs <frames.json> <out.html>
 */

import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [framesPath, outPath] = process.argv.slice(2);
if (!framesPath || !outPath) {
  console.error('usage: node tools/viewer/build.mjs <frames.json> <out.html>');
  process.exit(2);
}

const template = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'template.html'), 'utf8');
// "</" is the one sequence that could terminate the inline <script> block early; "<\/" is the
// JSON-legal escape for it.
const data = (await readFile(framesPath, 'utf8')).replace(/<\//g, '<\\/');
await writeFile(outPath, template.replace('__DATA_JSON__', data));
await rm(framesPath); // intermediate — everything it held is now inside the page
console.log(`replay written to ${outPath}`);
