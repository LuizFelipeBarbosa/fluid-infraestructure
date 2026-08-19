/**
 * Headless bundle runner: rain over a prepared .csb bundle, with the books checked.
 *
 * This is deliberately NOT a registry bench case — it depends on a local bundle the repository
 * does not commit, so it has its own entry point (`bench/sim.ts`, `just sim`) and CI never sees
 * it. It still reports through the harness's assertion format, because a simulation whose mass
 * balance nobody checked is an animation (bench/cases/tier0/closed_basin.ts).
 *
 * Default storm: 70 mm/h for 60 minutes — the Martinez & Magni (1999) Sao Paulo IDF gives
 * i(60 min, TR=25y) ≈ 70.5 mm/h, so this is the city's roughly-25-year one-hour design storm as a
 * CONSTANT rate. Hyetograph shapes, infiltration and drainage land at M5; until then every result
 * reads as an upper bound: all rain becomes runoff.
 *
 * Boundaries default CLOSED, which is what makes the mass gate exact (V_ground == V_rain, nothing
 * can leave). `--open east,south` vents those edges instead; the gate then degrades to an
 * inequality, since boundary outflow has no ledger channel yet (M0' gate 2 in plan-revision-1.md).
 */

import { Solver } from '../../packages/solver/src/Solver.ts';
import { SolverStatics } from '../../packages/solver/src/SolverStatics.ts';
import { EDGE, packSimParams, type SimParams } from '../../packages/solver/src/gpu/buffers.ts';
import { requestSolverDevice } from '../../packages/solver/src/gpu/device.ts';
import { loadBundle, type Csb0Manifest } from '../../packages/bundle/src/reader.ts';
import type { Assertion, BenchCase, CaseResult } from './case.ts';
import { SnapshotExporter, type Poi } from './export.ts';
import { printResult } from './main.ts';
import { acquireGPU } from './runtime.ts';

/** Depth bands for the qualitative legend. Screening-tier bundles never get a metre-labelled map,
 * so the primary output is these fractions plus the peak (plan-revision-1.md, M1a item 7). */
const BANDS = [
  { name: 'ankle', metres: 0.1 },
  { name: 'knee', metres: 0.4 },
  { name: 'waist', metres: 1.0 },
] as const;

const MAX_STEPS_PER_SUBMIT = 512; // wgpu rejects command buffers much beyond this (closed_basin.ts)

interface SimOptions {
  bundleDir: string;
  rainMmPerHour: number;
  rainMinutes: number;
  drainMinutes: number;
  openEdges: number;
  openEdgeNames: string;
  /** When set, periodic depth snapshots are written here for the precomputed viewer. */
  exportPath: string | undefined;
  snapshotEverySeconds: number;
  /** Optional landmark table (tools/pois/*.json) embedded into the export for the viewer. */
  poisPath: string | undefined;
}

export async function simulateMain(argv: readonly string[]): Promise<number> {
  let options: SimOptions;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(
      'usage: sim <bundle.csb> [--rain mm/h] [--minutes N] [--drain N] [--open east,south] ' +
        '[--export frames.json] [--every seconds]',
    );
    return 2;
  }

  const { manifest, z } = await loadBundle(options.bundleDir);
  const { grid, quality, capabilities } = manifest;

  if (!capabilities.simulate) {
    console.error(
      `this bundle declares capabilities.simulate=false (${quality.demSource} is a ` +
        `${quality.demType}) — it can be rendered but must not be simulated.`,
    );
    return 1;
  }

  console.log(`bundle    ${options.bundleDir}`);
  console.log(`          ${grid.nx}x${grid.ny} @ ${grid.dx} m, EPSG:${grid.crs.epsg}`);
  console.log(
    `          ${quality.demSource} (${quality.demType}), tier ${capabilities.fidelityTier}`,
  );
  for (const warning of quality.warnings ?? []) console.log(`warning   ${warning}`);
  console.log(`storm     ${options.rainMmPerHour} mm/h for ${options.rainMinutes} min, ` +
    `then ${options.drainMinutes} min of drainage, boundaries ${options.openEdgeNames}\n`);

  const gpu = await acquireGPU();
  console.log(`runtime   ${gpu.label}\n`);
  const { device } = await requestSolverDevice(gpu.gpu, {
    grid: { nx: grid.nx, ny: grid.ny },
    label: 'sim',
  });

  const t0 = performance.now();
  const kase: BenchCase = {
    name: `sim:${options.bundleDir.split('/').filter(Boolean).at(-1) ?? options.bundleDir}`,
    tier: 'tier4',
    description: 'Rain over a prepared bundle, mass-checked.',
    run: () => Promise.reject(new Error('run through simulateMain')),
  };

  const result = await runStorm(device, z, manifest, options);
  const ok = printResult(kase, result, performance.now() - t0);
  device.destroy();
  return ok ? 0 : 1;
}

