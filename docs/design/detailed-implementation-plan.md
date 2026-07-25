# Extreme-Climate Simulator — Merged Implementation Plan

Interactive 3D urban extreme-rainfall (pluvial) flood simulator. First city: São Paulo.
WebGPU, GPU-resident, local-inertial (Bates 2010 + de Almeida 2012 θ) shallow-water solver on a
metric grid over a bare-earth DTM, fed by a versioned static bundle built by a Python CLI.

This merges three independent designs (verification-first / vertical-slice-first / engine+extension).
Where they conflicted I picked, and the pick is marked **[PICK]** with a one-line reason.

---

## 0. The five contested questions, answered up front

**Q1. Does the first milestone build the verification harness or the visible vertical slice?**

**[PICK] The harness. Week 1 renders nothing.** This is not a taste call — Design 1 ran the code and
its determinism probe caught a real read-write race *in the first solver kernel it wrote*: with θ=0.8
the de Almeida stencil read `qx[i±1]` from the buffer it was writing, and 1,039,959 of 1,048,576
floats differed between two identical runs. Max deviation 7.16×10⁻⁷ m. It does not crash, does not
NaN, does not visibly change the animation, and compounds over 22,500 steps. A vertical slice would
have shipped it and it would have been found — if ever — in month four, buried under a renderer.
The other week-1 unknown, fp32 lake-at-rest at 800 m, is a project-*killer* costing half a day to
answer. You do not defer a half-day answer to a project-killing question behind two weeks of
plumbing.

**But Design 1's "renderer seventh, six weeks with no pixels" is rejected.** That argument conflates
two different objects. "A picture" is a flat grid mesh + vertex-texture-fetch displacement + a 30-line
flat-blue water shader — two days, and it retires two live platform risks (three.js device handoff;
~45% of compat devices support zero storage buffers in the vertex stage) that get *more* expensive to
retire the longer you wait. "The render stack" is CDLOD + Beer-Lambert + screen-space refraction +
flow-map advection + street camera — three weeks, and nothing depends on it.

**Resolution: split them. M0 (week 1) = harness, no pixels. M1 (week 2) = the thin visible slice on
Copernicus GLO-30. M9 (weeks 17–20) = the render stack.** M1 is *cheap because M0 exists* — the
solver already runs headless, so putting it behind three.js is a device handoff and a mesh.

**Q2. How much extension-point machinery is justified before the second hazard exists?**

Design 3's argument ("snowmelt becomes 4 days instead of a rewrite") is true and irrelevant —
snowmelt is worth nothing here. The correct argument is different and stronger: **the second, third
and fourth forcings all exist inside v1's own validation suite, before week 8.** Rain, infiltration
and the drainage sink are three. EA Test 2 needs an inflow hydrograph on a 100 m line. EA Test 8A
needs uniform rain *and* a 5 m³/s point source simultaneously. That is six users of one interface,
all required for the credibility gate.

**[PICK] Build these on day 4 of week 1, and nothing else:**
- The `Forcing` struct with all **six** mode constants declared, **two** implemented. Declaring all
  six costs an hour and stops the interface being silently shaped around rain alone.
- The `region: u16` bundle layer + `regions[]` manifest array. This is what makes inflow / outlet /
  sea / detention one mechanism; EA Test 2 needs it at week 5.
- `subgrid.wgsl` with three identity functions (`cellVolume`, `volumeToDepth`, `faceConveyance`)
  that `continuity.wgsl` actually calls, so continuity operates on **volume** not depth. Ten minutes
  now; it is the only thing in the plan that is a genuine rewrite if skipped.
- `SolverStatics` split from `Solver` (statics shared, state per-instance) — otherwise compare mode
  is a bind-group refactor of every pass.
- `layers[].tiling: null` with **both** loader branches written (~30 lines).

**Refused as premature:** the four unimplemented Forcing modes' bodies; the landslide LUT columns;
`diag_geotech.wgsl`; the FieldRegistry/Overlay abstraction (there is exactly one field to render in
week 2 — build the registry in M9 when there are four).

**Q3. Global 30 m first or São Paulo LiDAR first?**

**[PICK] GLO-30 first, by a wide margin.** Verified live during planning:
`Copernicus_DSM_COG_10_S24_00_W047_00_DEM.tif` → HTTP 200, `Accept-Ranges: bytes`, no key, no quota,
one COG with 1024² internal tiles. In the same session `geosampa.prefeitura.sp.gov.br` returned a
connection failure. GeoSampa is ~1,390 separate HTTP downloads for a 400 km² AOI through an ASPX
endpoint whose `arq` parameter needs a literal backslash percent-encoded as `%5C`, with no bulk
archive, an **unresolved vertical datum** (orthometric vs SIRGAS 2000 ellipsoidal — a several-metre
error, larger than every depth being simulated) and an **unresolved reuse licence**.

Two conditions on this pick, both non-negotiable: the bundle carries
`quality.fidelityTier = "screening"` and it is rendered on screen and burned into every screenshot;
and M1's slice is honestly a *plumbing* demo, not a product demo — 30 m resampled to 10 m cannot
resolve a kerb, a street canyon or a sag point, which is the entire physical mechanism of urban
pluvial flooding. LiDAR lands at M7 (weeks 12–14), behind a one-time mirror step so the prepare path
never touches GeoSampa again.

**Q4. Does Rust/WASM earn its place?**

**[PICK] No. Not v1, not v2.** All four candidate niches evaluated and rejected:
a native `wgpu` benchmark runner is unnecessary because **Deno 2.9.3 is already installed and its
WebGPU was probed working headless on this machine**, running the identical WGSL text through one
fewer host language; there is no shared solver core to share because the solver core *is* the WGSL;
a WASM bundle reader is strictly slower than `fetch → DecompressionStream('gzip') → new Float32Array`
(one extra copy across the heap boundary); there is no heavy client-side compute. Cost if added
anyway: ~2 weeks of setup, a second CI toolchain, `wasm-bindgen` glue, a permanent contributor tax.
Buys: nothing measurable.

**The two triggers that would reverse it, written into `docs/adr/0005-no-rust.md` so the question is
answered once:** (i) browser-side streaming LAZ decode (explicitly out of scope); (ii) a Tauri 2
desktop host for offline city-scale runs — and there Rust is a *host*, not numerics, and the WGSL
ports across unchanged.

**Q5. Headless GPU benchmarking — achievable, and does it gate the plan?**

**Achievable, verified, and it does not gate.** `npm i webgpu@0.4.0` (Dawn node bindings; maintained
by the Dawn team) installs and runs on this machine with `timestamp-query` and
`core-features-and-limits`, and `node_modules/webgpu/dist/` ships `darwin-universal`, `linux-arm64`,
`linux-x64`, `win32-x64`. Deno 2.9.3 ships WebGPU on wgpu-rs independently. Two independent WGSL
implementations means **cross-implementation differential testing is free**.

It does gate the *credibility claim*, and the mechanism matters:

