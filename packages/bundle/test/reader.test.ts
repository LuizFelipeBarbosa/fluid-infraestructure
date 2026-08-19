/**
 * Reader contract tests, run against the COMMITTED fixture bundle — the same directory the Python
 * round-trip test validates, so a writer-format drift fails on both sides of the language
 * boundary, not just the side that drifted.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeManifest, decodeZ, loadBundle } from '../src/reader.ts';

const FIXTURE = join(import.meta.dirname, '../../../fixtures/bundles/synthetic-bowl-32.csb');

describe('csb/0 reader', () => {
  it('loads the committed fixture and re-asserts the physical invariants', async () => {
    const { manifest, z } = await loadBundle(FIXTURE);
    expect(manifest.csbVersion).toBe('csb/0');
    expect(z.length).toBe(manifest.grid.nx * manifest.grid.ny);

    // Every sample is a non-negative exact multiple of the quantum (decodeZ already threw if
    // not — this documents the property rather than re-proving it).
    const scale = 2 ** manifest.grid.zQuantBits;
    expect(z.every((v) => v >= 0 && Number.isInteger(v * scale))).toBe(true);
  });

  it('refuses an unknown major version instead of guessing', async () => {
    const json = await readFile(join(FIXTURE, 'manifest.json'), 'utf8');
    const doctored = json.replace('"csb/0"', '"csb/9"');
    expect(() => decodeManifest(doctored)).toThrow(/csb\/9/);
  });

  it('refuses a bundle whose rows are not north-down', async () => {
    const json = await readFile(join(FIXTURE, 'manifest.json'), 'utf8');
    const doctored = json.replace('"yAxis": "down"', '"yAxis": "up"');
    expect(() => decodeManifest(doctored)).toThrow(/mirrored/);
  });

  it('refuses a z layer whose bytes do not match the manifest hash', async () => {
    const manifest = decodeManifest(await readFile(join(FIXTURE, 'manifest.json'), 'utf8'));
    const gz = new Uint8Array(await readFile(join(FIXTURE, 'layers/z.f32.gz')));
    const mid = gz.length >> 1;
    gz[mid] = (gz[mid] ?? 0) ^ 0xff;
    await expect(decodeZ(manifest, gz)).rejects.toThrow();
  });
});