async function runStorm(
  device: GPUDevice,
  z: Float32Array,
  manifest: Csb0Manifest,
  options: SimOptions,
): Promise<CaseResult> {
  const { grid, solverHints } = manifest;
  const rainRate = options.rainMmPerHour / 1000 / 3600; // m/s

  const params: SimParams = {
    nx: grid.nx,
    ny: grid.ny,
    dx: grid.dx,
    dt: 0.5, // initial only; the GPU owns dt from the first reduction (docs/adr/0011)
    theta: solverHints.theta,
    // Uniform roughness is the named M1 stub (plan.md M1: "uniform n = 0.03"); per-cell Manning
    // from land cover is an M5 deepening. The thin-film override below it is the documented
    // chequerboard mitigation for urban asphalt, not a tuning knob.
    nManning: 0.03,
    nShallow: 0.1,
    shallowDepth: 0.03,
    hDry: solverHints.wetDryM,
    froudeClamp: true,
    rainRate,
    openEdges: options.openEdges,
    alphaCfl: solverHints.alphaCfl,
    maxDepthForDt: solverHints.maxDepthForDtM,
    dtIntervalSteps: solverHints.dtIntervalSteps,
  };

  const statics = await SolverStatics.create(device, { nx: grid.nx, ny: grid.ny }, z, params);
  const solver = new Solver(statics, new Float32Array(grid.nx * grid.ny));
  const assertions: Assertion[] = [];

  // simTime and dt live on the GPU and are only rewritten by the reduction, which fires every
  // dtIntervalSteps on a fixed global schedule (docs/adr/0011). Two consequences for this loop:
  // chunks must be multiples of the interval or the host reads a stale clock, and the first
  // estimate must come AFTER one interval has run, because params.dt is an arbitrary initial
  // guess and sizing a 512-step chunk from it overshoots the storm by minutes.
  const interval = Math.max(1, solverHints.dtIntervalSteps);
  const advanceTo = async (targetSeconds: number): Promise<number> => {
    if (solver.steps === 0) solver.step(interval);
    let clock = await solver.readClock();
    while (clock.simTime < targetSeconds) {
      if (!Number.isFinite(clock.dt) || clock.dt <= 0) {
        throw new Error(`clock diverged: dt=${clock.dt}, hMax=${clock.hMax} at t=${clock.simTime}`);
      }
      // During rain dt only shrinks (CFL as depth builds), so this estimate undershoots — the
      // safe direction. Overshoot is bounded by one interval's worth of dt drift.
      const estimate = Math.ceil((targetSeconds - clock.simTime) / clock.dt / interval) * interval;
      solver.step(Math.min(MAX_STEPS_PER_SUBMIT, Math.max(interval, estimate)));
      clock = await solver.readClock();
      console.log(
        `  t=${clock.simTime.toFixed(0).padStart(5)}s  dt=${clock.dt.toFixed(3)}s  ` +
          `hMax=${clock.hMax.toFixed(3)}m  (${solver.steps} substeps)`,
      );
      if (!Number.isFinite(clock.hMax)) {
        throw new Error(`solver produced a non-finite depth by t=${clock.simTime}`);
      }
    }
    return clock.simTime;
  };

  let pois: Poi[] = [];
  if (options.poisPath) {
    const { readFile } = await import('node:fs/promises');
    pois = (JSON.parse(await readFile(options.poisPath, 'utf8')) as { pois: Poi[] }).pois;
  }
  const exporter = options.exportPath
    ? new SnapshotExporter(manifest, options.rainMmPerHour, pois)
    : undefined;
  let nextSnapshot = options.snapshotEverySeconds;
  let lastSnapshotT = 0;
  exporter?.capture(0, new Float32Array(grid.nx * grid.ny)); // the dry start

  const advancePhase = async (target: number): Promise<number> => {
    let now = (await solver.readClock()).simTime;
    while (now < target) {
      now = await advanceTo(exporter ? Math.min(nextSnapshot, target) : target);
      if (exporter && now >= nextSnapshot) {
        const { h: hBuf, qx, qy } = solver.current;
        exporter.capture(
          now,
          await solver.read(hBuf),
          await solver.read(qx),
          await solver.read(qy),
        );
        lastSnapshotT = now;
        while (nextSnapshot <= now) nextSnapshot += options.snapshotEverySeconds;
      }
    }
    return now;
  };

  // Phase 1 — the storm. Then rain off (one uniform write; sources.wgsl reads it next substep),
  // and phase 2 lets the water keep moving downhill.
  const rainedSeconds = await advancePhase(options.rainMinutes * 60);
  device.queue.writeBuffer(statics.buffers.params, 0, packSimParams({ ...params, rainRate: 0 }));
  console.log(`  -- rain off at t=${rainedSeconds.toFixed(1)}s --`);
  const endSeconds = await advancePhase(rainedSeconds + options.drainMinutes * 60);

  const { volume, hMax } = await solver.measure();
  const ledger = await solver.readLedger();
  const h = await solver.read(solver.current.h);
  if (exporter && endSeconds - lastSnapshotT > 1) {
    exporter.capture(
      endSeconds,
      h,
      await solver.read(solver.current.qx),
      await solver.read(solver.current.qy),
    );
  }

  // --- NaN hygiene and positivity over the full field, not just the reduction. -----------------
  let finite = true;
  let min = Infinity;
  let peakIndex = 0;
  const over = BANDS.map(() => 0);
  for (let i = 0; i < h.length; i++) {
    const v = h[i]!;
    if (!Number.isFinite(v)) finite = false;
    if (v < min) min = v;
    if (v > h[peakIndex]!) peakIndex = i;
    for (let b = 0; b < BANDS.length; b++) if (v >= BANDS[b]!.metres) over[b]!++;
  }
  assertions.push({ name: 'depth field is finite everywhere', pass: finite, tolerance: null });
  assertions.push({
    name: 'no negative depths',
    pass: min >= 0,
    value: `min ${min.toExponential(2)} m`,
    tolerance: null,
  });

  // --- The books. Host computes what was asked for; the GPU reduction measured what is there. ---
  const cells = grid.nx * grid.ny;
  const cellArea = grid.dx * grid.dx;
  const expected = rainRate * rainedSeconds * cellArea * cells;
  const residual = Math.abs(volume - expected) / expected;
  const fp32Budget = 2e-8 * solver.steps; // ADR 0012's per-substep drift bound, renormalised

  if (options.openEdges === 0) {
    assertions.push({
      name: 'mass balance: water on the ground equals water that fell',
      pass: residual < 1e-2,
      value: residual.toExponential(3),
      expected: '< 1e-2 (M1 gate); fp32 floor ' + fp32Budget.toExponential(1),
      tolerance: 1e-2,
      detail:
        `rained ${expected.toFixed(0)} m^3 over ${rainedSeconds.toFixed(0)} s, ` +
        `on the ground ${volume.toFixed(0)} m^3. Closed boundaries, no infiltration, ` +
        'no drainage: every drop must still be present.',
    });
  } else {
    assertions.push({
      name: 'no water created: on-ground volume does not exceed rainfall',
      pass: volume <= expected * (1 + 1e-3),
      value: `${volume.toFixed(0)} m^3 of ${expected.toFixed(0)} m^3 rained`,
      detail:
        'Open boundaries vent water with no ledger channel yet (plan-revision-1.md M0\' gate 2), ' +
        'so closure degrades to an inequality on this run.',
    });
  }

  const clampVolume = (ledger[0] ?? 0) * 1e-9 * cellArea;
  assertions.push({
    name: 'no meaningful water manufactured by a depth clamp',
    pass: clampVolume <= 1e-4 * expected,
    value: `${ledger[0] ?? 0} nm (${clampVolume.toExponential(2)} m^3)`,
    expected: `<= ${(1e-4 * expected).toExponential(1)} m^3`,
    tolerance: 1e-4,
  });
  assertions.push({
    name: 'PRECONDITION: water actually redistributed across the terrain',
    pass: hMax > 3 * rainRate * rainedSeconds,
    value: `hMax ${hMax.toFixed(3)} m vs ${(rainRate * rainedSeconds).toFixed(3)} m fallen`,
    detail: 'A peak well above the uniform rainfall depth proves water flowed downhill.',
  });

  const peakCol = peakIndex % grid.nx;
  const peakRow = Math.floor(peakIndex / grid.nx);
  const bandSummary = BANDS.map(
    (band, b) => `${((100 * over[b]!) / cells).toFixed(1)}% ≥ ${band.name} (${band.metres} m)`,
  ).join(', ');

  const measurements: Record<string, number | string> = {
    grid: `${grid.nx}x${grid.ny} @ ${grid.dx} m`,
    'rain (mm/h)': options.rainMmPerHour,
    'storm / drain (min)': `${options.rainMinutes} / ${options.drainMinutes}`,
    substeps: solver.steps,
    'rained volume (m^3)': expected.toFixed(0),
    'on-ground volume (m^3)': volume.toFixed(0),
    'peak depth (m)': hMax.toFixed(3),
    'peak cell': `row ${peakRow}, col ${peakCol} (E ${(grid.originX + peakCol * grid.dx).toFixed(0)}, N ${(grid.originY - peakRow * grid.dx).toFixed(0)})`,
    'depth bands': bandSummary,
  };

  const summary =
    `Over a ${options.rainMinutes}-minute ${options.rainMmPerHour} mm/h storm plus ` +
    `${options.drainMinutes} minutes of drainage, ${((100 * over[0]!) / cells).toFixed(1)}% of ` +
    `the domain exceeded ankle depth, ${((100 * over[1]!) / cells).toFixed(1)}% knee, ` +
    `${((100 * over[2]!) / cells).toFixed(1)}% waist; peak ${hMax.toFixed(2)} m.`;

  // Where the water accumulates — the question the run exists to answer, so it goes in the
  // terminal output, not only the viewer. Ranked peaks of maximum depth, one per pond.
  const accumulationNotes: string[] = [];
  if (exporter) {
    for (const p of exporter.accumulation().slice(0, 5)) {
      // Depths beyond the display cap are printed as a bound, not a number — above maxDepthForDt
      // they are order-of-magnitude only, and the deepest sites are river valleys and reservoir
      // beds collecting their whole catchment against closed walls.
      const depth = p.peakM > 2.5 ? '2.5+ m' : `~${p.peakM.toFixed(1)} m`;
      const where = p.near ? `${p.near.km} km from ${p.near.name}` : `E+${p.x.toFixed(0)} S+${p.z.toFixed(0)}`;
      const when = p.stillRising ? 'still rising at the end' : `peaked at t=${Math.round(p.tPeakS / 60)} min`;
      accumulationNotes.push(
        `accumulation #${p.rank}: ${depth} deep, ~${p.areaHa} ha >= knee, ${where} (${when})`,
      );
    }
  }

  const notes = [
    summary,
    ...accumulationNotes,
    ...(hMax > solverHints.maxDepthForDtM
      ? [
          `Cells deeper than maxDepthForDtM (${solverHints.maxDepthForDtM} m) run above their own ` +
            'CFL limit by design (one deep cell must not strangle the floodplain timestep), so ' +
            'single-cell peak depths beyond it are order-of-magnitude only and differ between ' +
            'runtimes. The band fractions are computed at stable depths and are reproducible.',
        ]
      : []),
    ...(manifest.capabilities.fidelityTier === 'screening'
      ? [
          'Screening tier: depths are reliable as BANDS, not as metre values — the source DEM ' +
            'cannot support a metre-labelled map (spec: capabilities.fidelityTier).',
        ]
      : []),
    'No infiltration, no drainage network, uniform roughness: every result is an upper bound ' +
      'in which all rain becomes surface runoff. These deepen at M5.',
    manifest.disclaimer,
    ...manifest.attribution,
  ];

  if (exporter && options.exportPath) {
    await exporter.write(options.exportPath, z, {
      summary,
      stormMinutes: options.rainMinutes,
      drainMinutes: options.drainMinutes,
      rainedSeconds,
      substeps: solver.steps,
      peakDepthM: hMax,
      runtime: 'headless (bench/sim.ts)',
    });
  }

  solver.destroy();
  statics.destroy();
  return { assertions, measurements, notes };
}