| Tier | Runner | Gate type |
|---|---|---|
| Tier 0 (C-property, mass, determinism), Tier 1 (SWASHES) | `ubuntu-latest` + Dawn/**lavapipe** (software, fully deterministic) | **exact hash**, every push |
| Same, on `macos-14` Apple GPU | Dawn native | numeric tolerance, every push |
| Differential | Deno/wgpu vs Node/Dawn | L∞ ≤ 1e-4 m, nightly |
| Tier 2 (EA), Tier 4 (SFINCS), perf | dev machine via `just verify` | committed results JSON + **shader-hash staleness check in CI** |

That last row is the load-bearing honesty mechanism: a shader change with unrefreshed benchmark
results **fails the build**. "Validated" becomes a claim you can defend rather than one you made once.

---

## 1. Architecture summary

Four boundaries. Everything else is a consequence.

**B1 — The solver depends on `GPUDevice` and nothing else.** `packages/solver` imports no three.js,
no DOM, no bundle format, no UI. Constructor takes a device, plain-number config, and typed arrays.
The *identical* WGSL and TypeScript run in Chrome, Safari, Node/Dawn and Deno/wgpu. There is no "test
build" of the physics. Enforced by `dependency-cruiser` in CI. If this leaks, the whole verification
story becomes theatre.

**B2 — `spec/` is top-level and belongs to neither half.** `spec/csb-1.schema.json` is the single
normative artefact. TS types are generated from it; Python pydantic models validate against it; a CI
job regenerates both and fails on any diff. If the schema lives inside `py/` or `packages/`, that
half owns it and the other drifts.

**B3 — We own the `GPUDevice`; three.js is a guest.** `three.js` `WebGPUBackend.js` requests
`featureLevel: 'compatibility'` and `requiredLimits: {}`, and force-disables MSAA in compat mode
(issue #29865 closed as not-planned). In compatibility mode ~45% of devices support **zero** storage
buffers in the vertex stage. We call `requestAdapter`/`requestDevice` ourselves with limits derived
from `adapter.limits`, then hand the device to `new WebGPURenderer({ device })`. Verified against
r185 by source reading: `WebGPUBackend.js:209` only takes the compat path when no device is passed;
`:250` accepts ours; `:254` clears `compatibilityMode` when `core-features-and-limits` was requested.
**No fork needed.** If three.js ever becomes an obstacle we delete it and keep the physics; the
reverse is not true.

**B4 — The Forcing is the hazard boundary.** Rain, infiltration, storm drains, river inflow, sea
stage, detention basins and snowmelt are one 32-byte WGSL struct with a 6-value mode enum, dispatched
from one `switch` in `sources.wgsl` — a pass the hydraulics never touches. Every Forcing books its
volume into exactly one ledger channel; **a hazard that does not conserve mass cannot be merged**,
enforced by test. That invariant is what stops extension points from degrading the core.

```
 Python (py/climatesim)            spec/csb-1.schema.json           Browser (packages/*)
 ─────────────────────             ──────────────────────           ────────────────────
 sources → warp → condition                 ▲                       bundle/load  →  GPUBuffers
   → derive → encode  ──────►  x.csb  ──────┘  ├── validated ──────►  solver (WGSL, headless)
                              (dir of                                    ├─ momentum_x/_y
                               .gz blobs)                                ├─ limiter (Mei K)
                                                                         ├─ continuity (volume)
 bench/ (Deno + Node/Dawn) ─── imports the SHIPPING .wgsl verbatim ──►   ├─ sources (Forcings)
   tier0/1/2/3/4 + perf                                                  └─ reduce_hmax → clock
                                                                    viewer (three.js, guest)
                                                                    app (the only DOM/human layer)
```

Grid: **Δx = 2 m default, 2048² = 4.1 × 4.1 km**, hard cap 4096² with raised limits, screening tiers
at 5/10/30 m. State as separate `r32float` storage **buffers**, ping-ponged — never packed `vec4`,
which at 4096² is exactly 268,435,456 B = 256 MiB = the default `maxBufferSize` *and* 2× the default
`maxStorageBufferBindingSize`, i.e. it dies at precisely the target grid size.

---

## 2. Repo layout

```
climate-simulator/
├── LICENSE                             # MIT. GPL tools are subprocesses, never linked (§9.4)
├── README.md                           # thesis + honesty posture, first screen
├── CLAUDE.md                           # repo conventions for future agent sessions
├── justfile                            # the only entrypoint anyone memorises
├── package.json                        # pnpm workspaces: packages/*, bench
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .python-version                     # 3.13   (§9.2)
├── .github/workflows/
│   ├── ci.yml                          # lint, unit, tier0, tier1, golden-hash, spec-sync
│   ├── differential.yml                # Dawn vs wgpu, nightly
│   ├── perf.yml                        # throughput regression, nightly, self-hosted M1 Max
│   └── py314.yml                       # continue-on-error: tracks when 3.14 becomes viable
│
├── spec/                               # ★ B2. Owned by neither half.
│   ├── csb-1.schema.json               # normative bundle manifest schema
│   ├── csb-1.md                        # prose spec + byte layouts + versioning policy
│   ├── scenario-1.schema.json          # save / share / compare
│   └── fixtures/
│       ├── minimal.csb/                # 64×64 hand-built bundle, ~40 KB, COMMITTED
│       ├── manifest-golden.json
│       └── hyetograph-golden.json      # cross-language vectors (Python ↔ TS)
│
├── packages/
│   ├── solver/                         # ★ B1. Zero runtime deps. No DOM, no three.js.
│   │   ├── src/
│   │   │   ├── index.ts                # export { Solver, SolverStatics, Ledger, Flags, Forcing }
│   │   │   ├── gpu/
│   │   │   │   ├── device.ts           # ★ B3: adapter.limits → requiredLimits → device
│   │   │   │   ├── buffers.ts          # every GPUBuffer, sized + logged as a budget table
│   │   │   │   ├── layouts.ts          # explicit bind group layouts. NEVER auto-derived.
│   │   │   │   ├── pipelines.ts        # compile + hot-recompile against the same layouts
│   │   │   │   └── timing.ts           # timestamp-query + resolveTimestampsAsync
│   │   │   ├── SolverStatics.ts        # z, dzx, dzy, params, region — SHARED across Solvers
│   │   │   ├── Solver.ts               # class; owns h/qx/qy/Fcum/Pcum. Two = compare mode.
│   │   │   ├── clock.ts                # GPU-resident dt; frame-independent step schedule
│   │   │   ├── Ledger.ts               # i64 hi/lo GPU accumulators + fp64 CPU mirror
│   │   │   ├── Flags.ts                # validity-envelope bitfield + histogram
│   │   │   ├── forcing/
│   │   │   │   ├── Forcing.ts          # ★ B4 the interface (§6.6)
│   │   │   │   ├── hyetograph.ts       # alternating block, Chicago r = 0.375
│   │   │   │   ├── idf.ts              # Martinez & Magni 1999; PXR-4 fallback
│   │   │   │   ├── rain.ts  infiltration.ts  drainage.ts
│   │   │   │   └── fluvial.ts  coastal.ts  detention.ts  snowmelt.ts   # M13/M14, stubs in v1
│   │   │   └── shaders/                # ← bench/ imports these VERBATIM
│   │   │       ├── common.wgsl         # SimParams, Grid, idx(), LUT decode, constants
│   │   │       ├── init_faces.wgsl     # one-time: dzx, dzy from z (exact — §6.2)
│   │   │       ├── subgrid.wgsl        # v1 identities; v2 Casulli/Volp tables
│   │   │       ├── momentum_x.wgsl     # 6 storage bindings
│   │   │       ├── momentum_y.wgsl     # 6
│   │   │       ├── limiter.wgsl        # Mei K positivity, 6
│   │   │       ├── continuity.wgsl     # fluxes only, operates on VOLUME, 6
│   │   │       ├── sources.wgsl        # ALL Forcings, 8. The hazard extension point.
│   │   │       ├── reduce_hmax.wgsl    # 2-stage tree → clock.dt, GPU-resident
│   │   │       ├── diag.wgsl           # vmag, hmax, tArrive, Froude flags
│   │   │       └── blit.wgsl           # h/overlay → r32float storage texture (vertex stage)
│   │   └── test/unit/                  # pure TS, no GPU
│   │
│   ├── bundle/                         # ★ B2 TS side. Only dep: zod.
│   │   └── src/{types.ts,load.ts,pack.ts,capability.ts,verify.ts}
│   │        # types.ts is GENERATED from spec/. Do not hand-edit.
│   │
│   ├── viewer/                         # three.js. Consumes {device, buffers, grid}, not Solver.
│   │   └── src/
│   │       ├── Viewer.ts               # WebGPURenderer({ device }) — device from solver
│   │       ├── terrain/{FlatGrid.ts,CDLOD.ts,terrain.wgsl}
│   │       ├── water/{WaterSurface.ts,water_deep.wgsl,water_film.wgsl}
│   │       ├── overlay/{FieldRegistry.ts,Overlay.ts,overlay.wgsl}
│   │       ├── camera/{OrbitCamera.ts,StreetCamera.ts,CameraPath.ts}
│   │       └── shot.ts                 # deterministic screenshot entry point
│   │
│   └── app/                            # the ONLY package that knows a human exists
│       ├── index.html
│       └── src/
│           ├── main.ts
│           ├── state/store.ts          # URL-serialisable; UI state only, never sim state
│           ├── scenario/{Scenario.ts,url.ts,compare.ts}
│           └── ui/{ControlPanel,Hyetograph,LedgerHUD,ValidityHUD,PerfPanel,
│                   HonestyBanner,ProvenancePanel,ProvenanceStamp,DepthLegend,Probe}.ts
│
├── bench/                              # ★ headless validation. The reason there is no Rust.
│   ├── deno.json
│   ├── run.ts                          # deno run --unstable-webgpu bench/run.ts <case>
│   ├── node.ts                         # same cases under webgpu@0.4.0 (Dawn)
│   ├── harness/
│   │   ├── device.ts                   # SAME limit policy as packages/solver/src/gpu/device.ts
│   │   ├── loadWgsl.ts                 # imports packages/solver/src/shaders/*.wgsl VERBATIM
│   │   ├── metrics.ts                  # L1/L2/L∞, CSI, RMSE, front position, hit rate
│   │   ├── golden.ts                   # BLAKE3 + .npy; GOLDEN_REASON= guard on accept
│   │   ├── determinism.ts              # N-repeat bit-compare race detector
│   │   ├── differential.ts             # Dawn vs wgpu diff
│   │   └── report.ts                   # → docs/validation/results/*.json
│   └── cases/
│       ├── tier0/{lake_at_rest,lake_over_dry_bump,closed_basin,determinism,nodata_nan}.ts
│       ├── tier1/{swashes_rain_plane,swashes_macdonald,swashes_thacker,ritter_pinned}.ts
│       ├── tier2/{ea_test2,ea_test8a}.ts
│       ├── tier4/{sfincs_compare,null_models}.ts
│       └── perf/{throughput,workgroup_sweep,theta_sweep}.ts
│
├── py/                                 # ── PREPROCESSING ──
│   ├── pyproject.toml                  # uv workspace member
│   └── climatesim/
│       ├── cli.py                      # typer: prepare | validate | inspect | fetch | fixture | serve
│       ├── service.py                  # prepare(BuildRequest) -> BundlePath. The HTTP seam.
│       ├── grid.py                     # Grid dataclass, affine, snap, ≤4096² hard refusal
│       ├── crs.py                      # query_utm_crs_info + LAEA fallback
│       ├── sources/
│       │   ├── base.py                 # RasterSource protocol: covers / read_window / provenance
│       │   ├── resolver.py             # priority chain, data not code
│       │   ├── copernicus_glo30.py     # /vsis3/, AWS_NO_SIGN_REQUEST=YES
│       │   ├── anadem.py               # OpenTopography OTSDEM.082025.4674.1 (EPSG:4674!)
│       │   ├── geosampa.py             # LAZ enumeration, %5C, resumable local mirror
│       │   ├── worldcover.py  ghsl.py  gcn250.py  hysogs.py
│       │   ├── overture.py             # buildings (GeoParquet via pyarrow)
│       │   ├── osm_roads.py            # drainage-sink mask
│       │   └── landsat_lst.py          # M14. Heat overlay. Not a simulation.
│       ├── raster/
│       │   ├── warp.py                 # ONLY warp_continuous() and warp_categorical(). No generic warp.
│       │   ├── vertical_datum.py       # registry; RAISES on unknown datum
│       │   └── window.py               # windowed /vsis3/ COG reads
│       ├── condition/
│       │   ├── voidfill.py             # ← THIS is what water runs on
│       │   ├── priority_flood.py       # ours, numba, ~80 lines (RichDEM is dead; pysheds is GPL)
│       │   ├── breach.py               # Lindsay 2016 selective breach
│       │   ├── hydro_enforce.py        # burn culverts — trap #2
│       │   └── delta.py                # (conditioned − raw), shipped as a diagnostic
│       ├── derive/
│       │   ├── tables.py               # TR-55 CN, Rawls ψ/Ks/porosity, WorldCover→n. Versioned.
│       │   ├── manning.py  curve_number.py  soil.py  drainage.py
│       │   ├── idf.py                  # martinez_magni + pxr4
│       │   ├── regions.py              # outlet / inflow / sea / basin region ids
│       │   └── landslide.py            # M12: c', φ', γ_s LUT columns
│       ├── lidar/{tiles.py,mirror.py,grid_ground.py}   # laspy + lazrs. No PDAL.
│       ├── bundle/{manifest.py,encode.py,writer.py,reader.py}
│       └── validate/
│           ├── swashes.py              # analytic generators → .npy
│           ├── ea_test2_gen.py         # ★ generates EA Test 2 analytically. No data request.
│           ├── ea_test8a_pack.py       # packs the requested EA data
│           ├── null_models.py          # lowest-k%, constrained bathtub, HAND
│           └── point_scoring.py        # hit rate + bootstrap CI. NEVER CSI against points.
│
├── fixtures/bundles/                   # COMMITTED. The app works with zero Python, zero network.
│   ├── sp-aricanduva-10m-512/          # ~2 MB, the dev default
│   └── README.md                       # exact CLI invocation that produced each
│
├── tools/
│   ├── ea-data-request.md              # the email to send on Day 1
│   ├── geosampa-questions.md           # the four blocking questions
│   └── sfincs/docker-compose.yml       # GPL at arm's length, subprocess only
│
├── docs/
│   ├── adr/                            # one immutable file per irreversible decision
│   │   ├── 0001-local-inertial-not-full-swe.md
│   │   ├── 0002-webgpu-only-no-webgl2-solver.md
│   │   ├── 0003-h-and-face-delta-never-absolute-z.md      ← load-bearing
│   │   ├── 0004-own-gpudevice-handed-to-threejs.md
│   │   ├── 0005-no-rust.md
│   │   ├── 0006-forcing-as-the-hazard-interface.md
│   │   ├── 0007-ping-pong-q-not-in-place.md               ← load-bearing
│   │   ├── 0008-python-313-pin-and-the-richdem-replacement.md
│   │   └── 0009-glo30-before-lidar.md
│   ├── NOT-MODELLED.md                 # ships in the UI, permanent, non-dismissable
│   ├── hazards/                        # one page per hazard incl. the refusals (wind.md)
│   └── validation/
│       ├── index.html                  # GENERATED public benchmark page, linked from the banner
│       └── results/*.json              # COMMITTED benchmark outputs + shader hashes
│
├── bundles/                            # gitignored
└── data/                               # gitignored source cache
```

**Why these lines.** Each boundary is drawn where a *different failure mode* lives.
`solver`↔`viewer` separates physics bugs from graphics bugs. `spec/` separates projection/datum bugs
(Python) from decode bugs (TS), with a round-trip test straddling them. `bench/` is a peer of
`packages/`, not a child of `solver/test`, because it must run when nothing else exists — which is
literally true for week 1. `app` is the only package that knows a human exists, so the honesty layer
(banner, refusal to do address search, parameter stamping) is reviewable as a unit.

**Two lint rules that are load-bearing, not hygiene:**
`packages/solver/**` may not import three.js or touch `document` (`eslint no-restricted-imports`);
`bench/**` may not contain `.wgsl` files (a copied shader means the benchmarks stop validating the
product and the whole tier structure becomes theatre).

---

## 3. Bundle format — `csb/1`

**Design principle: the wire format is optimised for compression; the GPU format is optimised for the
bind-group budget; the loader converts between them. They are deliberately different.**

Extension `.csb`. A **directory**, not an archive — works unchanged as a local path, an S3 prefix or
a static web root, and allows lazy per-layer fetch.

### 3.1 Layout

```
aricanduva-2m-2048.csb/
├── manifest.json          # the only file with a versioned schema
├── provenance.json        # every source URL, checksum, fetch time, licence, attribution
├── checksums.txt          # sha256 of every blob
├── layers/
│   ├── z.f32.gz           # elevation, DATUM-RELATIVE f32. See §3.3 — do not quantise.
│   ├── lc.u8.gz           # land-cover index into manifest.luts.landcover (NOT the raw WorldCover code)
│   ├── hsg.u8.gz          # hydrologic soil group (0=A,1=B,2=C,3=D,255=unknown)
│   ├── imp.u8.gz          # GHSL built-surface fraction × 255
│   ├── flags.u8.gz        # bitfield, §3.4
│   ├── region.u16.gz      # forcing region id, 0 = none
│   ├── bheight.u16.gz     # OPTIONAL, render only (m = raw × 0.05). Never enters hydraulics.
│   └── dep_delta.f32.gz   # OPTIONAL diagnostic: conditioned − raw
├── vectors/buildings.pmtiles     # OPTIONAL, render only
└── preview/{hillshade.png,thumb.webp}
```

Every blob is a flat, **row-major, C-order, little-endian** array of `ny × nx` elements. No header,
no padding. **Origin top-left (north-west); row 0 is northmost; `yAxis: "down"`.** Stated once,
asserted in both readers. This is the single most common silent-flip bug in geospatial pipelines.

Compression: **gzip**, decoded with `res.body.pipeThrough(new DecompressionStream('gzip'))`.
**[PICK] gzip over zstd** — `DecompressionStream('zstd')` is not universally available and would
force a bundled `fzstd` fallback onto the critical path for ~15% size. Not worth a dependency.

### 3.2 Layer table (2048² example)

| Layer | dtype | Raw | ~gz | Normative | Notes |
|---|---|---|---|---|---|
| `z` | `f32` | 16.8 MB | ~9 MB | **yes** | `z_true = z + grid.datumOffsetM` |
| `lc` | `u8` | 4.2 MB | ~150 KB | yes | index into `luts.landcover` |
| `hsg` | `u8` | 4.2 MB | ~50 KB | yes | |
| `imp` | `u8` | 4.2 MB | ~1 MB | yes | GHSL fraction × 255 |
| `flags` | `u8` | 4.2 MB | ~200 KB | yes | §3.4 |
| `region` | `u16` | 8.4 MB | ~30 KB | yes | ids declared in `manifest.regions[]` |
| `bheight` | `u16` | 8.4 MB | ~700 KB | no | render only |
| `dep_delta` | `f32` | 16.8 MB | ~2 MB | no | diagnostic overlay |
| **normative total** | | **42 MB** | **~10.5 MB** | | one-time, `immutable`, cacheable |

**[PICK] Categorical layers on the wire; parameters in the manifest LUTs; evaluation on the GPU.**
Do not bake `n`, `CN` or `Ksat` into rasters. Three reasons: `lc.u8.gz` is 150 KB where a
`manning_u16` raster is megabytes; the UI can move a "roughness ×1.2" slider with no refetch; and a
bundle can be traced to the exact table revision via `provenance.parameterTables`.

### 3.3 The layer we deliberately do NOT ship, and the one we refuse to quantise

**Face Δz is computed on the GPU at load, once, in `init_faces.wgsl`, and never shipped.** Sterbenz's
lemma makes `z_i − z_j` *exact* in fp32 when the operands are within a factor of two — which, with
`datumOffsetM` subtracted, adjacent urban cells always are. So GPU-computed Δz is **bit-identical**
to shipped Δz and saves 33 MB of wire.

**`z` MUST be f32 and datum-relative, and MUST NOT be u16-quantised.** This is in bold in
`spec/csb-1.md` because it is the easiest way for a future contributor to silently break the solver:
u16-quantise-then-difference re-introduces exactly the cancellation the whole design avoids. A u16
heightmap is a *render* asset only and never enters hydraulics. The saving would be 4 MB gzipped;
the cost is a silent, plausible-looking wrong answer.
**[PICK] over Design 2's u16 `z`** — the failure is silent and the saving is small.

### 3.4 `flags` bitfield

```
bit 0  BUILDING       no-flow in BLOCK mode; faces touching it carry q = 0
bit 1  ROAD           drainage-sink eligible
bit 2  PERM_WATER     EXCLUDED from the h_max reduction (trap #13)
bit 3  NODATA         outside the valid DEM; treated as BUILDING but reported separately
bit 4  DOMAIN_EDGE    open boundary unless manifest.boundary says otherwise
bit 5  DRAIN_SERVED   within manifest.hydrology.drainage.serviceRadiusM of a drainage line
bit 6  CONDITIONED    modified by hydro-enforcement / breach
bit 7  FR_WATCH       low-n cell where Fr > 1 is expected; UI flags rather than hides
```

### 3.5 `manifest.json`

```jsonc
{
  "csbVersion": "csb/1",
  "bundleId": "sha256:9f2c…",              // content hash of manifest + all normative blobs
  "createdAt": "2026-07-25T14:02:11Z",
  "generator": { "name": "climatesim", "version": "0.4.2", "gitSha": "a3f19c2",
                 "gdal": "3.12.4", "proj": "9.7.1" },

  "aoi": { "name": "Aricanduva — Jd. Colorado", "cityId": "br-sao-paulo",
           "bboxWgs84": [-46.5312, -23.5804, -46.4901, -23.5412] },

  "grid": {
    "nx": 2048, "ny": 2048,
    "dx": 2.0, "dy": 2.0,                  // MUST be equal in csb/1. Anisotropy is a spec error.
    "originX": 342180.0, "originY": 7392640.0,   // projected coords of cell (0,0) CENTRE
    "yAxis": "down",
    "crs": { "epsg": 31983,
             "wkt2": "PROJCRS[\"SIRGAS 2000 / UTM zone 23S\", …]",   // full WKT2, always present
             "selectedBy": "pyproj.database.query_utm_crs_info",
             "scaleFactorAtCentre": 0.99963, "maxScaleErrorPpm": 412 },
    "verticalDatum": { "epsg": 3855, "name": "EGM2008 height",
                       "confidence": "verified",       // verified | offset-applied | unresolved
                       "offsetAppliedM": 0.0, "offsetSource": null },
    "datumOffsetM": 742.0                  // z_true = z + this. See §3.3.
  },

  "layers": [
    { "id": "z", "path": "layers/z.f32.gz", "dtype": "f32", "encoding": "gzip",
      "shape": [2048, 2048], "tiling": null, "sha256": "…", "role": "hydraulic",
      "units": "m", "nodata": null, "stats": { "min": -18.4, "max": 96.2, "mean": 31.7 } },
    { "id": "flags", "path": "layers/flags.u8.gz", "dtype": "u8", "encoding": "gzip",
      "shape": [2048, 2048], "tiling": null, "sha256": "…", "role": "hydraulic",
      "bitfield": { "BUILDING":0,"ROAD":1,"PERM_WATER":2,"NODATA":3,
                    "DOMAIN_EDGE":4,"DRAIN_SERVED":5,"CONDITIONED":6,"FR_WATCH":7 } }
    // … lc, hsg, imp, region, bheight, dep_delta
  ],

  "luts": {
    "landcover": [
      { "idx":0, "worldcover":10, "name":"Tree cover", "n":0.12, "cnByHsg":[30,55,70,77],
        "cKpa":5.0, "phiDeg":30, "gammaKnM3":17.0 },
      { "idx":4, "worldcover":50, "name":"Built-up", "nHigh":0.05, "nLow":0.15,
        "nByImpervious":true, "cnByHsg":[77,85,90,92], "cKpa":2.0, "phiDeg":32, "gammaKnM3":19.0 }
      // … all 11 WorldCover v200 classes. 1D values reduced 15–30% for a 2D solver.
    ],
    "hsgKsatMmH": [117.8, 29.9, 7.6, 1.0],           // Ksat FLOOR by A/B/C/D
    "greenAmpt": { "psiMm": [...], "ksMmH": [...], "porosity": [...] }   // Rawls 1983, toggle only
  },

  "hydrology": {
    "idf": { "family": "martinez_magni_1999",
             "citation": "Martinez & Magni (1999) DAEE-USP; gauge IAG-USP / DAEE E3-035 / ANA 02346059, 1931–1994",
             "form": "i_mm_per_min = 39.3015*(t+20)^-0.9228 + 10.1767*(t+20)^-0.8764 * (-0.4653 - 0.8407*ln(ln(T/(T-1))))",
             "coeffs": { "a":39.3015,"b":-0.9228,"c":10.1767,"d":-0.8764,"e":-0.4653,"f":-0.8407,"tShift":20 },
             "validMinutes": [10, 1440], "minReturnPeriodYears": 1.05,
             "provenance": "secondary-sourced. Competing municipal standard (Carvalho et al. 1999) gives different numbers; see docs/adr/." },
    "drainage": { "mode": "road_restricted", "roadCapacityMmH": 150.0, "serviceRadiusM": 25.0,
                  "designReturnPeriodYears": 5,
                  "citation": "Zhang et al., Front. Env. Sci. 2023; cross-checked 10 L/s per gully ÷ 210 m² = 171 mm/h" },
    "climateScaling": { "alphaPerDegC": 0.07, "uiRange": [0.04,0.08], "superCC": 0.14,
                        "citation": "IPCC AR6 WG1 Ch.11" }
  },

  "regions": [
    { "id":1, "kind":"outlet", "name":"SE domain outlet", "cellCount":412 },
    { "id":2, "kind":"inflow", "name":"Córrego Aricanduva upstream", "cellCount":18, "drainageAreaKm2":34.7 },
    { "id":3, "kind":"basin",  "name":"Piscinão Aricanduva I", "capacityM3":260000 }
  ],

  "boundary": { "default":"free_outflow", "edges": {"n":"wall","s":"free","e":"free","w":"wall"} },

  "solverHints": { "theta":0.8, "alphaCfl":0.5, "wetDryM":2e-4,
                   "shallowRoutingBelowM":5e-3,        // Sampson et al. 2012, per LISFLOOD-FP's own 8A entry
                   "manningShallow": { "nBelow0m03":0.10, "taperToM":0.10 },
                   "dtIntervalSteps":16, "ledgerIntervalSteps":16,
                   "maxDepthForDtM":3.0, "buildingMode":"block" },

  "capabilities": { "simulate": true, "fidelityTier": "full",       // full | screening
                    "resolvesStreetCanyon": true,
                    "infiltration": true, "drainage": true, "buildings": true,
                    "notes": [] },

  "quality": { "demSource":"geosampa_mdt_2017", "demVerticalAccuracyLe90M":0.30,
               "hydroEnforced": true, "culvertsBurned": 14,
               "knownArtefacts": ["Viaduto Aricanduva deck classified as ground — see dep_delta"],
               "warnings": [] },

  "attribution": [
    "© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved",
    "ESA WorldCover v200 © ESA / VITO / Brockmann Consult / CS (CC BY 4.0)",
    "GeoSampa — Prefeitura Municipal de São Paulo"
  ],

  "disclaimer": "This product is not for navigation, regulatory, permitting, or other legal purposes."
}
```

### 3.6 Versioning and degradation — normative

- `csbVersion` is `csb/<major>`. Client refuses an unknown major, naming both versions and the CLI
  version that produced the bundle. **Additive fields never bump major.** Clients MUST ignore unknown
  keys and unknown layer ids.
- **A missing optional layer is a *capability*, not an error.** `capability.ts` returns
  `{ ok:false, reason:"layer 'hsg' absent" }`. **The UI greys out and annotates disabled controls
  rather than hiding them.** A user who cannot find the infiltration slider assumes the model has
  none; a user who sees it greyed out with "requires HYSOGs layer — rebuild with `--infiltration`"
  learns something true.
- `layers[].tiling` is `null | {tileSize, cols, rows, pathTemplate}`. **v1 always emits `null` and the
  loader implements both branches from day one** (~30 lines). That is the entire cost of city-scale
  readiness, paid now.
- `luts` live in the manifest so parameters are live-editable without a refetch.

### 3.7 Client load path

```
fetch(manifest.json) → zod-validate against generated types → build Grid
  ↓ parallel per layer
fetch(path) → DecompressionStream('gzip') → arrayBuffer → sha256 verify (crypto.subtle, ON BY DEFAULT)
  ↓ pack.ts (CPU, once)
z              → Float32Array          → GPUBuffer 'z'       (r32float storage)
lc,hsg,imp,flags → Uint32Array packed  → GPUBuffer 'params'  (§6.3)
region         → Uint32Array (widened) → GPUBuffer 'region'
  ↓ one-time compute dispatch
init_faces.wgsl → dzx, dzy             (exact, §3.3)
```

Checksum verification is on by default, not a debug flag: a corrupted elevation layer is exactly the
failure that produces a plausible-looking wrong answer. **The client never re-derives CRS, datum or
resolution — the manifest is authoritative, and the client has no PROJ.**

### 3.8 Forward-compatibility to an HTTP service

`cli.py prepare` and the future `POST /prepare` both call one function:
`climatesim.service.prepare(BuildRequest) -> BundlePath`, where `BuildRequest` is already a pydantic
model. `service/app.py` exists as an empty seam from M4. Wrapping in FastAPI later is a route
handler, not a refactor. That is the entire cost of "cleanly wrappable later", and it is one file.

---

## 4. Web app module breakdown

### 4.1 `packages/solver` — headless, B1

| File | Public surface | Responsibility |
|---|---|---|
| `gpu/device.ts` | `acquireDevice(grid): Promise<{device,adapter,caps}>` | B3. Derives `requiredLimits` from `adapter.limits`; requests `core-features-and-limits` + `timestamp-query`. **Clamps `maxStorageBuffersPerShaderStage` to 8 in dev** — this machine reports 10–31; develop against that and you ship Apple-Silicon-only. Throws typed `NoWebGPUError` / `GridTooLargeError`. |
| `gpu/buffers.ts` | `allocStatics()`, `allocState()` | Every `GPUBuffer` in one place, sized and logged as a budget table at startup. |
| `gpu/layouts.ts` | `LAYOUTS.momentumX`, … | Explicit `GPUBindGroupLayout`s, hand-written. **Never `auto`** — auto layout makes hot shader reload impossible and hides the storage-buffer count. |
| `gpu/pipelines.ts` | `build()`, `recompile(name, src)` | Rebuilds against the *same* layouts, so buffers, bind groups and **simulation state survive a shader edit**. |
| `gpu/timing.ts` | `Timer.begin/end/drain` | `timestamp-query` + `resolveTimestampsAsync` from day one. `performance.now()` reads 16.6 ms at 60 Hz whether the GPU spent 2 ms or 14 ms (trap #20). |
| `SolverStatics.ts` | `z, dzx, dzy, params, region` | **Shared** across Solver instances. 84 MB uploaded once; compare mode costs 84 + 2×200 MB, not 3×284. |
| `Solver.ts` | `step(n)`, `runFrame(budgetMs)`, `reset()` | A **class**, no module singletons. One `GPUCommandEncoder` per frame, N substeps recorded, one `submit()`. Never one submit per substep. |
| `clock.ts` | `dtPolicy` constants | Δt lives on the GPU (§6.5). This file holds only the safety factor, growth clamp and absolute bounds. |
| `Ledger.ts` | `pump()`, `residual()` | i64 hi/lo GPU accumulators → 3-deep async staging ring → fp64 CPU mirror. |
| `Flags.ts` | `flaggedFraction()` | Validity-envelope bitfield + histogram (§6.8). |
| `forcing/*` | `Forcing`, `hyetograph()`, `idf()` | B4. Pure, unit-tested, no GPU. |

**Refused in this package:** anything that reads a URL, touches `document`, imports three.js, or
holds scheduling policy (that lives in `viewer`).

### 4.2 `packages/bundle`

`load.ts` (§3.7), `pack.ts` (wire → GPU layout — **the CPU does the u8→u32 packing so the shader
unpack code is fixed and the wire encoding can change with only this file moving**),
`capability.ts`, `verify.ts`, and `types.ts` **generated** from `spec/csb-1.schema.json`.

### 4.3 `packages/viewer` — three.js as a guest

| File | Responsibility |
|---|---|
| `Viewer.ts` | `new WebGPURenderer({ device })` — **the device from `solver`**. Owns the RAF loop: `solver.runFrame(budget)` then render. Auto-tunes substeps/frame from `timestamp-query` targeting ~7 ms compute. Never creates a device. |
| `terrain/FlatGrid.ts` | Week 2. One `PlaneGeometry`, VTF displacement from the `z` buffer. Survives forever as `--simple-terrain`. |
| `terrain/CDLOD.ts` | M9. Strugar 2009: quadtree of fixed-res patches, morph factor in the vertex shader between LOD levels, VTF displacement. Target 200–500k tris. **Morphing, not skirts** — skirts shimmer at a street-level camera. |
| `water/WaterSurface.ts` | Reads `h` and `vmag` **via `blit.wgsl`'s storage textures**, not via storage buffers in the vertex stage. ~45% of compat devices support zero vertex-stage storage buffers; `textureLoad` is universally supported. We are not in compat mode, but do not bet the product on it. Costs one grid-sized write at render rate (~60 Hz), not sim rate (~1000 Hz) — which decouples the two rates anyway. |
| `water/water_deep.wgsl` | Beer–Lambert `T(λ)=exp(−σ_λ·d)` + screen-space refraction scaled by depth + two phase-offset normal maps advected along `(qx,qy)` with cross-fade (Vlachos, *Water Flow in Portal 2*, SIGGRAPH 2010) + foam from `‖∇h‖` and `∂h/∂t` + depth-buffer-delta shoreline softening. |
| `water/water_film.wgsl` | **Separately authored.** Below h = 0.1 m: refraction suppressed *entirely*, ground albedo darkened + smoothed, specular boosted, high-frequency ripples. At d = 0.05 m Beer–Lambert transmittance is ≈(0.983, 0.994, 0.996) — a <2% tint, **literally invisible**. Thin film is sold by wetness, not by colour. |
| `overlay/FieldRegistry.ts` + `Overlay.ts` | One shader path for depth, `vmag`, Froude flags, `dep_delta`, Landsat LST, landslide FoS. `{field, colormap, domain, opacity, legend, units}`. This is *why* heat is a data overlay: the path already exists. |
| `camera/StreetCamera.ts` | Ground-level walk mode. What makes the project feel real, and what makes CDLOD's no-skirt property mandatory. |
| `shot.ts` | `window.__shot(params)` — sets state, runs to a fixed sim time, resolves when rendered. The screenshot harness's only entry point. |

### 4.4 `packages/app` — the only package that knows a human exists

`state/store.ts` is one URL-serialisable object:

```ts
type AppState = {
  bundle: string;
  storm:   { T: number; D_min: number; peak_r: number; warming_C: number; cc_alpha: number };
  drain:   { mm_h: number; blocked_frac: number };
  soil:    { arc: 1|2|3; enabled: boolean };
  numeric: { theta: number; alpha_cfl: number; h_dry: number; froude_clamp: boolean };
  build:   { mode: 'none'|'block'|'stamp'|'roughness' };
  view:    { camera: CameraPose; overlay: OverlayId; exaggeration: number };
  clock:   { t_sim_s: number; playing: boolean; speed: number };
};
```

The honesty layer, all in `ui/`:
- **`HonestyBanner`** — persistent, non-dismissable, USGS wording: *"not for navigation, regulatory,
  permitting, or other legal purposes."* Links `docs/validation/index.html` and `NOT-MODELLED.md`.
- **`LedgerHUD`** — mass residual as a signed percentage, **always visible**. Grey <0.1%,
  amber 0.1–1%, red >1%.
- **`ValidityHUD` + hatched overlay** — "18% of wet cells outside validated envelope", with a
  breakdown by flag bit. On by default.
- **Automatic escalation:** if flagged wet cells exceed **5%**, the banner goes grey→amber *and the
  depth legend switches from continuous metres to three qualitative classes (ankle / knee / waist)*.
  We stop showing numbers we cannot defend. This is the highest-value UI decision in the plan: the
  tool degrades into honesty rather than into confident fiction.
- **`ProvenanceStamp`** — burned into every export: bundleId, `capabilities.fidelityTier`, T, D, r,
  ΔT, θ, α, δ, drain rate, building mode, git sha, solver shader hash.
- **`Probe`** — click a cell, get `h, u, v, Fr, CN, n`. Deliberately has **no reverse geocoder**.

**Refused, enforced by a grep test in CI:** address search, per-property output, a single risk score,
a confidence percentage.

---

## 5. Python CLI module breakdown

`csim` — a typer app. Six commands, one of which is the product.

```bash
csim prepare  --bbox W,S,E,N --dx 2 --out bundles/x.csb
              [--source auto|glo30|anadem|geosampa] [--dem-override path.tif]
              [--landcover esa_worldcover] [--impervious ghsl] [--infiltration gcn250]
              [--drainage road:150] [--buildings overture]
              [--condition burn:geosampa_drenagem] [--emit-geotiff] [--strict]
csim validate bundles/x.csb     # JSON Schema + sha256 + physical invariants
csim inspect  bundles/x.csb     # human summary; prints quality + warnings + GPU budget table
csim fetch    --dataset geosampa --tiles-from articulacao.shp --mirror ./mirror/
csim fixture  --all             # regenerates every fixtures/ bundle deterministically
csim serve    --bundles bundles/    # dev static server, correct CORS + immutable caching
```

### `prepare` pipeline — exact order, and why

```
 1  resolve_crs(bbox)          crs.py        query_utm_crs_info(datum_name="WGS 84", contains=False);
                                             LAEA fallback if bbox spans >1.5 zones or |lat|>80.
                                             NEVER floor((lon+180)/6)+1 — wrong for Norway 32V,
                                             Svalbard 32X/34X/36X.
 2  build_grid(bbox,dx,crs)    grid.py       snap origin to a dx multiple; nx,ny ≤ 4096 else
                                             DomainTooLargeError. There is no --force.
 3  resolve_sources(bbox)      sources/resolver.py   geosampa → national → ANADEM → GLO-30
 4  fetch_dem_windows()        raster/window.py      /vsis3/, AWS_NO_SIGN_REQUEST=YES
 5  harmonise_vertical_datum() raster/vertical_datum.py   RAISES on unknown datum. Constant
                                             per-tile offset, NOT a full geoid warp (geoid tilt
                                             ≈5 cm/km ≈ 0.1–0.5% of urban slope — irrelevant).
 6  warp_to_grid(dem)          raster/warp.py        warp_continuous(), bilinear
 7  voidfill(dem)              condition/voidfill.py ← THIS IS WHAT WATER RUNS ON
 8  conditioned = priority_flood(voidfilled) + selective_breach()   ← drainage skeleton ONLY
 9  dep_delta = conditioned − voidfilled                            ← shipped as a diagnostic
10  hydro_enforce(voidfilled, drainage_lines)   burns culverts → quality.culvertsBurned
11  fetch + warp WorldCover (NEAREST), GHSL (bilinear), GCN250 (NEAREST), HYSOGs (NEAREST)
12  buildings = overture_or_geosampa(bbox)      → FLAG_BUILDING
13  roads = osm_or_geosampa(bbox)               → FLAG_ROAD, FLAG_DRAIN_SERVED
14  derive LUT columns (n, CN by HSG, Ksat floor, drain capacity)  → the manifest, not rasters
15  derive_regions()           derive/regions.py     outlets, inflow cells, sea cells, basins
16  idf = resolve_idf(bbox)    derive/idf.py         São Paulo hardcoded → national → PXR-4
17  encode + write             bundle/writer.py
18  self-validate              prepare ALWAYS validates its own output before exiting 0
```

**Steps 7–9 are the highest-value four lines in the pipeline.** Water runs on `voidfilled`;
`conditioned` produces only the drainage skeleton; `dep_delta` ships so a user can see exactly which
depressions conditioning would have destroyed. Filling before simulating deletes every underpass, sag
point and piscinão — i.e. every location the product exists to find.

### Module contracts that are enforced, not conventional

- **`raster/warp.py` exposes exactly two functions**, `warp_continuous()` (bilinear) and
  `warp_categorical()` (nearest). **There is no generic `warp()`.** It is structurally impossible to
  bilinearly resample a land-cover raster, which would invent class 30 halfway between 20 and 40.
- **`raster/vertical_datum.py`** holds an explicit registry (GLO-30/FABDEM → EGM2008/EPSG:3855;
  SRTM/NASADEM/AW3D30 → EGM96/EPSG:5773; OpenTopography `*_E` → WGS84 ellipsoidal; GeoSampa →
  **UNRESOLVED**) and **raises on unknown**. Under `--strict`, `prepare` refuses; otherwise it emits
  `verticalDatum.confidence: "unresolved"` plus a `quality.warnings` entry, and the app shows an amber
  provenance warning. Ellipsoidal-vs-orthometric mismatch in Brazil is several metres — **larger than
  every flood depth being simulated.**
- **`condition/priority_flood.py`** — our own Barnes 2014 Priority-Flood, `@numba.njit`, heap-based,
  ~80 lines. RichDEM's newest wheels are cp37 and it fails on 3.11+; **pysheds is GPL-3.0** despite
  the vibe and importing it would obligate the whole project. We need the fill *delta* rather than
  the filled surface anyway, so we are writing custom code around it regardless.
- **`lidar/grid_ground.py`** — `laspy` + `lazrs`, filter class 2, grid with
  `scipy.stats.binned_statistic_2d` mean. **No PDAL.** GeoSampa LAZ is already ground-classified, so
  the only PDAL stage you would use is `writers.gdal` ≈ 15 lines of numpy. This removes conda-forge
  and Homebrew from the critical path entirely: the whole toolchain becomes `uv sync`.
  *(PDAL survives as an optional subprocess for unclassified point clouds later, never as an import.)*
- **`validate/sfincs.py`** shells out to the SFINCS **binary**. Never `import`s anything GPL. This is
  the licence firewall and it is worth an ADR.
- **`derive/tables.py`** carries the digest tables verbatim, with the table revision written into
  `provenance.parameterTables` so a bundle traces to an exact revision: TR-55 CN by HSG A/B/C/D,
  Rawls/Brakensiek/Miller 1983 ψ/Ks/porosity (**Ks spans 400× — it is the dominant parameter**),
  WorldCover v200 → n, composite `CN = CN_perv + f_imp·(98 − CN_perv)`.
- **`derive/idf.py`** implements Martinez & Magni (1999) exactly, guards `T ≥ 1.05` (`ln(ln(T/(T−1)))`
  is undefined at T=1) and **refuses `t < 10 min`**. Unit-tested against the evaluated 1-hour
  intensities: **T=2 → 39.3 mm/h · T=10 → 60.0 · T=25 → 70.5 · T=100 ≈ 85**. The competing municipal
  standard (Carvalho et al. 1999, `K_T = 1.0031 + 0.50764·[−ln ln(T/(T−1))]`) gives different numbers:
  **pick Martinez & Magni, cite it in the manifest, document the alternative. Never average them.**
- **The one intentional duplication:** `hyetograph` exists in Python (bundle-time validation) and TS
  (live UI). `spec/fixtures/hyetograph-golden.json` is written by pytest and read by vitest; the two
  must agree to 1e-9.

---

## 6. The WGSL solver

### 6.1 Governing equations, as implemented

Bates/Horritt/Fewtrell 2010 local inertial + de Almeida et al. 2012 (WRR 48, doi:10.1029/2011WR011570)
θ-weighted flux stencil, staggered Arakawa-C grid, semi-implicit Manning friction, inside a
virtual-pipes pass structure. x and y fully decoupled.

Let `dz = z_i − z_j` for the east face of cell i (j = i+1), precomputed exactly (§6.2).

```
face depth   ĥ  = max(h_i + dz, h_j) − max(dz, 0)        ← NOT mean(h), NOT max(h_i,h_j)
surface slope ∂η/∂x = [ (h_j − h_i) − dz ] / Δx
θ stencil    q̃  = θ·q_c + ((1−θ)/2)·(q_l + q_r)          ← θ=1 recovers Bates exactly
momentum     q^{n+1} = [ q̃ − g·ĥ·Δt·∂η/∂x ] / [ 1 + g·Δt·n_eff²·|q̃| / ĥ^(7/3) ]
Froude clamp |q| ≤ ĥ^(3/2)·√g                            ← flag the cell, do not hide it
Mei K limiter  K_i = min(1, h_i·Δx / (Σ|q_out|·Δt))      ← q in m²/s; scale by the DONOR cell's K
continuity   V_i^{n+1} = V_i^n + Δt·Δx·(q_{i−½} − q_{i+½} + q_{j−½} − q_{j+½})
             h = volumeToDepth(i, V)                     ← subgrid seam, identity in v1
sources      applied in a SEPARATE pass (§6.6), sequentially, each clamped to available depth
timestep     Δt = α·Δx/√(g·h_max),  α = 0.5 default, exposed 0.2–0.7
```

**Sign convention, stated because two of the three source designs got it ambiguous:** with
`dz = z_i − z_j`, `∂η/∂x = (η_j − η_i)/Δx = [(h_j − h_i) − dz]/Δx`, and the published Bates numerator
is `q^n − g·ĥ·Δt·∂η/∂x`. Writing `S = ((h_i − h_j) + dz)/Δx` **and** keeping the minus sign is wrong
by a sign; lake-at-rest cannot catch it because S ≡ 0 there. The SWASHES inclined-plane case (M2)
catches it immediately, which is one reason M2 comes before anything is built on top.

Friction is **semi-implicit — in the denominator.** Explicit friction is stiff as h→0: it oscillates,
then reverses the velocity sign at thin depths.

Depth-varying Manning, **mandatory, not optional** — urban asphalt is n ≈ 0.016–0.02 and the
local-inertial scheme is documented valid only for n ≥ 0.03, so **our default target sits outside the
published envelope**:

```wgsl
fn manning_eff(n0: f32, h: f32) -> f32 { return mix(0.10, n0, smoothstep(0.03, 0.10, h)); }
```

Shallow-flow handling per LISFLOOD-FP's own EA Test 8A entry (Sampson et al. 2012): **simple routing
below h = 5 mm, acceleration formulation above.**

Wet/dry threshold **δ = 2×10⁻⁴ m** (TUFLOW's rain-on-grid recommendation, not the research-code 1 mm
— at δ = 1 mm, EA Test 8A's 20 mm storm silently deletes **5% of all water before anything moves**).
**[PICK] Nothing is deleted at the threshold.** `ĥ < δ ⇒ q = 0` suppresses *flux*; the depth stays in
the array. Mass balance is then exact by construction rather than by bookkeeping, and one whole class
of accounting bug ceases to exist. **But** the drying clamp `max(V + ΔV, 0)` in continuity *is* a
measured water source (+1.3×10⁻² % at θ=0.8 over 800 steps at 1024², systematically positive), so it
gets its own ledger channel. Both designs' insights are needed: no deletion, *and* clamp accounting.

### 6.2 Precomputed face deltas

**[PICK] Two separate `r32float` buffers `dzx`, `dzy`, computed on the GPU at load by
`init_faces.wgsl`, never shipped.** Three reasons, in order:

1. **Bind-group budget.** With Δz precomputed, `momentum_x` does not need `z` at all — it reads
   `dzx, params, h, qx_in, qx_out, clock` = **6** storage buffers, against a spec default of 8.
   Recomputing inline would need `z` in every momentum pass and blow the budget on the ~45% of
   devices that only offer the default.
2. **One place to enforce the invariant.** The exactness claim lives in one shader that is unit-tested
   against an fp64 CPU reference, rather than being re-derived in four passes.
3. Memory is 33.6 MB at 2048², 134 MB total at 4096² — but **as two separate 64 MiB bindings**, well
   under the 128 MiB `maxStorageBufferBindingSize`. (A single `vec2<f32>` dz buffer would be exactly
   128 MiB at 4096² — that is the trap; separate scalars avoid it.)

**Why it is exact.** With `datumOffsetM` subtracted, `z` is O(100 m) and adjacent cells are within a
factor of two, so `z_i − z_j` is exact by Sterbenz's lemma. `h_i = η₀ − z_i` is exact for the same
reason. Therefore `(h_i − h_j) + dz` is **exactly 0.0** for still water and `q` never leaves 0.0.
Measured on this hardware: mass error `0.000e+0 %` at 1024²/2048²/4096²; residual
`max|η − η₀| = 3.052e-5 m = 2⁻¹⁵`, which is exactly the fp32 quantum of z at 800 m, present at t=0
and not growing.

**The C-property gate is therefore an exact equality, `max|q| === 0.0`, not a tolerance.** That is far
stronger than the literature normally offers and is only available with the `(h, Δz)` formulation.
**Absolute elevation never enters solver arithmetic** — enforced by a CI test that greps
`packages/solver/src/shaders/*.wgsl` for any use of a `z` binding inside momentum/limiter/continuity.

### 6.3 Buffers

All separate `r32float` / `r32uint` **storage buffers**, ping-ponged. Never packed `vec4<f32>`:
at 4096² that is exactly 268,435,456 B = 256 MiB = the default `maxBufferSize` **and** 2× the default
`maxStorageBufferBindingSize`. It dies at precisely the target grid size. Split buffers are 64 MiB.

| Buffer | Type | Owner | 2048² | 4096² |
|---|---|---|---|---|
| `z` | `array<f32>` | Statics | 16.8 MB | 67.1 MB |
| `dzx`, `dzy` | `array<f32>` | Statics (derived at load) | 33.6 MB | 134 MB |
| `params` | `array<u32>` packed | Statics | 16.8 MB | 67.1 MB |
| `region` | `array<u32>` | Statics | 16.8 MB | 67.1 MB |
| `h[2]` | `array<f32>` | **Solver** | 33.6 MB | 134 MB |
| `qx[2]`, `qy[2]` | `array<f32>` | **Solver** | 67.1 MB | 268 MB |
| `K` | `array<f32>` | Solver | 16.8 MB | 67.1 MB |
| `Fcum`, `Pcum` | `array<f32>` | Solver | 33.6 MB | 134 MB |
| `hmax`, `tArrive`, `vmag` | `array<f32>` | Solver (diag) | 50.3 MB | 201 MB |
| `clock` | `struct{dt,t,step,hmax}` | Solver | 32 B | 32 B |
| `accum` | `array<atomic<u32>>` ledger lo/hi + budgets | Solver | ~256 B | ~256 B |
| `partials` | `array<f32>` | Solver | ≤256 KB | ≤1 MB |
| **Statics** | | shared | **84 MB** | **335 MB** |
| **Per Solver** | | | **~200 MB** | **~800 MB** |

Compare mode = statics + 2× state = **484 MB at 2048²**, inside a 512 MB `maxBufferSize` request with
every individual binding well under 128 MiB. **At 4096² compare mode does not fit and the UI says so
rather than crashing.**

`params` packs, byte-identical to the wire encoding so `pack.ts` writes exactly what the shader
unpacks:
```
params[i]: bits 0–5   lc index (0–63)
           bits 6–13  imp (0–255)
           bits 14–17 hsg (0–15)
           bits 18–25 flags (§3.4)
           bits 26–31 reserved
```

**`q` is ping-ponged, and this is not optional.** The de Almeida θ stencil reads `q[i±1]`; writing
`q[i]` into the same buffer is a cross-workgroup read-write race. Measured: with θ=0.8, 1,039,959 of
1,048,576 floats differed between two identical runs (max 7.16e-7 m); with θ=1.0, zero differed.
It never crashes, never NaNs, never visibly changes the animation, and compounds over 22,500 steps.
`docs/adr/0007` records this.

### 6.4 Passes and the storage-buffer budget

Budgeted against the **spec default of 8** storage buffers per shader stage, with a dev-mode assertion
that prints loudly if any pipeline exceeds it. One `GPUCommandEncoder` per **frame**, N substeps
recorded into it, one `submit()`. Never one submit per substep.

| # | Pass | Storage bindings | Count | Workgroup | Dispatch | Frequency |
|---|---|---|---|---|---|---|
| P0 | `init_faces` | z, dzx, dzy | 3 | 8×8 | ⌈nx/8⌉×⌈ny/8⌉ | once, at load |
| P1x | `momentum_x` | dzx, params, h, qx_in, qx_out, clock | **6** | **8×8** | full grid | per substep |
| P1y | `momentum_y` | dzy, params, h, qy_in, qy_out, clock | **6** | 8×8 | full grid | per substep |
| P2 | `limiter` | h, qx_out, qy_out, params, clock, K | **6** | 8×8 | full grid | per substep |
| P3 | `continuity` | h_a, h_b, qx, qy, K, clock | **6** | 8×8 | full grid | per substep |
| P4 | `sources` | h_b, h_a, params, region, Fcum, Pcum, clock, accum | **8** | 8×8 | full grid | per substep |
| R1 | `reduce_hmax` (stage 1) | h, params, partials | 3 | **256×1** | ⌈N/1024⌉ | every 16 substeps |
| R1b | `reduce_hmax` (stage 2) | partials, clock | 2 | 256×1 | 1 | every 16 substeps |
| R2 | `reduce_ledger` | h, Fcum, Pcum, accum | 4 | 256×1 | ⌈N/1024⌉ | every 16 substeps |
| D | `diag` | h, qx, qy, params, vmag, hmax, tArrive | 7 | 8×8 | full grid | per rendered frame |
| B | `blit` | h (+1 storage texture) | 1 | 8×8 | full grid | per rendered frame |

**Splitting momentum into x and y dispatches is the pick that makes the budget work.** A fused
momentum pass needs `dzx, dzy, params, h, qx_in, qy_in, qx_out, qy_out, clock` = **9**, which
overflows. The θ stencil for `qx` only reads `qx` neighbours, so the passes are genuinely
independent; splitting costs one extra dispatch and each pass touches half the data.

**Why `continuity` and `sources` are two passes and not one.** Merging needs 11 bindings. Splitting
costs one extra read+write of `h` (~10% of a memory-bound step) and buys (a) staying inside the
budget on default-limit devices, and (b) **all hazard extension code lives in one pass the hydraulics
never touches**. That is the architectural payoff, not an accident of the limit.

**Ping-pong:** `h_a --continuity--> h_b --sources--> h_a`. A full substep leaves the new state back
in `h_a`, so there is no parity bookkeeping across substeps for `h`. `qx/qy` do flip parity per
substep; the Solver tracks one boolean.

**Bind groups — three, by change frequency. None is ever created inside the frame loop.**
```
group(0)  statics    z, dzx, dzy, params, region        — created ONCE at load, shared
group(1)  state      two groups (parity A, parity B), selected by step & 1
group(2)  dynamic    SimParams uniform, clock, accum, partials
```
This is also what makes shader hot reload work: pipelines rebuild against the same explicit layouts,
so buffers and bind groups survive and **simulation state is not lost when you edit a `.wgsl` file**.

**Workgroup sizes are `override` constants** so `bench/cases/perf/workgroup_sweep.ts` sweeps 8×8 /
16×16 / 32×2 without editing shaders. 8×8 is the measured optimum in
`GPU-Gang/WebGPU-Erosion-Simulation` (80+ fps at 2250² on an RTX 3060 Laptop) and is confirmed by the
M0 measurement of ~8×10⁹ cell-updates/s; 256×1 for reductions.

Boundary handling is folded into P1x/P1y via flag bits — no separate boundary pass. A face touching
`BUILDING`/`NODATA` gets `q = 0`; a face on a `DOMAIN_EDGE` marked free gets critical-depth outflow
`q = h·√(g·h)` and its contribution is accumulated by R2 into `CH_BOUNDARY_OUT`.

### 6.5 Adaptive timestep — GPU-resident, zero readback, frame-independent

```
Δt = α · Δx / √(g · h_max),   α = 0.5 default, exposed 0.2–0.7
```
**[PICK] α = 0.5, not 0.7.** LISFLOOD-FP ACC uses 0.7; HydroPol2D and Inunda use 0.4; FV1 0.5. Since
the M0 throughput measurement shows **performance is not the binding constraint** (a 2-hour storm at
2 m over 2048² is ~11 s of wall clock), stability is free — buy it.

- **R1 stage 1:** 256 threads/workgroup, each grid-striding 4 cells → 1024 cells/workgroup,
  `max()` tree-reduced through `workgroupBarrier()`, one write per workgroup into `partials`.
  Also computes Σh in the same traversal, for the ledger.
- **R1b stage 2:** one workgroup of 256, each looping 64 partials, then a tree reduction to 1.
  Writes `clock.dt` and `clock.hmax` **on the GPU**.
- **`sim_state`/`clock` is a read-only *storage* buffer bound to every pass.** WebGPU forbids shaders
  writing to a uniform buffer; a read-only storage binding of a 32-byte buffer is free. So the CPU
  never learns `dt` in the hot path and never stalls.
- **`FLAG_PERM_WATER` cells are excluded from the reduction**, plus a `maxDepthForDtM` clamp as a
  second guard. One 5 m Tietê/Pinheiros channel cell would otherwise halve Δt for a 1 m floodplain
  and slow everything 2–3×.
- **Staleness is handled by measurement, not hope.** Between reductions (15 substeps) Δt is held.
  R1b applies `α_eff = 0.85·α`, a growth clamp `dt_new ≤ 1.05·dt_old` (shrink unclamped —
  instantaneous), and absolute `[dt_min, dt_max]` bounds. **P4 tests each cell against the actual CFL
  condition and does `atomicAdd(&accum[CH_CFL_VIOLATIONS], 1)` on failure.** The ledger reports it and
  a run with nonzero violations is marked non-conforming. `PerfPanel` surfaces "dt growth-clamped 98%
  of steps" so a user knows to lower `dtIntervalSteps`.
- **Determinism consequence, which is why this design and not a frame-driven one:** the Δt sequence
  is a pure function of `(bundleId, scenario, solverVersion)`, not of frame timing. This is what makes
  scenario replay and side-by-side compare meaningful. If Δt depended on frames, two runs of the same
  scenario would desynchronise and the difference overlay would show numerical noise dressed as a
  result.

The CPU reads `clock` asynchronously ~1×/s purely to display "simulated minutes per real second".

### 6.6 The Forcing — B4, the hazard extension point

```wgsl
const F_SOURCE          : u32 = 0u;  // + value (m/s) over region
const F_SINK_CAPACITY   : u32 = 1u;  // − min(value*gain*field, h/dt)
const F_SINK_STATEFUL   : u32 = 2u;  // infiltration; owns Fcum/Pcum
const F_SINK_BUDGETED   : u32 = 3u;  // CAPACITY + a global remaining-volume budget (piscinões)
const F_STAGE_DIRICHLET : u32 = 4u;  // set eta = value on region; ledger the delta
const F_FLUX_NEUMANN    : u32 = 5u;  // prescribe q on the region's outward faces
const REGION_ALL : u32 = 0xFFFFFFFFu;

struct Forcing {
  mode: u32, regionId: u32, value: f32, gain: f32,
  fieldSlot: i32, capMode: u32, budgetIdx: i32, _pad: u32,
}                                                        // 32 bytes, std430-clean
@group(2) @binding(4) var<uniform> forcings : array<Forcing, 16>;
```

`sources.wgsl` is `for (var k=0u; k<params.nForcings; k++)` with a `switch` on `mode`. Adding a hazard
adds a case to one switch and a row to one TypeScript array; it does not touch the hydraulics.

| Hazard | mode | region | series | perCell | cap | ships |
|---|---|---|---|---|---|---|
| Pluvial rain | SOURCE | domain | alternating-block hyetograph | — | none | **M5** |
| Infiltration (SCS-CN + Ksat floor) | SINK_STATEFUL | domain | — | `cn`,`ksat` | available depth | **M5** |
| Storm drains | SINK_CAPACITY | `flags & ROAD` | blocked-drains gain | `drain_capacity` | available depth | **M5** |
| EA Test 2 inflow line / EA 8A point source | SOURCE | region id | hydrograph Q(t)/(N·Δx²) | — | none | **M3/M6** |
| River inflow | SOURCE | region id | hydrograph | — | none | M13 |
| Sea level / tide | STAGE_DIRICHLET | region id | tide + surge + SLR | — | — | M14 |
| Piscinão / detention | SINK_BUDGETED | region id | — | `basin_capacity` | depth **and** budget | M13 |
| Snowmelt | SOURCE | domain | degree-day melt | SWE | remaining SWE | if ever |
| Wind-driven rain catch | *(modifier)* | domain | incidence multiplier on rain | — | — | M14 |

Incremental SCS-CN with the Ksat floor, applied sequentially so `h ≥ 0` is guaranteed:
```
S = 0.0254·(1000/CN − 10) [m];  Ia = 0.2·S
f_rate = (P_cum ≤ Ia) ? i : [S/(P_cum − Ia + S)]²·i
f_rate = max(f_rate, min(Ksat_HSG, h/Δt))     ← the floor. Without it, f ∝ i(t) and puddles
                                                 NEVER drain once rain stops — CN's fatal flaw
                                                 for a ponding simulator.
F = min(f_rate·Δt, h);  h −= F;  Fcum += F
D = min(D_cell·Δt, h);  h −= D;  Dcum += D    ← s = −min(D, h/Δt), ALWAYS the min. An uncapped
                                                 sink drives h negative and a negative depth in
                                                 ĥ^(7/3) produces a NaN that crosses the whole
                                                 domain in a few steps.
```

**Invariant, enforced by test: every Forcing books its volume into exactly one ledger channel.
A hazard that does not conserve mass cannot be merged.**

### 6.7 Mass-balance instrumentation — always on, always visible, no stall

`f32` atomics are not core WebGPU. Per-workgroup tree reduction in `var<workgroup>` memory, then
**one `atomicAdd` per workgroup per channel** into a `lo/hi` u32 pair at **litre (1e-3 m³) fixed
point** — an exact 64-bit integer accumulator with manual carry, immune to the fp32 catastrophic
cancellation that makes naive GPU volume sums useless.

```
CH_INITIAL  CH_RAIN_IN  CH_INFLOW_IN  CH_STAGE_INJECTED
CH_INFILTRATED  CH_DRAINED  CH_BOUNDARY_OUT  CH_ON_GROUND
CH_CLAMP_GAIN  CH_CLAMP_LOSS  CH_CFL_VIOLATIONS  CH_FROUDE_CELLS

residual = CH_INITIAL + CH_RAIN_IN + CH_INFLOW_IN + CH_STAGE_INJECTED + CH_CLAMP_GAIN
         − CH_INFILTRATED − CH_DRAINED − CH_BOUNDARY_OUT − CH_CLAMP_LOSS − CH_ON_GROUND
relative = residual / max(CH_RAIN_IN + CH_INITIAL, ε)
```

**`V_rain` is computed analytically on the CPU in fp64 from the hyetograph, not summed from the GPU.**
That asymmetry is deliberate: it means the ledger measures the solver rather than measuring itself.

Once per second (not per frame, not per step) the CPU issues one `copyBufferToBuffer` of the ~256-byte
`accum` + `clock` into a **3-deep staging ring** and `mapAsync`es it, so the CPU never waits on the
GPU. Cost: one 256-byte transfer per second. Unmeasurable.

**`CH_CLAMP_GAIN` deserves emphasis:** the drying clamp `max(V + ΔV, 0)` is a measured, systematically
*positive* water source (+1.3×10⁻² % at θ=0.8, +3.9×10⁻² % at θ=1.0, over 800 steps at 1024²).
Ledgering it separately turns "there is a mystery 0.04% drift" into "the drying clamp created 0.04%".

**Gates:** `|relative| < 1e-6` for closed basins (measured 1.7×10⁻⁷ at 2048²); `< 1e-3` for every
Tier 0–2 case; `< 1%` with open boundaries in production.
**HUD:** always on screen, never behind a debug toggle. Grey <0.1%, amber 0.1–1%, red >1%.

**Absolute rule: never fix drift by renormalising total volume.** That converts a diagnosable bug
(threshold sink, boundary leak, mis-scaled K limiter) into an undiagnosable one. There is no
renormalisation code path and a code-review rule says there never will be. If you cannot print
`volume in = on ground + drained + infiltrated + out` and have it balance, you have an animation, not
a model.

### 6.8 Validity-envelope flags

`flags: array<u32>`, one per cell, set by P4, never cleared during a run:

| bit | meaning |
|---|---|
| 0 | Fr > 1 at any point (local inertial is not valid supercritical) |
| 1 | Froude clamp actually engaged |
| 2 | CFL condition violated during a Δt hold |
| 3 | h < 5 mm while the acceleration formulation was active |
| 4 | Mei K limiter engaged (outflow exceeded available volume) |
| 5 | **n < 0.03 — outside Bates 2010's documented validity envelope** |
| 6 | cell adjacent to a `dep_delta` > 0.5 m depression (possible unrepresented culvert) |

Bit 5 matters more than it looks. It drives the automatic UI escalation in §4.4.

### 6.9 Subgrid readiness — three identities that cost ten minutes

```wgsl
fn cellVolume(idx:u32, hh:f32)   -> f32 { return hh * sim.dx * sim.dy; }      // v2: hypsometric LUT
fn volumeToDepth(idx:u32, V:f32) -> f32 { return V / (sim.dx * sim.dy); }     // v2: inverse LUT
fn faceConveyance(idx:u32, hf:f32, n:f32) -> f32 { return pow(hf,5.0/3.0)/n; }// v2: integrated
```
`continuity.wgsl` therefore reads **volume**, adds ΔV, and converts back — identical arithmetic in v1,
a one-file change in v2. **This is the only thing in the plan that is a genuine rewrite if skipped.**
Casulli 2009 / Volp, van Prooijen & Stelling (WRR 49, 2013, doi:10.1002/wrcr.20324) is the technique
that takes you from a neighbourhood to a city. Also required and already true: `Grid` is a runtime
descriptor (never a hardcoded 2048), and `layers[].tiling` is implemented in the loader.

---

## 7. Milestones

Every exit gate is a command that prints PASS or FAIL. Ordered by "which unknown does this retire".

### M0 — Verification harness + the existential unknowns · **week 1** · no pixels
Retires: *can we verify anything without a browser? does fp32 local-inertial hold still water at
São Paulo elevations? how fast is this machine actually? is the kernel race-free?*

**Exit — all six:**
1. `just bench hello` runs a trivial WGSL kernel under **both** Node/Dawn and Deno/wgpu, on macOS
   locally and `ubuntu-latest`/lavapipe in CI, printing adapter info + limits. CI green.
2. `just bench lake-at-rest` — 1024²/2048²/4096², z on a 1% slope + bumps + a bowl at an **800 m**
   datum, flat initial water surface, 1000 steps. **PASS: `max|q| === 0.0` exactly and `Σh`
   bit-identical to initial.**
3. **The same case with `z` stored absolute (no datum subtraction) must FAIL.** If it passes, the
   test is not sensitive enough — fix the test, not the solver. This proves the datum subtraction is
   load-bearing rather than cargo-culted.
4. `just bench determinism` — the identical case run 3×, bit-compared, **with θ = 0.8**.
   **PASS: 0 differing floats.** This is the gate that forces the `q` ping-pong.
5. `just bench throughput` — 1024²/2048²/4096² × workgroup {8×8, 16×16, 32×2}, via `timestamp-query`.
   Writes `docs/validation/results/throughput.json`. **This measurement chooses the default
   resolution tier.** Baseline to beat, measured on an M1 Max: 7,677 / 1,970 / 530 steps/s
   ≈ 8×10⁹ cell-updates/s.
6. `just bench closed-basin` — 100 mm/h for 1 h into a sealed basin. **PASS: `|residual|/V_rain < 1e-6`.**

**Fail mode:** if gate 2 fails, everything downstream is invalid; stop and pivot the state formulation
(two-float split of the η reconstruction) before writing anything else. That is a day of work here
and a catastrophe in month four.

**Also shipped in week 1 because latency, not work, is the longest pole:** the EA data request email
and the four GeoSampa questions (§10 Day 1).

### M1 — The thin visible slice · **week 2**
Retires: *does three.js accept our device end-to-end at r185? do vertex-stage storage bindings work?
does the bundle boundary survive contact? does the GIS path work with no auth?*

Elevation = **Copernicus GLO-30 anonymous S3**, Δx = 10 m, 1024², `fidelityTier: "screening"`.
Everything else stubbed against a named deepening pass: rain = flat 60 mm/h, infiltration = off,
drainage = off, buildings = none, n = uniform 0.03, water = flat blue with opacity ∝ depth, terrain =
one flat grid mesh with VTF displacement, boundaries = critical-depth open outflow.

**Exit — all six:**
1. `csim prepare --bbox -46.531 -23.592 -46.479 -23.546 --dx 10 --source glo30` produces a bundle that
   `csim validate` passes, **< 60 s wall clock, no API key, no login**.
2. `pnpm dev` → 3D São Paulo terrain renders; orbit camera works.
3. Press Play → water accumulates visibly in the Aricanduva valley within 10 s of wall clock.
4. `LedgerHUD` shows mass error **< 1%** at t_sim = 3600 s.
5. `just check-device` — asserts `renderer.backend.compatibilityMode === false`, MSAA not force-off,
   and that no pipeline declares > 8 storage buffers in any stage. **If this fails, the fallback is a
   hand-rolled WebGPU renderer and we need to know now, not in month four.**
6. **`pnpm dev` works with the network disabled**, from the committed fixture bundle. *(The gate
   people skip and the one that pays for itself daily.)*

### M2 — Analytic validation + the θ answer · **weeks 3–4**
Retires: *is the scheme convergent? does friction work? is the momentum sign right? what is θ for
asphalt?* — the digest lists **no published θ default** for n ≈ 0.016–0.02 at Δx = 2 m.

SWASHES (Delestre et al. 2013, IJNMF 72(3):269–300 — **use the hal-02633461 erratum**). Solutions
generated by `py/climatesim/validate/swashes.py`, committed as `.npy`, so `bench/` has no Python
dependency at test time.

**Exit — all six:**
1. **Rain on an inclined plane, steady state** — *the single most relevant analytic case: it is
   rain-on-grid with friction, exactly our regime.* L = 1000 m, n = 0.03, i = 100 mm/h,
   S₀ ∈ {0.001, 0.01}, exact `h(x) = (n·i·x/√S₀)^(3/5)`. Run at Δx = 8/4/2 m.
   **PASS: relative L1 < 2%, L∞ < 5% over x ∈ [50, 950] m, observed convergence order ≥ 0.8.**
2. **MacDonald subcritical (SWASHES 3.1.1).** **PASS: relative L1 < 1%.** This is well-balancedness on
   a *non-trivial* bed with friction — the sterner version of lake-at-rest.
3. **Thacker parabolic bowl, planar surface (4.2.2).** **PASS: mass drift < 0.1%, depth L2 < 5%.**
   Amplitude damping is **recorded and pinned, not gated** — local inertial is diffusive and will damp;
   pinning means a *change* in the damping rate fails.
4. **Ritter dry-bed dam break — a PINNED KNOWN FAILURE.** The scheme is formally proven to develop a
   spurious shock at moving wetting fronts and to forbid drying of a wet bed (arXiv:1904.12564).
   **PASS = the front-position error is in the expected direction and within ±10% of the pinned band.**
   A *green* Ritter test would mean the scheme changed. Documented in `NOT-MODELLED.md`.
5. **`just bench theta-sweep`** — θ ∈ {0.7…1.0} × n ∈ {0.016, 0.02, 0.03} at Δx = 2 m, scored on a
   chequerboard metric (Σ|∇²h| in still regions) and `CH_CFL_VIOLATIONS`.
   **PASS: a θ default is chosen, written to `solverHints.theta`, and justified in an ADR.**
6. Golden fields pinned by **BLAKE3 exact hash** on the lavapipe runner; tolerance gate
   (L∞ ≤ 1e-4 m, L2 ≤ 1e-5 m) calibrated at 3× the observed Dawn-vs-wgpu spread and pinned.

### M3 — EA Test 2 · **week 5** — *first external evidence this is a flood model*
Retires: *does it match a published multi-model consensus on real hydrodynamics?*
**No external data needed** — the DEM is analytically specified (a product of sinusoids, 1:1500 N→S
and 1:3000 W→E, ~2 m drop along the NW→SE diagonal), so `ea_test2_gen.py` generates it in-repo,
MIT-clean, with no licensing question. This is why Test 2 comes before Test 8A.

Spec: 2000 × 2000 m, 4×4 matrix of ~0.5 m depressions, inflow along a **100 m line south from the NW
corner**, hydrograph peak **20 m³/s**, time base ~85 min, all other boundaries closed, dry bed,
n = 0.03 uniform, grid 20 m, run to **t = 48 h**, output every 300 s at the 16 depression centres.

**Exit:**
1. **Final volume ∈ [97,150, 97,260] m³** — the full-model band. Reference values: LISFLOOD-FP 97,162
   (our closest published relative, −0.04% mass error), TUFLOW/JFLOW+/SOBEK/InfoWorks 97,200,
   ISIS 2D GPU 97,204, ANUGA 97,223, MIKE FLOOD 97,252.
2. All 16 depression-centre level time series within the published inter-model spread.
3. Ledger residual **< 0.1%** independently of (1).
4. Runs on every push (at measured throughput this is milliseconds).
5. **This is the first exercise of an `F_SOURCE` Forcing on a `region`** — the interface's second real
   user, at week 5, before any hazard exists to retrofit it to.

### M4 — Freeze `csb/1` + the full Python CLI · **weeks 6–8**
Retires: *can we get real, correctly-projected, correctly-datumed terrain and parameters into the
solver, reproducibly?*

**Exit — all seven:**
1. `spec/csb-1.schema.json` complete; `just check-spec` regenerates `packages/bundle/src/types.ts`
   and asserts `py/climatesim/bundle/manifest.py` round-trips `spec/fixtures/manifest-golden.json`
   byte-identically. **Diff-clean in CI.**
2. `csim prepare --dx 2 --out bundles/aricanduva.csb` completes **< 180 s from a cold cache**, exit 0,
   with `csim validate` passing (schema + sha256 + physical invariants: finite z, sane `datumOffsetM`,
   no NaN, self-consistent flags, all region ids declared).
3. `just check-determinism` — `prepare` twice on the same bbox → **identical `bundleId`**.
4. `-r near` enforcement test green (intercepts the warp call; bilinear on a categorical raster is
   structurally impossible, but assert it anyway).
5. CRS test green **including mainland Norway 32V and Svalbard 32X/34X/36X**, where
   `floor((lon+180)/6)+1` is wrong.
6. A bundle built for the EA Test 2 domain **reproduces M3's result bit-identically** — proving the
   bundle path introduces no error.
7. A **deliberately degraded** bundle (no `hsg`, no `region`) loads and simulates with the
   corresponding UI controls **greyed out and annotated with the reason**; and a synthetic `csb/1`
   bundle carrying an unknown layer and two unknown manifest keys loads without error.
   *(Write the forward-compat test before you need it.)*

### M5 — Forcings + the honesty layer · **weeks 9–10**
Retires: *does rainfall/infiltration/drainage produce physically sane behaviour, and does the tool
tell the truth about itself?*

**Exit — all six:**
1. IDF → alternating-block hyetograph; **cross-language golden vectors identical between Python and
   TS to 1e-9**; asserted T=2 → 39.3 mm/h, T=10 → 60.0, T=25 → 70.5, T=100 ≈ 85 at D = 1 h;
   sliders guarded at T ≥ 1.05 and t ≥ 10 min.
2. SCS-CN with Ksat floor: **rain stops, ponded water continues to drain at the floor.**
3. Drainage sink: `D = 1e6 mm/h` at Δt = 10 s produces **h ≥ 0 and no NaN anywhere**.
4. **Calibration sanity** (`just bench calibration-sanity`): >60 mm/h for 30–60 min over the
   Aricanduva bundle produces widespread flooding (flooded fraction at h > 0.15 m inside a committed
   band); 20 mm/h does not. **If it does not, the parameters are wrong, not the storm.**
5. Climate slider `i_future = i_present·(1+α)^ΔT`, α = 7%/°C, UI range 4–8%, super-CC 14% toggle,
   citing IPCC AR6 WG1 Ch.11.
6. **UI honesty audit, signed off against a checklist in `docs/`:** non-dismissable USGS banner;
   `NOT-MODELLED.md` rendered in-app; validity overlay + automatic amber/qualitative-legend escalation
   (forced in a test by running at n = 0.016 and asserting the legend switches); ledger HUD;
   provenance stamp on export; **no address search, no per-property output, no risk score, no
   confidence percentage** — enforced by a grep test.

### M6 — EA Test 8A · **week 11** — *gated on external data, requested week 1*
Retires: *does it work on a real urban DEM with real rain-on-grid?* The closest published analogue
to the product.

Spec: Cockenzie Street, Glasgow, 0.4 × 0.96 km (0.388 km²), elevations ~21–37 m, 0.5 m bare-earth
LiDAR (13 Aug 2009) modelled at **2 m** (~97,000 nodes), buildings ignored in 8A, rainfall uniform
**peaking at 400 mm/h over a 3 min base (t = 1→4 min, 20 mm total)**, point source **peak 5 m³/s at
t ≈ 35–38 min** over a 15 min base, **n = 0.02 roads/pavements, 0.05 elsewhere**, all boundaries
closed, dry bed, run to **t = 5 h**.

**Exit:**
1. Point 1: peak depth **> 0.5 m** and within **~5%** of the SWE-model mean.
2. Points 2, 4, 7: peak depths within **0.04 m**.
3. Point 3 (downstream pond): final level within **0.07 m** on a ~0.8 m depth.
4. **Points 6, 8, 9 are NOT scored** — the EA report states DEM-resampling differences of 0.05–0.1 m
   there are "of the same magnitude or even larger than typical peak depths".
5. Ledger residual < 0.1%. Run time reported against the EA band (66 s InfoWorks GPU → 18,470 s UIM).
6. θ re-swept against 8A; **if it disagrees with M2's answer, M2's answer changes and is documented as
   changed.**
7. Carry verbatim into `NOT-MODELLED.md`: *"a resolution of 2 m is likely to be insufficient in a case
   of high-resolution urban flood modelling."*

**If the EA never sends the data:** the fallback is a self-built São Paulo analogue with the same
*structure*, clearly labelled unvalidated, and **M6 is marked NOT ACHIEVED rather than quietly
redefined.**

### M7 — GeoSampa 2 m LiDAR tier · **weeks 12–14** — the slog, deliberately seventh
Retires: *the GIS plumbing, quarantined.*

**Pre-work, before any ingest code:** the four blocking questions from week 1 (raster or LAZ?
vertical datum? reuse licence? does Rede de Drenagem carry diameters/inverts?).

**Exit:**
1. `csim fetch --dataset geosampa` pulls the *articulação* shapefile, enumerates ~5,362 tile ids, and
   downloads with `%5C` percent-encoding, **resumably**, into a local mirror.
   **The prepare path never hits GeoSampa again.** (It returned a connection failure during planning;
   it will do that at 2 a.m. too.)
2. LAZ → ground raster via `laspy` + `lazrs`, class-2 filter, `binned_statistic_2d` mean. No PDAL.
3. Vertical datum resolved and recorded: `verticalDatum.confidence == "verified"`, or the app shows
   an amber provenance warning and `--strict` refuses.
4. A 2 m / 2048² Aricanduva bundle loads and simulates at **≥ 20 sim-minutes per real second**.
5. **Side-by-side, same storm: 10 m GLO-30 vs 2 m LiDAR.** This artefact justifies the whole milestone
   and goes in `docs/validation/`.

### M8 — Buildings + hydro-conditioning · **weeks 15–16**
Retires: *the #1 way this project fails invisibly.*

**Exit:**
1. Three switchable modes end-to-end: **BLOCK** (no-flow, valid only at Δx ≤ 2 m), **STAMP**
   (`z = DTM + height`, rendering), **ROUGHNESS** (raise n, correct at Δx ≥ 5 m).
   **STAMP is always rendered regardless of routing mode.**
2. A regression test proving buildings are **never** baked into the routing raster by default.
   Published effect size of correct building treatment: **33% → 85% accuracy** (Schubert & Sanders,
   Adv. Water Resour. 41, 49–64, 2012).
3. `dep_delta` shipping and viewable as an overlay; `hydro_enforce` burning culverts with
   `quality.culvertsBurned` counted. **The culvert problem is the #1 producer of garbage in
   rain-on-grid**: a LiDAR DTM has the road embankment but not the culvert through it, so every
   unrepresented culvert becomes a permanent fake lake and every bridge deck becomes a dam — this can
   *invert* the map of where flooding appears. The Marginais are full of these.

### M9 — The render stack · **weeks 17–20**
Retires: *can we render 4.2M cells at 60 Hz from GPU-resident state with zero readback?*
Deliberately late among the large items — its platform risk was retired in M1, and by now the physics
has been provably verifiable for four months.

**Exit:**
1. CDLOD terrain, 200–500k triangles, **no LOD popping at a street-level camera** (visual + a
   frame-time histogram).
2. **60 fps at 2048² on the M0 reference device**, ~7 ms compute + ~7 ms render, measured with
   `timestamp-query` — never `performance.now()`.
3. `just check-no-readback` — an instrumented counter asserts **zero `mapAsync` calls** in the
   steady-state frame loop (the ~1 Hz ledger read is explicitly exempted and named).
4. Thin-film case (h = 0.03 m over asphalt) is **visibly wet with zero refraction**, via a separately
   authored shader.
5. `FieldRegistry` renders **three** different fields (depth, `vmag`, `dep_delta`) through one path
   with no code change beyond a registry entry. *This is the proof that heat and landslide will be
   cheap.*
6. Storage-texture fallback path for the water mesh exists **and is exercised by a test that forces
   it** (~45% of compat devices support zero vertex-stage storage buffers).
7. Perf regression baseline recorded; `perf.yml` gates at **no more than 15% regression** against the
   trailing 7-day median.

### M10 — Scenario, share, compare · **week 21**
1. `just test scenario-roundtrip` — a Scenario survives JSON → `#s=base64url(deflateRaw(...))` → JSON
   identically. ~250 bytes deflated for a 25-field scenario; fragment, not query string, so it never
   hits a server. >1,800 chars falls back to a downloadable `.scn.json`.
2. `just bench determinism-scenario` — the same Scenario run twice produces **bit-identical `hmax`**.
   This is the load-bearing test for compare mode and it works only because §6.5 made Δt
   frame-independent.
3. Compare mode: two `Solver`s, one `SolverStatics`, swipe + split + difference overlay.
   **PASS: ≥ 30 fps at 2048².**

### M11 — Model-to-model + null models · **weeks 22–23**
1. `just bench sfincs-compare` — export to SFINCS inputs, run the **binary as a subprocess** (GPL
   firewall), compare on the same DEM / n / storm / drainage sink. Report depth RMSE, extent CSI at
   h > 0.05/0.10/0.30 m, peak-timing lag, and a difference map. **No threshold is asserted — this is
   a characterisation, not a pass/fail.** Two codes agreeing proves nothing; disagreeing is
   informative. The gate is only that it runs and the report regenerates.
2. `just bench null-models` — **beat the best of** lowest-k% by elevation, constrained bathtub, and
   HAND-below-threshold, **at matched flagged-area fraction** (otherwise a model that floods
   everything wins), with a 10,000-resample bootstrap 95% CI.
   **PASS: the simulator's point hit rate exceeds the best null by more than the CI half-width — or
   `docs/validation/null-model-comparison.md` says it does not, in those words, and ships anyway.**
3. **Never compute CSI against points.** CSI requires observed *extent*. CGE data is collected by CET
   traffic agents on major thoroughfares and the expanded downtown — the observation set maps where
   agents patrol, not where water is, and it is biased toward exactly the wide low-lying arterials any
   topographic model already flags. Report **point hit rate only**, on the *alagamento* set
   (transient street ponding from drainage failure — what we model), never the *inundação* set
   (watercourse overflow — what we do not).

### M12 — Landslide susceptibility · **4 days** — the cheapest high-value extension, ship it first
`diag_geotech.wgsl`: infinite-slope factor of safety driven by the wetting front the solver **already
computes**.
```
FS = c'/(γ_s·z_s·sinβ·cosβ) + tanφ'/tanβ − (m·γ_w·tanφ')/(γ_s·tanβ),   m = min(1, Fcum/(z_s·Δθ))
```
β from `dzx/dzy`; `c'`, `φ'`, `γ_s` from the manifest LUT (already-defined columns). ~40 lines of
WGSL, one LUT column, one Overlay registry entry. Extremely high São Paulo relevance (*encostas*), and
genuinely novel next to every other browser flood tool. **Gate:** renders through the existing overlay
path with zero engine change; FoS < 1 region compared against a published São Paulo susceptibility map
as a qualitative sanity check, reported as agreement fraction, never as a validated hazard product.

### M13 — Fluvial (rivers) + detention basins · **2 weeks**
`F_SOURCE` on inflow-region cells with a discharge hydrograph, `F_SINK_BUDGETED` for piscinões, plus
`FLAG_PERM_WATER` handling in the Δt reduction (already implemented) and channel bathymetry burn.
High São Paulo relevance — Aricanduva, Tietê, Tamanduataí — and it turns "rain on a neighbourhood"
into "rain on a neighbourhood with the Aricanduva rising", which is the actual failure mode.

**The solver work is one switch case. The real cost is data:** a DTM has no channel bathymetry, so the
channel is a flat-bottomed trench of unknown depth. **Ship option (ii) by default — mask permanent
water bodies out of the routing domain — and offer option (i), a trapezoidal channel burned from OSM
waterway width plus an assumed depth, behind a "synthetic bathymetry" toggle that forces the amber
banner and sets the validity flag on every affected cell.**
Cross-check available: Aricanduva piscinões ≈ **1,400,000 m³** total; measured 10-yr peak flow went
**165 → 24 m³/s** with the reservoirs in place.
**Refused: full fluvial routing of the upstream catchment.** That needs a catchment model above the
domain; use an externally supplied hydrograph, which is what this is.

### M14 — Coastal + heat overlay + wind-driven rain · **2 weeks**
- **Coastal / sea level — ~4 days.** `F_STAGE_DIRICHLET` on a region of sea cells, constrained to
  hydraulically connected cells. Series = tide + surge + SLR offset. Makes the "any coastal region"
  story real. **Zero São Paulo relevance** (inland plateau, ~730–800 m) and it is the most
  scientifically criticised method there is — bathtub over-predicts extent ~36%, depths up to 100%,
  extent errors can exceed 200%. **Ship it labelled loudly as a static what-if, never as a
  simulation, never as a global fill.**
- **Heat — ~5 days, almost all Python, zero engine work.** `landsat_lst.py` adds an `lst` layer
  (Landsat 8/9 Collection 2 Level-2 `ST_B10`, 30 m, free, STAC-discoverable) and the existing Overlay
  path renders it. Optionally a *fitted* statistic — LST regressed on GHSL impervious fraction and
  NDVI — defensible precisely because it is a fit to observations, not a physics claim. Labelled
  unambiguously: *"observed land surface temperature, Landsat 8/9, date X — not a simulation, not air
  temperature."* That last clause matters: LST is not what a person feels, and conflating them is the
  standard failure of heat-map products. **A UHI surface-energy-balance simulation is refused** — it
  shares no equations, no state and no passes with water routing, and would be a second project
  wearing this one's clothes for 6+ weeks and a worse result.
- **Wind — ~3 days, and it is not the thing you asked for.** **Refuse the simulation.** Physically
  honest urban wind needs RANS/LES CFD over building geometry: a mesh generator, a second solver, a
  turbulence model and a validation programme — 3–6 months, no interactive path. The cheap version
  (noise-advected particles) is **decoration that actively damages credibility**, because it looks
  simulated when it isn't while sitting next to depths that *are*. **What to build instead:
  wind-driven rain obliquity** — a wind vector that tilts the rainfall vector so sloped and vertical
  surfaces receive `i·(1 + (U/w_t)·tanθ)` and leeward areas receive less. Real, cited, cheap, plugs
  into the rain Forcing as a per-cell multiplier, changes the answer in a defensible direction, and
  gives you a wind slider that is not a lie. **The refusal is documented in `docs/hazards/wind.md`,
  not silently omitted.**

### Not scheduled — refused, with the extension point named so a future decision is an addition
| Item | Cost | Why refused | The seam that already exists |
|---|---|---|---|
| **Snow / snowmelt** | 4 days *(because the Forcing exists)* + the snowpack model | Zero São Paulo value. Lowest ratio in the corpus. | `F_SOURCE` + a per-cell SWE budget. Build only if a snow city is actually targeted, degree-day only, never energy balance. |
| **1D–2D SWMM sewer coupling** | 6–10 weeks **plus data that does not exist** | GeoSampa's "Rede de Drenagem" is 1:2,000 centreline geometry from the 2004 Modelo Digital da Cidade; **its metadata does not indicate diameters or inverts**. Building it is *fabricated precision* — the worst failure mode this project has. Also needs sign-flip damping + under-relaxation. | The road-restricted sink already reproduces a full coupled model's peak inundation volume to ±0.7–2.6% (idealised) / ±2.0–6.9% (real). A real network arrives as a new Forcing mode writing into the same per-cell sink buffer. **EA Test 8B is the ready-made validation case** (1400 mm culvert, ~1070 m, invert 2 m below ground, 1 m² manhole at 467 m, 1.6 m³/s baseflow, free outfall) — ~2 weeks when the data appears. |
| **Subgrid / city scale (M15, research)** | months | Do not start before M11. | §6.9's three identities + `tiling` in the loader make it additive. Casulli 2009 / Volp et al. WRR 49, 2013. |

---

## 8. Test strategy

| Tier | What | Where | Runner | Gate |
|---|---|---|---|---|
| **Unit (TS)** | hyetograph volume closure, IDF, wire→GPU packing, scenario round-trip, dt policy, ledger carry, limits arithmetic | `packages/*/test/unit/` | vitest, CPU | every push |
| **Unit (Py)** | CRS incl. Norway 32V / Svalbard, categorical-vs-continuous warp, TR-55 CN, Rawls table, Priority-Flood vs a hand-built 5×5, IDF guards, manifest round-trip | `py/tests/` | pytest | every push |
| **Contract / spec sync** | schema ↔ generated TS types ↔ pydantic; forward-compat with unknown keys and unknown layers | `spec/` | `just check-spec` | every push |
| **Tier 0 — machine precision** | lake at rest (exact), lake over a dry bump, closed-basin mass, **determinism**, NoData/NaN hygiene | `bench/cases/tier0/` | Dawn/lavapipe + Dawn/macOS | every push, <30 s |
| **Tier 1 — analytic** | SWASHES rain-plane, MacDonald, Thacker | `bench/cases/tier1/` | Dawn/lavapipe | every push |
| **Tier 3 — pinned failure** | Ritter dry-bed dam break | `bench/cases/tier1/` | Dawn | every push |
| **Differential** | identical WGSL under Dawn vs wgpu | `bench/harness/differential.ts` | both | nightly, L∞ ≤ 1e-4 m |
| **Tier 2 — benchmark** | EA Test 2 (every push — it is milliseconds), EA Test 8A (per milestone) | `bench/cases/tier2/` | dev machine | committed results + staleness check |
| **Tier 4 — model-to-model** | SFINCS subprocess, null models | `bench/cases/tier4/` | dev machine | characterisation, committed |
| **Perf** | cell-updates/s, ms/pass, by device | `bench/cases/perf/` | self-hosted M1 Max | nightly, ≤15% regression |
| **Visual regression** | headless screenshots vs device-keyed goldens | `packages/viewer/test/` | Playwright, pixelmatch 1% | nightly |
| **Ledger** | asserted on **every** bench case | `bench/harness/` | automatic | — |

**Regression-testing a GPU float solver — the actual answer, three layers because one is not enough:**

1. **Exact hash, fixed runner.** Race-free kernels *are* bit-deterministic on a fixed device (proven
   by the θ=1.0 control). `ubuntu-latest` + Dawn/lavapipe is a fixed, software, fully deterministic
   device. Golden depth fields as `.npy` + **BLAKE3**. Gate: **hash equality, no tolerance.** Any
   change to a shader, pass order, workgroup size or dispatch count changes the hash — including
   changes that are numerically tiny but semantically real.
2. **Numeric tolerance, any device.** On dev machines and `macos-14`, cross-vendor fp differs (FMA
   contraction, `pow`/`sqrt` ULP, fast-math). Gate: **L∞ ≤ 1e-4 m, L2 ≤ 1e-5 m** against the golden,
   plus the ledger gate.
3. **Determinism as a race detector.** Same device, 3 repeats, `differingFloats === 0`. This is a
   *different* test from (1): (1) catches "the answer changed", (3) catches "the answer is not a
   function of the input". (3) catches bugs (1) would happily bless as a new golden.

Goldens are regenerated only by `npm run golden:accept`, which **requires `GOLDEN_REASON=` and writes
it into the commit message**. Accepting a golden must be a deliberate act with a stated justification.

**Three enforcement tests that are architecture, not hygiene:**
`test_no_absolute_z_in_shaders` (greps momentum/limiter/continuity for a `z` binding);
`test_no_wgsl_in_bench` (a copied shader means the benchmarks stop validating the product);
`test_no_forbidden_ui` (greps for address search / risk score / confidence percentage).

**GitHub Actions has no GPU — be honest about it rather than pretending.** Tiers 0 and 1 run there on
**lavapipe**, which is a real deterministic software Vulkan device and is what makes the exact-hash
gate possible at all. Tiers 2 and 4 and perf run on the dev machine via `just verify`, which writes
`docs/validation/results/*.json` and **commits them**; a CI job asserts those results are not stale
relative to the shader hashes. `just docs-validation` renders them into the public page linked from
the in-app banner. **That staleness check is what makes "validated" a claim you can defend rather than
one you made once.**

---

## 9. Toolchain and dependencies

### 9.1 JavaScript / TypeScript

```
node 26.5.0 · pnpm workspaces · typescript 7.0.2 (5.9 as a documented escape hatch)
vite 8.1.5 · vitest 4.1 · playwright 1.62 · three 0.185.1 · @webgpu/types 0.1.71
zod 4.4 · json-schema-to-typescript 15.0 · wgpu-matrix 3.4 · zustand 5
webgpu 0.4.0  (Dawn node bindings, dev-only, 70 MB; ships darwin-universal, linux-arm64,
               linux-x64, win32-x64)
deno 2.9.3    (built-in WebGPU on wgpu-rs — the second implementation for differential testing)
blake3-wasm · dependency-cruiser (enforces B1)
```
**`npm approve-scripts webgpu` is required** — npm 11 blocks postinstall scripts by default and the
Dawn binary is placed by one. This wastes an hour if you do not know it.

### 9.2 Python — the 3.14 wheel risk, resolved

**[PICK] Pin 3.13 with `uv`, plus a `continue-on-error` 3.14 CI job.** Not because 3.14 is broken —
the core five (`rasterio` 1.5.0, `pyproj` 3.7.2, `numpy` 2.5.1, `scipy` 1.18.0, `shapely` 2.1.2) all
ship cp314 arm64 wheels, verified independently by all three designs. **The pick is driven by the
disagreement itself:** three careful readings of the same PyPI index disagreed on `pyogrio`
(cp314 vs cp314t-only) and on `numba` (0.66.0 stable vs 0.67.0rc1). That disagreement *is* what a
wheel long tail looks like, and **there is zero upside to 3.14 for this workload.** `numba` carries
`priority_flood.py` and is not where you want to be an early adopter. `rasterio ≥ 1.5` already
requires ≥ 3.12, so 3.13 is the modern branch. Flipping later is one line — the core five are verified
on both.

**The real casualties are not Python-version-shaped and are designed out rather than pinned around:**

| Package | Status | Resolution |
|---|---|---|
| **`richdem`** | newest wheels are **cp37**, no `pyproject.toml`, fails on 3.11+ | **Write Priority-Flood ourselves** — Barnes 2014, `@numba.njit`, heap-based, ~80 lines. We need the fill *delta* not the filled surface anyway. |
| **`pysheds`** | **GPL-3.0** despite the vibe | **Banned by the licence allow-list.** Importing it obligates the whole project. |
| **`pdal` (python)** | **no PyPI wheels at all**, sdist only, needs the native lib | **Not used.** `laspy` + `lazrs` + `binned_statistic_2d`. GeoSampa LAZ is already ground-classified; the only PDAL stage you'd use is `writers.gdal` ≈ 15 lines of numpy. |
| **`fiona`** | tops out at **cp313** | **Banned.** Use `pyogrio`. |
| **`GDAL` (bindings)** | no cp314, sdist only | **Never installed separately** — GDAL comes inside the rasterio wheel; PROJ comes inside pyproj. |
| **`whitebox-workflows`** | works, but is **freeware, not open source**; `whitebox-tools` is explicitly **legacy** | **Banned.** |

**This removes conda-forge, pixi and Homebrew from the critical path entirely.** The whole toolchain
is `uv sync`, which is a materially better contributor experience than a conda environment file.

```toml
requires-python = ">=3.13,<3.15"
dependencies = [
  "rasterio>=1.5,<2", "pyproj>=3.7,<4", "numpy>=2.3,<3", "scipy>=1.16,<2",
  "numba>=0.62", "shapely>=2.1,<3", "pyogrio>=0.13", "geopandas>=1.1",
  "pyarrow>=25", "rioxarray>=0.20", "pystac-client>=0.9",
  "laspy[lazrs]>=2.7", "typer>=0.16", "pydantic>=2.11", "jsonschema>=4.23",
  "httpx>=0.28", "orjson", "platformdirs", "tqdm",
]
[project.optional-dependencies]
service = ["fastapi", "uvicorn"]     # the seam, not built in v1
dev = ["pytest","pytest-cov","hypothesis","ruff","mypy","check-jsonschema","datamodel-code-generator"]
```

### 9.3 Data sources on the critical path — all zero-auth

| Layer | Source | Access |
|---|---|---|
| Elevation, global | **Copernicus GLO-30** | `s3://copernicus-dem-30m` via `/vsis3/` + `AWS_NO_SIGN_REQUEST=YES`. **Verified 200, range-readable, no key.** |
| Elevation, South America | **ANADEM** | OpenTopography `OTSDEM.082025.4674.1`. **EPSG:4674 (SIRGAS 2000), not WGS84.** Mean bias 9.6 → 1.5 m vs GLO-30 (FABDEM 2.16 m in the same comparison). |
| Elevation, São Paulo | **GeoSampa MDT 2017** | 8 pts/m² nominal, 5,362 tiles / ~1,544 km². Mirrored once. |
| Land cover | **ESA WorldCover v200 (2021)** | `s3://esa-worldcover`, 10 m, CC-BY 4.0, no auth |
| Impervious fraction | **GHSL GHS-BUILT-S R2023A** | 10 m, **ESRI:54009 Mollweide — must reproject** |
| Curve Number | **GCN250** | 3 ARC variants, CC-BY |
| Soil group | **HYSOGs250m** | Earthdata login (the one auth on the path; degrades to a WorldCover-implied HSG) |
| Buildings | **Overture** | `s3://overturemaps-*`, ODbL, GeoParquet |
| Rainfall IDF | Martinez & Magni 1999 hardcoded → national → **PXR-4** | closed form, no download |

**Refused: OpenTopography as a default** (free tier is 50 calls/24 h non-academic — dead by lunchtime
with 10 users; dev feature flag only). **Refused: FABDEM** (CC BY-NC-SA — non-commercial *and*
share-alike, infects derivatives). **Refused: Mapbox Terrain-RGB** — assume extracting elevation for
physics is not permitted until legal review; Terrarium (`s3://elevation-tiles-prod`, 1/256 m = 3.9 mm
quantum, 26× finer than Mapbox's 0.1 m) is the only tiled-elevation source used, and only for the 2D
companion map.

### 9.4 Licence hygiene — a CI gate, not a good intention

Project ships **MIT**, enforced by `pip-licenses` + `license-checker` with an allow-list.
GPL tools — SFINCS (GPL-3.0), LISFLOOD-FP (GPL-3.0), ANUGA (GPL-2.0+) — run as **containerised
offline subprocesses**, file in / file out, never linked, never imported, never vendored.
The Copernicus attribution string is **mandatory** and emitted verbatim into `provenance.json`,
`attribution[]` and the app's ProvenancePanel:

> © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the
> European Union and ESA; all rights reserved

`rio-rgbify` is abandoned with a known bug requiring a manual patch — keep it off the critical path.

---

## 10. The first week, task by task

**Day 1 — start the long-latency clocks first, then scaffold.** *(These two emails are the highest
expected-value actions available today; their lead time, not their work, is the longest pole.)*
1. **Email `fcerm.evidence@environment-agency.gov.uk`** for the SC120002 benchmark data packages,
   Tests 2, 8A and 8B. State non-commercial research use and **ask explicitly whether the input
   packages may be redistributed.** Draft in `tools/ea-data-request.md`. Gates M6.
2. **Send the four GeoSampa questions** (`tools/geosampa-questions.md`): (i) vertical datum of MDT
   2017 — orthometric (Imbituba / MAPGEO2015) or SIRGAS 2000 ellipsoidal? (ii) the actual reuse
   licence terms (metadata says access `semRestricoes` but use is "governed by formal licensing terms"
   without naming them); (iii) does GeoSampa ship a 0.5 m raster or only LAZ? (iv) does "Rede de
   Drenagem" carry diameters and inverts? Answer (i) is worth several metres; answer (iv) alone
   decides whether 1D coupling is ever possible.
3. `git init`; MIT LICENSE; README stating scope and honesty posture on the first screen;
   pnpm workspaces; `tsconfig.base.json`; `justfile`; `.python-version` = `3.13`;
   `uv python pin 3.13 && uv sync`; assert `import rasterio, pyproj, numba` is clean.
4. `pnpm add -D webgpu@0.4.0 @webgpu/types vitest typescript` **and `npm approve-scripts webgpu`.**
5. `bench/deno.json`, `bench/harness/device.ts`, `bench/run.ts`, `bench/node.ts` —
   `just bench hello` prints adapter info + limits under **both** runtimes. **(M0 gate 1.)**
6. `.github/workflows/ci.yml` — `ubuntu-latest` + lavapipe and `macos-14`. **Get CI green today.**
7. Commit `docs/adr/0003-h-and-face-delta-never-absolute-z.md` and
   `0007-ping-pong-q-not-in-place.md` **now**, with the evidence in them, while the reasoning is
   fresh. These two are the load-bearing ADRs.

**Day 2 — lake at rest. The single most important day in the project.**
8. `shaders/common.wgsl` — `SimParams`, `Grid`, `idx()`, LUT decode, `WET_DRY = 2e-4`.
9. `shaders/init_faces.wgsl` — `dzx`, `dzy` from `z`. **Unit-test that it is exact against an fp64
   CPU reference.**
10. `momentum_x.wgsl` / `momentum_y.wgsl` (θ=1 first, Bates only) + `limiter.wgsl` +
    `continuity.wgsl` (operating on **volume**, calling `subgrid.wgsl`'s identities). ~250 lines.
    **`q` ping-ponged from the first commit** — do not reproduce the race.
11. `gpu/buffers.ts` with the arithmetic proving 4096² fits in 64 MiB/field; `gpu/layouts.ts` with the
    three explicit bind groups; `Solver.ts` with two parity bind groups created once.
12. `bench/cases/tier0/lake_at_rest.ts` — 800 m datum, 1% slope + bumps + bowl, at 1024²/2048²/4096².
    **Assert `max|q| === 0.0` exactly. (M0 gate 2.)**
13. `bench/cases/tier0/lake_over_dry_bump.ts` — the case that kills a wrong `ĥ` formula.
14. **The absolute-`z` variant that must FAIL. (M0 gate 3.)**
    *If gate 2 fails: stop everything. Escalate to a two-float split of the η reconstruction before
    writing anything else. A day here beats a catastrophe in month four.*

**Day 3 — throughput and determinism.**
15. `bench/cases/perf/throughput.ts` and `workgroup_sweep.ts` — 1024²/2048²/4096² × {8×8, 16×16, 32×2},
    via `timestamp-query` from the start. Commit `docs/validation/results/throughput.json`.
    **Pick the default resolution tier from the measurement. (M0 gate 5.)**
16. `bench/cases/tier0/determinism.ts` — 3 repeats, bit-compare, **with θ = 0.8**.
    **(M0 gate 4 — the gate that forces the ping-pong.)**
17. `bench/harness/differential.ts` — same case under Deno/wgpu, L∞ ≤ 1e-4 m.
18. Wire all Tier 0 into `ci.yml`. **Exit criterion for the day: CI is red if the physics is wrong.**

**Day 4 — the ledger, and the Forcing interface before there are hazards to retrofit it to.**
19. `Ledger.ts` + the workgroup tree reduction → one `atomicAdd`/workgroup in litres → i64 hi/lo
    accumulate → 3-deep async staging ring → fp64 CPU mirror. Separate `CH_CLAMP_GAIN` /
    `CH_CLAMP_LOSS` channels from the start.
20. `bench/cases/tier0/closed_basin.ts` — `|residual|/V_rain < 1e-6`. **(M0 gate 6.)**
21. `forcing/Forcing.ts` + `shaders/forcing.wgsl` — **all six mode constants declared, two
    implemented.** Writing all six now costs an hour and stops the interface being shaped around rain
    alone.
22. `sources.wgsl` with `F_SOURCE` and `F_SINK_STATEFUL` (incremental SCS-CN + Ksat floor).
23. `reduce_hmax.wgsl` two-stage → `clock.dt` on the GPU, **no readback**; `CH_CFL_VIOLATIONS` atomic;
    assert zero at α = 0.5, `dtIntervalSteps = 16` on the closed basin.
24. `Flags.ts` + bits 0/1/2/3/5.

**Day 5 — the interface, written down; the report, generated.**
25. Draft `spec/csb-1.schema.json` and `spec/csb-1.md` with **only what M1 needs** (`csbVersion`,
    `grid`, `layers.z`, `solverHints`, `provenance`, `disclaimer`), including the **bold warning** that
    `z` must be f32 and datum-relative and must never be u16-quantised for hydraulic use.
26. Hand-build `spec/fixtures/minimal.csb` — 64×64, ~40 KB, **committed**.
27. `packages/bundle/src/{types,load,pack}.ts` against the fixture; `just bench load-fixture` runs 100
    steps on it under Deno. **The bundle boundary is proven end-to-end in week 1, before any real
    geospatial code exists.**
28. `bench/harness/report.ts` → `docs/validation/results/*.json` and `docs/validation/index.html`,
    **committed**. The validation report is a build artefact from week one, not something written at
    the end.
29. `bench/harness/golden.ts` — BLAKE3 + the `GOLDEN_REASON=` guard.
30. Start `docs/NOT-MODELLED.md` now, while the list of things you know you are not modelling is
    freshest. It grows every week and it ships in the UI.

**End-of-week state.** No pixel has been rendered. There is a solver whose still water is provably
motionless to the last bit, whose mass balances to a part in 10⁶, which is proven race-free, which
runs identically under two independent WGSL implementations, whose Δt is GPU-resident and
frame-independent, whose hazard interface is declared, and which regenerates its own validation page.
Two external data clocks are ticking. **That is the correct shape for week one, and week two is when
it gets a face.**

---

## 11. Open questions

### Must be answered by the user (a decision, not a spike)
1. **Does "wind" need to appear in the product at all?** My recommendation is to refuse the simulation
   and ship wind-driven-rain obliquity (~3 days, honest, cited) with the refusal documented. If the
   answer is "wind must look like wind", the honest cost is 3–6 months and a second physics codebase,
   and I would argue against it. **This is the single biggest scope decision in the plan.**
2. **Is this project ever commercial?** Decides whether FABDEM (CC BY-NC-SA, non-commercial *and*
   share-alike, infects derivatives) is even a fallback. Currently designed out in favour of ANADEM +
   GLO-30, which costs nothing — but the answer also affects whether derived São Paulo tiles can be
   published at all, pending the GeoSampa licence answer.
3. **Which São Paulo IDF standard?** DAEE/CTH (Martinez & Magni 1999) vs the municipal "Precipitação
   de Projeto" (Carvalho, Amadio, Goi & Magni 1999, `K_T = 1.0031 + 0.50764·[−ln ln(T/(T−1))]`). They
   give different numbers. My pick is Martinez & Magni, cited in the manifest, with the alternative
   documented. **Never average them.** Confirm.
4. **Target device floor.** Everything is budgeted against WebGPU spec defaults
   (`maxStorageBuffersPerShaderStage = 8`, `maxStorageBufferBindingSize = 128 MiB`,
   `maxBufferSize = 256 MiB`). Confirm we care about mid-range Windows/Android, or we can relax and
   simplify several passes.
5. **Is 4096² a v1 requirement or a v1 ceiling?** It fits and it is ~42 s per storm, but it forbids
   compare mode and requires raised limits.

### Must be resolved by an external answer (asked Day 1, gates named)
6. **Will the EA send the SC120002 data packages, and may they be redistributed?** Gates M6. If not,
   M6 is marked NOT ACHIEVED rather than redefined.
7. **GeoSampa vertical datum** — orthometric or ellipsoidal? Gates M7. `vertical_datum.py` **raises**
   on unknown, so this cannot fail silently. Worth several metres, i.e. larger than every depth
   simulated. Note `cem-usp/mdt-sampa` flags geoid adjustment as still pending.
8. **GeoSampa reuse licence.** Blocks redistributing derived tiles, not local use.
9. **Does GeoSampa ship a 0.5 m raster or only LAZ?** Plan for LAZ; the existence of two community
   repos whose entire purpose is gridding it (`geoinfo-smdu/usando-MDT`, `cem-usp/mdt-sampa`) is
   strong evidence. Costs a day either way.
10. **Does "Rede de Drenagem" carry diameters and inverts?** A single answer decides whether 1D
    coupling is ever possible.
11. **Does a São Paulo observed flood *extent* dataset exist** (SAR, aerial, insurance claims)? If
    not, **CSI validation against reality is permanently impossible** and model-to-model vs SFINCS is
    the ceiling. Say so in `docs/validation/index.html` rather than leaving it implied.
12. **Are CGE and GeoSampa/COMDEC flood points independent, or the same municipal field records
    re-published?** If the latter, treating them as two sources double-counts the same patrol bias.

### Resolved by a spike, with the spike named
13. **The θ default for n ≈ 0.016–0.02 at Δx = 2 m** — no published value. M2 gate 5 sweeps it; M6
    re-sweeps against Test 8A and M2's answer changes if they disagree. **The largest remaining
    numerical unknown.**
14. **2 m vs 5 m default tier** — M0 gate 5 decides from measurement, not from the digest's
    extrapolation.
15. **Browser vs native throughput gap.** The 8×10⁹ cell-updates/s figure is Dawn-native on Metal with
    no reduction, no readback and no render in the frame. Safari 26 and Chrome on this machine, and a
    mid-range NVIDIA laptop, are unmeasured. M1 measures the browser; `perf.yml` tracks it
    continuously so the claim is re-verified rather than asserted once.
16. **Compatibility-mode storage buffers in the vertex stage** — ~45% of devices support zero. M9's
    exit gate includes the storage-texture fallback **and a test that forces it**.
17. **Wall-clock for the full bbox→bundle pipeline.** The digest's sub-minute figure is a *budget, not
    a measurement*. M1 gate 1 (< 60 s at 10 m) and M4 gate 2 (< 180 s at 2 m) measure it and publish
    the number.
