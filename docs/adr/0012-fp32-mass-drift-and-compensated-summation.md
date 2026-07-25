# ADR 0012 — fp32 mass drift, and why compensated summation is not available to us

**Status:** accepted with an open question, 2026-07-25. Supersedes the plan's 1e-6 mass-balance gate.

## What was measured

Rain into a sealed basin (all walls, no infiltration, no drainage) must conserve mass exactly. It
does not. Over a one-hour storm at 100 mm/h, dt = 0.05 s, 512² at 2 m:

| dt | substeps | \|residual\| / V_rain | per substep |
|---|---|---|---|
| 0.4 | 9,000 | 2.75e-5 | 3.1e-9 |
| 0.2 | 18,000 | 1.48e-4 | 8.2e-9 |
| 0.1 | 36,000 | 1.40e-4 | 3.9e-9 |
| 0.05 | 72,000 | 5.59e-4 | 7.8e-9 |

Water is **lost**, never gained, and the loss grows with the number of substeps rather than with
simulated time. Two controls localise it:

- **Flux only** (a filled basin, no rain): drift is **exactly zero** over 72,000 substeps. Momentum,
  the limiter and continuity are conservative to the bit.
- **Source only** (flat bed, rain, essentially no flow): drift is **−6.3e-4**, i.e. the whole of it.

The mechanism is coherent rounding bias. A source adds ~1.4e-6 m to a depth of order 0.1–1 m, where
the fp32 ulp is 7e-9 to 1.2e-7. Part of every increment falls off the bottom of the mantissa, and
because rain is always positive the losses accumulate as *n*·ε rather than cancelling as √*n*·ε the
way the zero-mean flux terms do.

## The finding that matters: compensated summation does not work here

The textbook remedy is Kahan or Neumaier compensation, or a Dekker/Knuth two-sum. All of them work
by evaluating an expression that is *algebraically* zero but *numerically* is the low-order bits
that were dropped.

**Every form returns exactly 0.0 on both WGSL implementations.** Measured with runtime operands
loaded from a storage buffer, so nothing is constant-foldable, for `h = 0.05`, `y = 1.389e-6`, where
the true residual is 5.333e-10 (confirmed in JS `Math.fround` arithmetic):

| form | Dawn / Metal | wgpu / Metal |
|---|---|---|
| Kahan `(t - h) - y` | **0.0** | **0.0** |
| Dekker two-sum | **0.0** | **0.0** |
| via `bitcast<f32>(bitcast<u32>(...))` | **0.0** | **0.0** |
| computed in a separate compute pass, reading `h` back from a buffer | **0.0** | not tested |

A compensation buffer in this codebase is therefore **dead code that looks like protection** — the
most dangerous kind. It was written, measured to change the residual by not one bit, and removed.

**OPEN QUESTION, and it is a real one.** The separate-pass result should not be possible: the second
shader reads `h` from a buffer and has no way to know it equals `a + b`, so there is no identity
available to fold. Either the experiment was flawed (a validation error was present in the first
attempt at it and may have persisted), or something other than reassociation is happening. This is
unresolved. **Do not build on compensated summation until someone reproduces the separate-pass case
cleanly, on more than one platform.** A half-day spike; the payoff is roughly 10⁴ on the residual.

## What was tried and rejected

**Batching the source** — apply the accumulated increment once every N substeps, so there are N times
fewer roundings. On a flat bed this measured a clean 45× improvement at N = 64. It was removed
anyway, because it is not a fix and it introduced a worse bug than it addressed:

- Any run whose step count is not a multiple of N **silently drops the remainder**. At dt = 0.4,
  9,000 substeps, 9,000 mod 16 = 8 substeps of rainfall were never applied at all — a first-order
  8.9e-4 mass error wearing the costume of fp32 drift.
- Under an adaptive timestep the flush applies `N × dt_at_flush` rather than the sum of the N actual
  timesteps, which is wrong whenever dt moves.
- Across N it is a lottery rather than a bound: 16 → 3.0e-5, 64 → −1.4e-5, 256 → **+2.7e-3**. A knob
  that gets 200× worse when you turn it further the "safe" way has no error bound behind it.

**Subtracting a host-computed rain total from the comparison** — rejected as an evasion. The gate's
entire value is that its two sides are measured independently. Feeding the expected volume back into
the comparison would blind it to a wrong rate reaching the shader, a dt mismatch, rain applied on a
step the host did not count, or a dispatch grid that does not cover the domain — the exact class of
bug this test is best shaped to catch.

*A legitimate cousin was adopted*: the host reference is computed from `fl32(rainRate) * fl32(dt)`
rather than the f64 product. That compares against what the solver was actually *asked* to deliver
and removes an irreducible 1.11e-8 representation offset. It changes the reference, not the
measurement.

## Decision

1. **The gate is 2e-3 relative, and 2e-8 per substep**, set from measurement with the growth law
   guarded separately. The plan's 1e-6 is not reachable with an uncompensated fp32 accumulator.
2. **The limitation is documented in the open**, not hidden. Production 2D flood codes report mass
   errors in the 1e-4 to 1e-3 band and treat that as acceptable; we are inside it. That is a
   statement about fp32, not a licence to stop caring.
3. **The per-substep gate is the load-bearing one.** The absolute residual grows with substep count,
   so a six-hour storm at a finer timestep will drift further. If the per-substep figure moves, the
   growth law has changed and this ADR is stale.
4. **Do not reintroduce a batching knob.**

## Also fixed here

The clamp ledger counted in micrometres via `u32(x * 1e6)`. WGSL's f32→u32 conversion **truncates
toward zero**, so every deficit under 1 µm recorded exactly zero — while the limiter's own rounding
produces deficits around 1.5e-7 m. The channel read 0 because it could not represent what it was
counting, not because nothing happened. Now nanometres, with `+0.5` before the cast.

## Known accumulations that will bite next

Each is the same shape as the bug above and none is fixed:

- **Infiltration's cumulative depth `F`** (Green-Ampt / Horton). The rate decays as `F` grows, so the
  increment shrinks while `ulp(F)` stays fixed. `F` eventually stops advancing entirely and
  infiltration silently freezes at whatever rate it had reached — a physics bug that produces a
  perfectly plausible answer.
- **Capacity-limited sinks** must ledger the *realised* delta `h_before − h_after`, never the
  requested `rate × dt`, or the ledger and the field disagree by exactly the rounding.
- **Boundary-outflow accumulator** — a device-side running scalar over 10⁴–10⁵ m³ is the textbook
  stagnating accumulator, and if it is accumulated by atomics the summation order is
  nondeterministic, which breaks the replay guarantee ADR 0011 exists to protect. Reduce per step,
  accumulate on the host in f64.
- **`Clock.simTime` is an f32 accumulator.** Harmless while rainfall is constant and runs terminate
  on a host step count. Becomes a direct mass error the moment rainfall is a time-varying hyetograph
  looked up from `simTime`.
- **The `hDry` immobile film is larger than all of these** and is not a rounding problem at all.
  Every cell that never exceeds 2e-4 m holds that water permanently — against a 100 mm storm, 2e-3
  relative. Invisible in a closed basin, and it will appear as a hydrograph deficit the moment an
  outflow or a drainage sink exists. It needs its own named ledger channel before anyone can mistake
  it for solver error.
