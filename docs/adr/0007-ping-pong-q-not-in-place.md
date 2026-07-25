# ADR 0007 — Face discharge `q` is ping-ponged, never updated in place.

**Status:** accepted, 2026-07-25. **Rationale corrected 2026-07-25 after measurement** — the
decision stands, the original justification did not. See "The measurement" below.

## Context

The Bates (2010) momentum update reads only the face it writes, so an in-place update is safe. The
de Almeida (2012) θ-weighted stencil is not:

```
q^(n+1)_{i−½} = { θ·q^n_{i−½} + ((1−θ)/2)·(q^n_{i−3/2} + q^n_{i+½}) − g·ĥ·Δt·∂η/∂x }
                / { 1 + g·Δt·n²·|q^n_{i−½}| / ĥ^(7/3) }
```

It reads `q` at `i−3/2` and `i+½` — **neighbouring faces** — while writing `i−½`. In a compute
shader, neighbouring faces are processed by other invocations, possibly in other workgroups, with
no ordering guarantee. Reading and writing the same buffer is a data race.

We need θ < 1 rather than plain Bates because the de Almeida stencil exists specifically to
suppress the chequerboard instability Bates develops on smooth, low-friction surfaces — and urban
asphalt at `n ≈ 0.016–0.02` sits below the local-inertial scheme's documented validity floor of
`n ≥ 0.03`. So this is not an optional refinement; θ < 1 is the default operating regime.

## The measurement

Planning recorded a probe claiming that with `q` updated in place at θ = 0.8, **1,039,959 of
1,048,576 floats differed** between two identical runs (max deviation 7.16 × 10⁻⁷ m), against zero
differences at θ = 1.0.

**That result did not reproduce, and the reason is more useful than the claim.**

Attempting the in-place binding on this machine (Apple M1 Max, macOS 26.5.2) produced **zero
differing floats at every size tested** — 512², 1024² and 2048², at 300 and 1000 steps, under both
Dawn and wgpu. Not because the race is benign, but because **the dispatch never ran**. Binding one
buffer as both `read-only-storage` and `storage` within a single synchronisation scope is a WebGPU
validation error, and both implementations reject it:

> **Dawn:** `[Buffer "state.qx[0]"] usage (Storage(read-write)|Storage(read-only)) includes writable
> usage and another usage in the same synchronization scope.`
>
> **wgpu:** `Attempted to use Buffer with 'state.qx[0]' label with conflicting usages. …
> BufferUses(STORAGE_READ_WRITE) is an exclusive usage and cannot be used with any other usages
> within the usage scope.`

So the corrected finding is: **this class of race is not merely discouraged, it is unrepresentable.**
The API refuses to express it. The ping-pong is enforced by the platform, and the planning figure
should be treated as unverified — most likely it measured a differently-structured kernel, and it
should not be quoted.

## Decision

**`qx` and `qy` are double-buffered and ping-ponged every substep.** The momentum pass reads
generation `n` and writes generation `n+1`; the two are never the same allocation.

`h` is also ping-ponged, for the same reason in the continuity pass.

## Consequences

- Memory cost: two extra full-grid f32 fields. At 2048² that is 2 × 16 MiB. Accepted without
  argument — see the buffer budget in `packages/solver/src/gpu/buffers.ts`.
- Two parity bind groups are created once at construction and swapped by index each substep, rather
  than being rebuilt per step. Bind group creation in the hot loop would cost more than the memory.
- **`bench/cases/tier0/determinism.ts` runs the scenario three times at θ = 0.8 and requires zero
  differing floats**, plus a **structural control** that attempts the aliased binding and asserts
  WebGPU *raises a validation error*. The control asserts only that an error is raised, never its
  wording: Dawn and wgpu phrase it completely differently, and matching on text would turn the gate
  into a portability trap.
- **The determinism gate still earns its place**, on narrower grounds than originally claimed.
  WebGPU validation covers the case where two *different* bindings alias one buffer. It cannot cover
  a race *within* a single `read_write` binding, where an invocation reads a neighbour's element
  rather than its own — which is a shape we could easily write by accident in a future pass.
  Determinism-under-repeat remains the only cheap detector for that.
- It is deliberately distinct from "the answer changed" (a golden-hash comparison): a determinism
  failure on the *same device* is unambiguously a race, whereas a golden mismatch across devices
  usually is not.
- The same reasoning applies to any future pass that reads a neighbour of what it writes. The rule
  in review is: **if a kernel indexes a buffer at anything other than its own invocation id while
  also writing it, it needs a second buffer.**

## Why not the alternatives

- **A workgroup barrier.** Barriers synchronise within a workgroup, not across them. The stencil
  crosses workgroup boundaries by construction.
- **Staging the neighbours in workgroup shared memory.** Works only for the interior of a tile and
  needs halo handling; it trades a correctness property for an optimisation we have no evidence we
  need. Throughput measurement says performance is not the binding constraint.
- **Keeping θ = 1 and living with Bates.** Puts the default configuration inside the known
  chequerboarding regime for exactly the surface type — smooth urban asphalt — the product is about.

## References

- de Almeida, Bates, Freer & Souvignet (2012), *Water Resour. Res.* 48, doi:10.1029/2011WR011570.
- Bates, Horritt & Fewtrell (2010), *J. Hydrol.* 387(1–2), 33–45.
- The θ default for `n ≈ 0.016–0.02` at Δx = 2 m has no published value; M2 sweeps it and M7
  re-sweeps against EA Test 8A. It is the largest remaining numerical unknown in the project.