function parseArgs(argv: readonly string[]): SimOptions {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      flags.set(arg.slice(2), value);
      i++;
    } else {
      positional.push(arg);
    }
  }
  const bundleDir = positional[0];
  if (!bundleDir) throw new Error('missing bundle path');

  const numeric = (key: string, fallback: number): number => {
    const raw = flags.get(key);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${key} must be positive, got ${raw}`);
    return value;
  };

  let openEdges = 0;
  const openRaw = flags.get('open') ?? '';
  for (const name of openRaw.split(',').filter(Boolean)) {
    const edge = { west: EDGE.WEST, east: EDGE.EAST, north: EDGE.NORTH, south: EDGE.SOUTH }[name];
    if (edge === undefined) throw new Error(`--open expects edges from west,east,north,south; got ${name}`);
    openEdges |= edge;
  }

  return {
    bundleDir,
    rainMmPerHour: numeric('rain', 70),
    rainMinutes: numeric('minutes', 60),
    drainMinutes: numeric('drain', 30),
    openEdges,
    openEdgeNames: openEdges === 0 ? 'closed (sealed basin)' : `open: ${openRaw}`,
    exportPath: flags.get('export'),
    snapshotEverySeconds: numeric('every', 300),
    poisPath: flags.get('pois'),
  };
}
