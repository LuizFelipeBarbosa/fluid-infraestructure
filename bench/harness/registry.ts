/**
 * Every bench case, listed once.
 *
 * Static imports rather than dynamic discovery: a case that fails to import is a build error under
 * both runtimes, instead of a case that silently stops running and takes its gate with it.
 */

import type { BenchCase } from './case.ts';
import { hello } from '../cases/hello.ts';
import { lakeAtRest } from '../cases/tier0/lake_at_rest.ts';
import { determinism } from '../cases/tier0/determinism.ts';
import { closedBasin } from '../cases/tier0/closed_basin.ts';
import { swashesRainPlane } from '../cases/tier1/swashes_rain_plane.ts';

export const REGISTRY: readonly BenchCase[] = [hello, lakeAtRest, determinism, closedBasin, swashesRainPlane];

/** Accepts a case name, a tier name, or "all". */
export function resolveCases(selector: string): readonly BenchCase[] {
  if (selector === 'all') return REGISTRY;
  const byName = REGISTRY.filter((c) => c.name === selector);
  if (byName.length > 0) return byName;
  return REGISTRY.filter((c) => c.tier === selector);
}
