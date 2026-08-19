/**
 * The shared runner. `bench/run.ts` (Deno) and `bench/node.ts` (Node) are thin shells around this
 * so there is exactly one implementation of case selection, reporting and exit codes.
 */

import { requestSolverDevice } from '../../packages/solver/src/gpu/device.ts';
import { acquireGPU } from './runtime.ts';
import { passed, type BenchCase, type CaseContext, type CaseResult } from './case.ts';
import { REGISTRY, resolveCases } from './registry.ts';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

/** Exported for `bench/sim.ts`, which reports a bundle run through the same format. */
export function printResult(c: BenchCase, result: CaseResult, ms: number): boolean {
  const ok = passed(result);
  console.log(
    `${ok ? GREEN + 'PASS' : RED + 'FAIL'}${RESET} ${BOLD}${c.name}${RESET} ${DIM}(${c.tier}, ${ms.toFixed(0)} ms)${RESET}`,
  );

  for (const a of result.assertions) {
    const mark = a.pass ? `${GREEN}  ✓${RESET}` : `${RED}  ✗${RESET}`;
    let line = `${mark} ${a.name}`;
    if (a.value !== undefined) line += ` ${DIM}=${RESET} ${a.value}`;
    if (a.expected !== undefined) line += ` ${DIM}(expected ${a.expected})${RESET}`;
    if (a.tolerance === null) line += ` ${DIM}[exact]${RESET}`;
    else if (a.tolerance !== undefined) line += ` ${DIM}[tol ${a.tolerance}]${RESET}`;
    console.log(line);
    if (a.detail) console.log(`      ${DIM}${a.detail}${RESET}`);
  }

  if (result.measurements) {
    console.log(`  ${DIM}measurements${RESET}`);
    const width = Math.max(...Object.keys(result.measurements).map((k) => k.length));
    for (const [k, v] of Object.entries(result.measurements)) {
      const shown = typeof v === 'number' ? formatNumber(v) : v;
      console.log(`    ${DIM}${k.padEnd(width)}${RESET}  ${shown}`);
    }
  }

  for (const n of result.notes ?? []) console.log(`  ${DIM}note: ${n}${RESET}`);
  return ok;
}

/** Byte-ish values are unreadable in decimal; everything else stays as-is. */
function formatNumber(v: number): string {
  if (Number.isInteger(v) && v >= 1024 * 1024) {
    return `${v.toLocaleString('en-US')} ${DIM}(${(v / 1024 / 1024).toFixed(0)} MiB)${RESET}`;
  }
  return Number.isInteger(v) ? v.toLocaleString('en-US') : String(v);
}

export async function main(argv: readonly string[]): Promise<number> {
  const selector = argv[0];
  if (!selector || selector === '--help' || selector === '-h') {
    console.log('usage: bench <case|tier|all>\n');
    console.log('cases:');
    for (const c of REGISTRY) console.log(`  ${c.tier.padEnd(6)} ${c.name.padEnd(24)} ${c.description}`);
    return selector ? 0 : 2;
  }

  const cases = resolveCases(selector);
  if (cases.length === 0) {
    console.error(`${RED}no case or tier matching "${selector}"${RESET}`);
    console.error(`known: ${REGISTRY.map((c) => c.name).join(', ')}`);
    return 2;
  }

  const gpu = await acquireGPU();
  console.log(`${BOLD}runtime${RESET} ${gpu.label}\n`);

  const ctx: CaseContext = {
    gpu,
    device: (grid) => requestSolverDevice(gpu.gpu, { grid, timing: true, label: 'bench' }),
  };

  let allOk = true;
  for (const c of cases) {
    const t0 = performance.now();
    try {
      const result = await c.run(ctx);
      allOk = printResult(c, result, performance.now() - t0) && allOk;
    } catch (err) {
      allOk = false;
      console.log(`${RED}FAIL${RESET} ${BOLD}${c.name}${RESET} — threw`);
      console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    }
    console.log();
  }

  console.log(allOk ? `${GREEN}${BOLD}ALL PASS${RESET}` : `${RED}${BOLD}FAILURES${RESET}`);
  return allOk ? 0 : 1;
}
