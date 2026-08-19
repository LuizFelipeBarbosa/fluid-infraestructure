# climate-simulator

An interactive 3D simulator for extreme rainfall over real urban terrain. You load a city, choose a
storm, and watch where water goes — with tunable rainfall return period, ground absorption, and
drainage capacity.

First city: São Paulo. Goal: any region on Earth.

> **This is not for navigation, regulatory, permitting, or other legal purposes.**
> It is an exploratory and educational tool for understanding *relative* flood sensitivity — how the
> pattern of flooding responds to storm intensity, infiltration, and drainage. It is not a hazard map,
> it will never answer "will my house flood", and it does not model sewer network hydraulics,
> culverts, blocked inlets, reservoir operation, groundwater, or backwater from the Tietê.
> See [docs/NOT-MODELLED.md](docs/NOT-MODELLED.md) and the
> [validation report](docs/validation/index.html).

## What it actually is

A **2D shallow-water solver** — the Bates/Horritt/Fewtrell (2010) local-inertial scheme with the
de Almeida (2012) θ-stencil — running in **WebGPU compute shaders**, over a **bare-earth digital
terrain model** on a metric grid. Same governing equations as LISFLOOD-FP, SFINCS and Wflow.jl.
The simulation state never leaves the GPU, so rendering is free.

The physics is verified against analytic solutions (SWASHES) and the UK Environment Agency 2D
benchmark suite, and cross-checked against the City of São Paulo's own FCTH flood models. Every
result carries its full parameter set and its provenance.

## Shape of the repo

| Path | What |
|---|---|
| `spec/` | The bundle format. Normative, owned by neither half. TS types are generated from it; Python validates against it. |
| `packages/solver/` | The physics. Depends on `GPUDevice` and nothing else — no DOM, no three.js. |
| `packages/viewer/` | three.js rendering. A guest: it receives our device, it does not create it. |
| `packages/app/` | The only package that knows a human exists. |
| `bench/` | Headless validation under Deno/wgpu **and** Node/Dawn. Imports the shipping `.wgsl` verbatim. |
| `py/climatesim/` | The preprocessing CLI: fetch → reproject → condition → derive → package. |
| `docs/adr/` | One immutable file per irreversible decision. |

## Quick start

```sh
just setup          # uv sync + pnpm install
just bench hello    # prove WebGPU works headlessly under both runtimes
just bench tier0    # prove the physics is right before trusting a single pixel

just prepare --preset sao-paulo-city             # ANADEM -> bundles/…csb (whole city, 40 km, no key)
just sim  bundles/sao-paulo-city-anadem-10m.csb  # 70 mm/h x 60 min, headless, mass-checked
just view bundles/sao-paulo-city-anadem-10m.csb  # same run + a local 3D replay (opens in a browser)
```

There is no live viewer yet; `just sim` is the headless runner — it rains on a bundle, asserts the
mass ledger closes, and prints the depth-band summary and its caveats. `just view` additionally
writes a self-contained HTML replay (orbit camera, time scrubber, landmark labels) next to the
bundle — precomputed frames, not the live M1a viewer.

## Design notes

The full implementation plan, the research digest it is built on, and the architecture decision
records are in [`docs/design/`](docs/design/) and [`docs/adr/`](docs/adr/).

Two rules are load-bearing rather than stylistic, and CI enforces both:

1. **`packages/solver/` may not import three.js or touch the DOM.** If this leaks, the benchmarks stop
   testing the shipping code and the entire verification story becomes theatre.
2. **`bench/` may not contain `.wgsl` files.** The benchmarks import the shipping shaders; a copied
   shader means they validate a fork.

## Licence

MIT for the code. Datasets carry their own terms — see [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md).
