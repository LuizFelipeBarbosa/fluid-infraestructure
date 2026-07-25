# ADR 0003 — Store depth `h` and precomputed face deltas. Never absolute elevation.

**Status:** accepted, 2026-07-25 · **Load-bearing.** Breaking this produces a plausible-looking
wrong answer, not a crash.

## Context

The solver state must represent a water surface over terrain. Two formulations are available:

- **η-form:** store water-surface elevation `η`, recover depth as `h = η − z`.
- **h-form:** store depth `h` directly, recover the surface only where needed.

São Paulo sits at roughly 730–800 m. In fp32, the unit in the last place at 800 m is about
9.5 × 10⁻⁵ m. A 10 mm film of water — an entirely normal depth in a rain-on-grid model, and the
regime most of the domain spends most of the storm in — is therefore about **100 ULPs**. The
subtraction `η − z` between two numbers of magnitude ~800 that differ by ~0.01 is catastrophic
cancellation, and the error compounds across the ~22,500 steps of a two-hour storm at Δx = 2 m.

The water-surface slope drives the momentum update, so the same cancellation appears there:

```
S = ∂(h + z)/∂x
```

Computed naively as `((h_i + z_i) − (h_j + z_j)) / Δx`, this adds two large numbers before
subtracting them, destroying the precision of the small part that carries the physics.

## Decision

1. **State is depth `h`, never water-surface elevation.**
2. **Elevation `z` is datum-relative.** The bundle carries `grid.datumOffsetM`; the shipped `z` is
   `z_true − datumOffsetM`, so `z` is O(100 m) rather than O(800 m) inside the solver.
3. **Per-face `Δz = z_i − z_j` is precomputed once, at load, into static buffers `dzx`/`dzy`.**
   The slope term becomes

   ```
   S = ((h_i − h_j) + Δz) / Δx
   ```

   which subtracts small-from-small and adds the precomputed terrain difference exactly once.
4. **`z` never appears in the momentum, limiter or continuity bind groups.** Enforced structurally
   (see Consequences), not by grepping shader text.
5. **`z` is f32 and datum-relative in the bundle, and is never u16-quantised for hydraulic use.**
   Quantise-then-difference reintroduces exactly the cancellation this ADR removes. A u16 heightmap
   is a render asset only.

## Why the precomputation is free

By **Sterbenz's lemma**, floating-point subtraction `a − b` is exact when `b/2 ≤ a ≤ 2b`. With the
datum removed, adjacent urban cells are always within a factor of two of each other, so `z_i − z_j`
is computed *exactly* in fp32. GPU-computed `Δz` is therefore bit-identical to any `Δz` we could
have shipped, which is why the bundle does not carry `dzx`/`dzy` — it would be 33 MB of wire for a
value the GPU reproduces exactly. This is the rare case where the cheap option and the correct
option are the same option.

## Consequences

- The `lake_at_rest` gate can be an **exact equality** (`max|q| === 0.0`), not a tolerance. Still
  water over sloping terrain must not move at all. A tolerance here would hide precisely the bug
  this ADR exists to prevent.
- **The negative control is part of the gate.** `bench/cases/tier0/lake_at_rest.ts` also runs a
  variant with absolute `z` (no datum subtraction) and **that variant must FAIL**. If it passes, the
  test is not sensitive enough — fix the test, not the solver. Without this control, the assertion
  is a hope rather than a measurement.
- Lake-at-rest cannot catch a **sign error** in the slope term, because `S ≡ 0` everywhere in that
  case. The SWASHES inclined-plane case is the gate that catches it, which is why one SWASHES case
  is scheduled on M0 day 3 rather than deferred to M2.
- The mass ledger accumulates in i64 fixed-point litres on the GPU and mirrors to fp64 on the CPU.
  fp32 accumulation over millions of cells and tens of thousands of steps loses water silently.
- Enforcement is structural: a unit test asserts that the hand-written bind group layouts for
  `momentum_x`, `momentum_y`, `limiter` and `continuity` do not contain the `z` buffer. A grep over
  shader source is defeated by renaming a binding, routing `z` through a uniform, or any expression
  that reconstructs absolute elevation; a layout assertion is not.

## Alternatives rejected

- **fp64 throughout.** 2–32× slower on consumer GPUs and outside WebGPU's core feature set.
- **Two-float (double-single) split of η.** Correct, and the escalation path if the h-form still
  fails the C-property at 800 m — but roughly triples the arithmetic in the hottest loop for a
  problem the h-form already solves.
- **fp16 for depth.** ULP at 1000 m is ~0.98 m and the format's maximum is 65,504. Visualisation only.

## References

- Bates, Horritt & Fewtrell (2010), *J. Hydrol.* 387(1–2), 33–45 — the local-inertial scheme.
- Sterbenz (1974), *Floating-Point Computation* — the exactness lemma.
- de Almeida et al. (2012), *Water Resour. Res.* 48, doi:10.1029/2011WR011570 — the θ stencil.
