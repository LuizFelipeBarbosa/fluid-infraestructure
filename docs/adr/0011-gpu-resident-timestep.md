# ADR 0011 — The timestep lives on the GPU and is never round-tripped through the host

**Status:** accepted, 2026-07-25

## Context

The local-inertial scheme is explicit, so the timestep is bounded by the CFL condition:

```
dt = alpha * dx / sqrt(g * h_max)
```

`h_max` is a property of the simulation state and changes constantly — a domain that starts dry and
fills to two metres wants a timestep an order of magnitude smaller at the end than at the start.
Fixing dt at the worst case wastes most of the run; recomputing it needs a reduction over every cell.

The obvious implementation reads `h_max` back to the host, computes dt there, and writes it into the
uniform buffer. That is wrong for a reason that has nothing to do with performance.

## Decision

**`dt` lives in a storage buffer that the hydraulics passes read, and is recomputed on the GPU on a
FIXED GLOBAL SUBSTEP SCHEDULE.** The host never computes it and never needs to know it.

- `Clock { dt, hMax, simTime, reductions }`, written only by `reduce_final.wgsl`.
- `momentum`, `limiter`, `continuity` and `sources` all read `clock.dt`. `SimParams.dt` is the
  *initial* value only, and stays in force when `dtIntervalSteps == 0` (fixed-step mode, used by the
  analytic benchmarks where a varying dt would muddy the comparison).
- The reduction is encoded when `globalStep % dtIntervalSteps == 0`, where `globalStep` counts from
  the beginning of the run — **not** per command submission.

## Why the host round trip is unacceptable

If the host computes dt, dt depends on **when the host chose to look**. Stepping 1,000 substeps in
one call and stepping them in ten calls of 100 would place the readbacks at different points, giving
different timesteps and different answers for the same scenario.

That is not a rounding difference, it is a different simulation. And it takes down three product
features at once:

- **Replay** — a saved scenario would not reproduce.
- **Compare mode** — the difference overlay between two scenarios would show numerical noise dressed
  up as a result.
- **Shared links** — the whole point being that the recipient sees what the sender saw.

Encoding the reduction on a fixed global schedule is what makes batching an implementation detail
rather than a physical parameter. It is also why `step(count)` must not be "helpful" and skip a
reduction near the end of a batch.

## Consequences

- The reduction serves double duty: the same traversal produces the depth *sum* for the mass ledger
  and the depth *maximum* for the timestep. Doing them separately would double the most
  bandwidth-bound pass in the solver.
- `simTime` is advanced inside `reduce_final` — the only place that knows both the interval that just
  elapsed and the timestep it ran at. It is advanced *before* dt is overwritten. **It is an f32
  accumulator, which is a latent problem the moment rainfall becomes a time-varying hyetograph
  looked up from it** (see ADR 0012).
- The depth driving the CFL is capped by `maxDepthForDt` (default 3 m). Without it a single deep
  cell — a canalised reach crossing the tile — sets the timestep for a floodplain orders of
  magnitude shallower, and the run takes 2–3× longer to resolve a channel nobody asked about. Cells
  above the cap are stepped beyond their own CFL limit; the limiter keeps them positive and a
  violation counter records it, rather than the run pretending it did not happen.
- Reading the clock back for a HUD is fine at ~1 Hz. Reading it back to *drive* anything is not.

## Verification

`bench/cases/tier0/closed_basin.ts` asserts that the adaptive dt matches
`alpha * dx / sqrt(g * min(hMax, maxDepthForDt))` to 1e-3, and that the reduction ran exactly
`steps / dtIntervalSteps` times. The second assertion is the one that catches a schedule that has
drifted onto submission boundaries.
