# Extreme-Climate Simulator — Implementation Plan

## Context

You want a 3D interactive simulator that takes a city's topography, applies extreme rainfall, and
shows where it floods — with tunable rain intensity, ground absorption, and drainage — starting with
São Paulo and eventually working for any region on Earth.

The directory `/Users/luiz/Developer/climate-simulator` is empty. This is a greenfield build.

Your choices, which this plan is built around:

| Decision | Your answer |
|---|---|
| Fidelity | **Real physics, real-time** — depths that can be defended, not game water |
| Platform | **Browser, WebGPU** — no second WebGL2 solver |
| Terrain data | **Tiered** — a global path that works anywhere + high-res LiDAR where a city publishes it |
| Preprocessing | **Local Python CLI → versioned bundle**, cleanly wrappable in a service later |
| Ambition | **Serious multi-month project**, portfolio/research grade |
| Languages | Python, TypeScript, Rust, WGSL |
| Scope | Rain/pluvial + storm drains + rivers/sea level + wind/heat/snow |

The central risk is not that this is hard to build. It is that a beautiful 3D render implies a
precision the physics does not have, and a plausible-looking wrong answer is indistinguishable from a
right one without a verification harness. So the plan front-loads verification and treats the
honesty layer as a feature, not a footer.

**On the full hazard list:** rain, drainage, rivers and sea level are all designed in as first-class
milestones. Heat is reframed as an observed-data overlay (Landsat LST) rather than a simulation. Wind
is the one where I'd push back — an honest urban wind field needs RANS/LES CFD over building geometry
(3–6 months, a second physics codebase, no interactive path), and the cheap version is particle
decoration that looks simulated when it isn't, sitting next to depths that are. **The honest
substitute is wind-driven rain obliquity** (~3 days): a wind vector tilts the rain vector so windward
faces and slopes receive more, leeward less. Real, cited, cheap, and gives you a wind slider that
isn't a lie. Snow is scheduled last and only if you target a snow city. §11 has the costs; the call
is yours.

---

## 1. What I verified live (not assumed)

Everything below was checked from this machine during planning. This is what separates this plan from
a plausible one.

| Claim | Result |
|---|---|
| **Copernicus GLO-30** anonymous S3, no key | ✅ HTTP 206 range read on the São Paulo tile — **but it is a DSM (surface model), see §2** |
| **ANADEM** bare-earth DTM for South America | ✅ `https://metadados.snirh.gov.br/files/anadem_v1_tiles/anadem_v1_23K.tif` — 2.05 GB, `accept-ranges: bytes`, HTTP 206, valid TIFF, **no key** |
| **ESA WorldCover v200** anonymous S3 | ✅ HTTP 206 |
| **Terrarium** terrain tiles | ✅ HTTP 200 |
| **EA 2D benchmark reports** (SC120002, SC080035) | ✅ both download directly, 5.3 MB / 6.6 MB |
| **Headless WebGPU** for CI benchmarking | ✅ **Deno 2.9.3 runs WGSL compute on this M1 Max with no flags.** Adapter limits: `maxBufferSize` 19,169 MiB, `maxStorageBufferBindingSize` 4,096 MiB, `maxStorageBuffersPerShaderStage` 31 |
| **Python 3.14 wheels** | ✅ rasterio 1.5.0 ships cp312/cp313/**cp314**. Plan still pins 3.13 — see §10 |
| macOS 26.5.2 / Safari 26 | ✅ WebGPU available; M1 Max 24-core GPU, Metal 4 |
| **GeoSampa LiDAR download** | ❌ **WAF-blocked.** `downloadArquivo.aspx` returns PRODAM "Requisicao Bloqueada" — with a browser UA it 301s to an HTML page, never the LAZ. Automated bulk ingest is not viable |
| **GeoSampa WFS** | ✅ **Fully scriptable, no auth, GeoJSON, EPSG:31983** — this is a much better story than expected, see below |
| **GEDTM30** global bare-earth DTM (CC-BY-4.0) | ⚠️ **Candidate, unverified.** `s3.opengeohub.org` returned HTTP 500 on three attempts. Day-1 spike |

### The find that changes the validation plan

GeoSampa's WFS publishes layers nobody in the research found:

| Layer | Features | What it gives you |
|---|---|---|
| `mancha_inundacao_5` / `_25` / `_100` | 198,488 / 304,724 / **424,765** | **Official FCTH-modelled flood depth surfaces at 5/25/100-year return periods.** Each polygon is ~20–130 m² (a vectorized raster cell) carrying `qt_elevacao`, `qt_cota_inundacao`, **`qt_profundidade_maxima` (0.01–7.29 m)**, `qt_tempo_retorno`, `nm_bacia_hidrografica`. Updated 2024-08-23 |
| `reservatorio_amortecimento` | 72 | Piscinões with **`qt_volume_maximo_capacidade`** and emptying type — real detention-basin parameters |
| `drenagem` | 28,117 | Drainage centrelines with channel type. **No diameters, no inverts** — confirms the sink-term approach is forced, and correct |
| `quadricula_folha_mdt_mds_2020` | 5,401 | The LiDAR tile index, enumerable via WFS — no articulação shapefile download needed |
| `risco_ocorrencia_alagamento` | 192 | Historical street-ponding points |

The research digest concluded *"no observed flood extent exists for São Paulo… CSI validation against
reality is permanently impossible."* That is now superseded. `mancha_inundacao` is still a **model**
(FCTH's, from the Plano Diretor de Drenagem) and it is *inundação* (watercourse overflow), not
*alagamento* (pluvial street ponding) — so it validates channel behaviour and depth magnitudes, not
pure rain-on-grid. But it is the city's own authoritative reference, at return periods that match
what your IDF curve produces, free and bbox-queryable. It replaces "run SFINCS yourself" as the
primary model-to-model target and it is far cheaper.

---

## 2. The architecture, in one screen

```
 Python (py/climatesim)          spec/csb-1.schema.json          Browser (packages/*)
 ──────────────────────          ──────────────────────          ────────────────────
 sources → warp → condition               ▲                      bundle/load → GPUBuffers
   → derive → encode  ────►  x.csb  ──────┘  ├── validated ─────► solver (WGSL, headless-capable)
                          (a directory                              ├─ momentum_x / momentum_y
                           of .gz blobs)                            ├─ limiter (Mei K positivity)
                                                                    ├─ continuity (on VOLUME)
 bench/ (Deno + Node/Dawn) ── imports the SHIPPING .wgsl ───────►   ├─ sources (all Forcings)
   tier0/1/2/3/4 + perf          verbatim, never a copy             └─ reduce_hmax → GPU clock
                                                                 viewer (three.js — a guest)
                                                                 app (the only DOM/human layer)
```

**Four boundaries. Everything else follows.**

**B1 — the solver depends on `GPUDevice` and nothing else.** No three.js, no DOM, no bundle format.
The identical WGSL runs in Chrome, Safari, Node/Dawn and Deno/wgpu. There is no "test build" of the
physics. Enforced by `dependency-cruiser`. If this leaks, the whole verification story is theatre.

**B2 — `spec/` is top-level and owned by neither half.** `spec/csb-1.schema.json` is normative; TS
types are generated from it, Python pydantic validates against it, CI fails on any drift.

**B3 — we own the `GPUDevice`; three.js is a guest.** three.js `WebGPUBackend` requests
`featureLevel: 'compatibility'` and `requiredLimits: {}`, and in compat mode ~45% of devices support
**zero** storage buffers in the vertex stage. We call `requestAdapter`/`requestDevice` ourselves with
limits derived from `adapter.limits`, then pass the device to `new WebGPURenderer({ device })`.
Verified against r185 by source reading (`WebGPUBackend.js:209` only takes the compat path when no
device is passed; `:250` accepts ours; `:254` clears `compatibilityMode`). **No fork needed.**

**B4 — `Forcing` is the hazard boundary.** Rain, infiltration, storm drains, river inflow, sea stage,
detention basins and snowmelt are one 32-byte WGSL struct with a 6-value mode enum, dispatched from
one `switch` in `sources.wgsl` — a pass the hydraulics never touches. Every Forcing books its volume
into exactly one ledger channel; **a hazard that does not conserve mass cannot merge**, enforced by
test. That invariant is what stops extension points from rotting the core.

### Key decisions

| Decision | Choice | Why |
|---|---|---|
| Solver | **Bates 2010 local-inertial + de Almeida 2012 θ-stencil**, Arakawa-C staggered grid, semi-implicit friction, Mei K limiter, Froude clamp | Same equations as LISFLOOD-FP, SFINCS, Wflow.jl. CFL linear in Δx (vs Δx² for diffusive wave). 2-cell stencil, x/y decoupled, no Riemann solver → maps to a compute shader with zero friction |
| **Terrain** | **Bare-earth DTM always.** São Paulo: ANADEM 30 m → GeoSampa LiDAR 2 m. Global: GEDTM30 if the spike passes, else GLO-30 **labelled `demType: "dsm"`** | ⚠️ **GLO-30 is a DSM.** Roofs become closed depressions that pond forever; canopy over a road becomes a dam. Built-up bias ~1.6 m vs a flood signal of a few metres — *the error exceeds the signal* |
| Buildings | Separate layer, never baked into routing. Three modes: BLOCK / STAMP / ROUGHNESS | Correct building treatment moves accuracy 33% → 85% (Schubert & Sanders 2012) |
| Infiltration | Incremental **SCS-CN + Ksat floor**; Green-Ampt behind a toggle | GCN250 gives per-cell CN globally in one COG read. The Ksat floor patches CN's fatal flaw for a *ponding* model (`f ∝ i(t)`, so puddles never drain once rain stops) |
| Drainage | Capacity-limited sink on road cells, `s = −min(D, h/Δt)`, ~150 mm/h | Road-restricted reproduces a full 1D-2D coupled model's peak volume to ±0.7–6.9%. Real SWMM coupling needs pipe diameters GeoSampa does not publish — building it would be fabricated precision |
| Rainfall | **Return period T + duration D**, not raw mm/h. Alternating-block hyetograph from Martinez & Magni 1999 IDF | "1-in-50-year 1-hour storm" means something to a user *and* a hydrologist. A flat block under-predicts peak depth |
| CRS | Auto-select metric UTM via `pyproj.database.query_utm_crs_info`; LAEA for zone-straddling | Web Mercator is **+19% cell area at São Paulo, +300% at 60°**. Rainfall volume `i·A·dt` wrong by the square of that, and the bias grows with latitude — *invisible in São Paulo testing* |
| Precision | fp32, store **depth `h`** never water-surface elevation; precompute face `Δz` | At 800 m, fp32 ULP ≈ 0.095 mm; a 10 mm film is ~100 ULPs, compounding over 22,500 steps. Sterbenz's lemma makes adjacent-cell `Δz` exact |
| Grid | **Δx = 2 m, 2048² = 4.1 × 4.1 km** default; 4096² cap; 5/10/30 m screening tiers | Cost scales Δx⁻³. São Paulo at 0.5 m city-wide = 6.2 billion cells, 3 orders of magnitude off |
| State layout | Separate `r32float` storage **buffers**, ping-ponged | Packed `vec4` at 4096² is exactly 256 MiB = the default `maxBufferSize` *and* 2× `maxStorageBufferBindingSize`. It dies at precisely the target grid size |
| Rust/WASM | **No.** | Deno's WebGPU is verified working headless here, running the identical WGSL through one fewer host language. There is no shared core to share — the core *is* the WGSL. Two reversal triggers recorded in an ADR |

---

## 3. Repo layout

```
climate-simulator/
├── LICENSE  README.md  CLAUDE.md  justfile        # `just` is the only entrypoint to memorise
├── package.json  pnpm-workspace.yaml  tsconfig.base.json  .python-version → 3.13
├── .github/workflows/{ci,differential,perf}.yml
│
├── spec/                                   ★ B2 — owned by neither half
│   ├── csb-1.schema.json                   normative; TS types generated, pydantic validates
│   ├── csb-1.md                            prose spec + byte layouts + versioning policy
│   ├── scenario-1.schema.json
│   └── fixtures/minimal.csb/               64×64, ~40 KB, COMMITTED
│
├── packages/
│   ├── solver/                             ★ B1 — zero runtime deps, no DOM, no three.js
│   │   ├── src/gpu/{device,buffers,layouts,pipelines,timing}.ts
│   │   ├── src/{SolverStatics,Solver,clock,Ledger,Flags}.ts
│   │   ├── src/forcing/{Forcing,hyetograph,idf,rain,infiltration,drainage,
│   │   │                fluvial,coastal,detention,snowmelt}.ts
│   │   └── src/shaders/                    ← bench/ imports these VERBATIM
│   │       ├── common.wgsl  init_faces.wgsl  subgrid.wgsl
│   │       ├── momentum_x.wgsl  momentum_y.wgsl  limiter.wgsl  continuity.wgsl
│   │       ├── sources.wgsl                ← the hazard extension point
│   │       └── reduce_hmax.wgsl  diag.wgsl  blit.wgsl
│   ├── bundle/src/{types,load,pack,capability,verify}.ts     # types.ts is GENERATED
│   ├── viewer/src/{Viewer,terrain/,water/,overlay/,camera/,shot}.ts
│   └── app/src/{main,state/,scenario/,ui/}.ts                # the only package that knows a human exists
│
├── bench/                                  ★ headless validation — the reason there is no Rust
│   ├── run.ts (Deno/wgpu)  node.ts (Dawn)  deno.json
│   ├── harness/{device,loadWgsl,metrics,golden,determinism,differential,report}.ts
│   └── cases/{tier0,tier1,tier2,tier4,perf}/
│
├── py/climatesim/
│   ├── cli.py                              typer: prepare | validate | inspect | fetch | fixture
│   ├── service.py                          prepare(BuildRequest) -> BundlePath — the HTTP seam
│   ├── grid.py  crs.py
│   ├── sources/{base,resolver,anadem,gedtm30,copernicus_glo30,geosampa_wfs,geosampa_lidar,
│   │            worldcover,ghsl,gcn250,hysogs,overture,osm_roads,landsat_lst}.py
│   ├── raster/{warp,vertical_datum,window}.py    # ONLY warp_continuous / warp_categorical
│   ├── condition/{voidfill,priority_flood,breach,hydro_enforce,delta}.py
│   ├── derive/{tables,manning,curve_number,soil,drainage,idf,regions}.py
│   ├── lidar/{tiles,mirror,grid_ground}.py       # laspy + lazrs, no PDAL
│   ├── bundle/{manifest,encode,writer,reader}.py
│   └── validate/{swashes,ea_test2_gen,mancha_reference,null_models,point_scoring}.py
│
├── fixtures/bundles/sp-aricanduva-30m-512/  # COMMITTED — app works with zero Python, zero network
├── docs/{adr/,NOT-MODELLED.md,hazards/,validation/}
└── bundles/  data/                          # gitignored
```

**Two lint rules that are load-bearing, not hygiene:** `packages/solver/**` may not import three.js or
touch `document`; **`bench/**` may not contain `.wgsl` files** — a copied shader means the benchmarks
stop validating the product and the entire tier structure becomes theatre.

---

## 4. Bundle format — `csb/1`

A **directory**, not an archive — works unchanged as a local path, an S3 prefix or a static web root,
and allows lazy per-layer fetch.

```
aricanduva-2m-2048.csb/
├── manifest.json        # the only file with a versioned schema
├── provenance.json      # every source URL, checksum, fetch time, licence, attribution
├── checksums.txt
└── layers/
    ├── z.f32.gz         # elevation, DATUM-RELATIVE f32 — see below
    ├── lc.u8.gz         # land-cover index into manifest.luts.landcover
    ├── hsg.u8.gz        # hydrologic soil group (0=A..3=D, 255=unknown)
    ├── imp.u8.gz        # GHSL built-surface fraction × 255
    ├── flags.u16.gz     # bitfield, ≥6 spare bits
    ├── region.u16.gz    # Forcing region id, 0 = none
    ├── bheight.u16.gz   # OPTIONAL, render only — never enters hydraulics
    └── dep_delta.f32.gz # OPTIONAL diagnostic: conditioned − raw
```

Every blob is a flat **row-major, C-order, little-endian** array of `ny × nx`. No header, no padding.
**Origin top-left; row 0 is northmost; `yAxis: "down"`** — stated once, asserted in both readers. This
is the single most common silent-flip bug in geospatial pipelines. Compression is **gzip**, decoded
with `DecompressionStream('gzip')` (zstd isn't universally available and isn't worth a bundled
fallback for ~15%).

Normative total at 2048²: ~42 MB raw, **~10.5 MB gzipped**, one-time and immutably cacheable.

**Three rules that are in bold in the spec because they are how a future contributor silently breaks it:**

1. **`z` MUST be f32 and datum-relative. Never u16-quantised.** Quantise-then-difference re-introduces
   exactly the cancellation the whole design avoids. A u16 heightmap is a *render* asset only. Saving:
   4 MB. Cost: a silent, plausible-looking wrong answer.
2. **Face `Δz` is computed on the GPU at load and never shipped.** Sterbenz makes `z_i − z_j` exact in
   fp32 once `datumOffsetM` is subtracted, so GPU-computed Δz is bit-identical to shipped Δz and saves
   33 MB of wire.
3. **Categorical layers on the wire; parameters in the manifest LUTs; evaluation on the GPU.** Don't
   bake `n`, `CN` or `Ksat` into rasters — `lc.u8.gz` is 150 KB where a `manning_u16` raster is
   megabytes, and the UI can move a "roughness ×1.2" slider with no refetch.

### Manifest — the fields that matter

```jsonc
{
  "csbVersion": "csb/1",
  "bundleId": "sha256:…",                   // content hash — scenario URLs carry this
  "grid": {
    "nx": 2048, "ny": 2048, "dx": 2.0, "dy": 2.0,   // dx MUST equal dy in csb/1
    "originX": 342180.0, "originY": 7392640.0,      // projected coords of cell (0,0) CENTRE
    "yAxis": "down",
    "crs": { "epsg": 31983, "wkt2": "…", "selectedBy": "pyproj.query_utm_crs_info",
             "maxScaleErrorPpm": 412 },
    "verticalDatum": { "epsg": 3855, "confidence": "verified|offset-applied|unresolved" },
    "datumOffsetM": 742.0                   // z_true = z + this
  },
  "quality": {
    "demSource": "geosampa_mdt_2017",
    "demType": "dtm",                       // ★ dtm | dsm | dsm-corrected  — see §2
    "coverageFraction": 1.0,
    "hydroEnforced": true, "culvertsBurned": 14,
    "knownArtefacts": ["Viaduto Aricanduva deck classified as ground — see dep_delta"]
  },
  "capabilities": { "simulate": true, "bareEarth": true,     // ★ bareEarth:false ⇒ amber banner
                    "fidelityTier": "full",                   // full | screening
                    "resolvesStreetCanyon": true,
                    "infiltration": true, "drainage": true, "buildings": true },
  "luts": { "landcover": [ {"idx":0,"worldcover":10,"name":"Tree cover","n":0.09,
                            "cnByHsg":[30,55,70,77]}, … ],   // 1D values reduced 15–30% for 2D
            "hsgKsatMmH": [117.8, 29.9, 7.6, 1.0] },
  "hydrology": {
    "idf": { "family":"martinez_magni_1999",
             "form":"i_mm_per_min = 39.3015*(t+20)^-0.9228 + 10.1767*(t+20)^-0.8764 *(-0.4653 - 0.8407*ln(ln(T/(T-1))))",
             "validMinutes":[10,1440], "minReturnPeriodYears":1.05 },
    "drainage": { "mode":"road_restricted", "roadCapacityMmH":150.0, "serviceRadiusM":25.0 },
    "climateScaling": { "alphaPerDegC":0.07, "uiRange":[0.04,0.08], "superCC":0.14 }
  },
  "regions": [ {"id":2,"kind":"inflow","name":"Córrego Aricanduva","drainageAreaKm2":34.7},
               {"id":3,"kind":"basin","name":"Piscinão Aricanduva I","capacityM3":260000} ],
  "boundary": { "default":"free_outflow", "edges":{"n":"wall","s":"free","e":"free","w":"wall"} },
  "solverHints": { "theta":0.8, "alphaCfl":0.5, "wetDryM":2e-4, "dtIntervalSteps":16,
                   "maxDepthForDtM":3.0, "buildingMode":"block" },
  "attribution": [ "© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved", … ],
  "disclaimer": "This product is not for navigation, regulatory, permitting, or other legal purposes."
}
```

### `flags` bitfield (u16 — 8 bits used, ≥6 spare)

```
0 BUILDING     no-flow in BLOCK mode          4 DOMAIN_EDGE   open boundary unless overridden
1 ROAD         drainage-sink eligible         5 DRAIN_SERVED  within serviceRadiusM of a drain line
2 PERM_WATER   no-flow; excluded from dt      6 CONDITIONED   modified by hydro-enforcement
3 NODATA       outside valid DEM              7 FR_WATCH      low-n cell where Fr>1 is expected
```

### Versioning and degradation

- Client refuses an unknown **major**; additive fields never bump it; unknown keys and unknown layer
  ids MUST be ignored.
- **A missing optional layer is a *capability*, not an error.** The UI **greys out and annotates**
  disabled controls rather than hiding them — a user who can't find the infiltration slider assumes
  the model has none; one who sees it greyed out with *"requires HYSOGs layer — rebuild with
  `--infiltration`"* learns something true.
- `layers[].tiling` is `null | {tileSize, cols, rows, pathTemplate, sha256[]}`. v1 always emits `null`
  and **the loader implements both branches from day one** (~30 lines). That is the entire cost of
  city-scale readiness, paid now.
- `prepare` writes to a temp dir and renames atomically, **`manifest.json` last**, so a crashed build
  never leaves a loadable partial bundle.

---

## 5. The solver

**Momentum** (face `i+½`, x and y fully decoupled):

```
q^(n+1) = [ q^n − g·ĥ·Δt·S^n ] / [ 1 + g·Δt·n²·|q^n| / ĥ^(7/3) ]     ← friction in the DENOMINATOR
ĥ_{i+½} = max(h_i+z_i, h_{i+1}+z_{i+1}) − max(z_i, z_{i+1})           ← NOT an average, NOT max(h_i,h_{i+1})
S^n     = ∂η/∂x, computed from precomputed face Δz                     ← sign-check against SWASHES, not lake-at-rest
```

de Almeida θ-weighting replaces `q^n` in the numerator with
`θ·q^n_{i−½} + ((1−θ)/2)·(q^n_{i−3/2} + q^n_{i+½})`; θ=1 recovers Bates.
It exists because Bates chequerboards on smooth low-friction surfaces — and urban asphalt
(n ≈ 0.016–0.02) is **outside the scheme's documented validity envelope (n ≥ 0.03)**. Mitigation is
mandatory: θ-stencil, depth-varying Manning (n = 0.10 below 0.03 m), and **flag** cells with Fr > 1
rather than silently reporting their depths.

**Continuity** operates on **volume**, not depth, via three identity functions in `subgrid.wgsl`
(`cellVolume`, `volumeToDepth`, `faceConveyance`). Ten minutes now; it is the only thing in the plan
that is a genuine rewrite if skipped, and it is what makes Casulli/Volp subgrid additive later.

**Other terms:** Mei K positivity limiter `K = min(1, d·lx·ly / (Σf_out·Δt))` · Froude clamp
`|q| ≤ h^(3/2)√g` · drainage `s = −min(D, h/Δt)` (uncapped drives h negative → NaN through the whole
domain) · `Δt = α·Δx/√(g·h_max)`, α = 0.5, h_max via GPU reduction every 16 steps.

**Pass order per substep:** `momentum_x` → `momentum_y` → `limiter` → `continuity` → `sources` →
`reduce_hmax`. Momentum is **split x/y** because a fused pass needs 9 storage bindings against a spec
default of 8. `q` is **ping-ponged, not written in place** — the de Almeida stencil reads `q[i±1]`,
and a probe during planning measured 1,039,959 of 1,048,576 floats differing between two identical
θ=0.8 runs. It doesn't crash, doesn't NaN, doesn't visibly change the animation, and compounds over
22,500 steps.

**`hmax` and `tArrive` accumulate in the per-substep path, never in the render-rate `diag` pass.**
Sampling peak depth at 60 Hz while the sim runs ~14 substeps/frame under-reports every peak between
frames *and* makes it frame-timing-dependent, which would silently break scenario determinism.

**Mass ledger** (always on, always visible): per-workgroup tree reduction → one `atomicAdd` per
workgroup in litres → i64 hi/lo accumulate → 3-deep async staging ring → fp64 CPU mirror. Separate
channels for rain in, infiltration, drainage, boundary out, clamp gain, clamp loss, immobile sub-δ
film. **Never renormalise total volume** — there is no code path for it. Renormalising hides the
actual bug and turns a diagnosable error into an undiagnosable one.

---

## 6. Milestones

Every exit gate is a command that prints PASS or FAIL. Ordered by *which unknown it retires*. Week
numbers assume roughly full-time; treat them as ordinals and add 30% if part-time.

### M0 — Verification harness + the existential unknowns · week 1 · **no pixels**
Retires: *can we verify anything without a browser? does fp32 local-inertial hold still water at São
Paulo elevations? how fast is this machine? is the kernel race-free?*

1. `just bench hello` — a trivial WGSL kernel under **both** Node/Dawn and Deno/wgpu, locally and on
   `ubuntu-latest`/lavapipe. CI green.
2. `just bench lake-at-rest` — 1024²/2048²/4096², 1% slope + bumps + bowl on an **800 m datum**, flat
   initial surface, 1000 steps. **PASS: `max|q| === 0.0` exactly and `Σh` bit-identical.**
3. **The same case with absolute `z` (no datum subtraction) must FAIL.** If it passes, the test isn't
   sensitive enough — fix the test, not the solver. *This proves the datum subtraction is load-bearing
   rather than cargo-culted, and it is the single best verification idea in the plan.*
4. **Positive control on every Tier-0 case** — `lake_over_dry_bump` must wet, with `max|q| > 0`.
   Without it, `max|q| === 0` is satisfied by a solver that never dispatches momentum.
5. `just bench determinism` — the identical case 3×, bit-compared, **at θ = 0.8**. PASS: 0 differing
   floats. *This is the gate that forces the ping-pong.*
6. **One SWASHES inclined-plane case** — the only cheap test that catches a momentum sign error, which
   lake-at-rest structurally cannot (S ≡ 0 there).
7. `just bench throughput` — 1024²/2048²/4096² × workgroup {8×8, 16×16, 32×2} via `timestamp-query`.
   **This measurement chooses the default resolution tier.**
8. `just bench closed-basin` — 100 mm/h for 1 h into a sealed basin. PASS: `|residual|/V_rain < 1e-6`.

**Fail mode:** if gate 2 fails, everything downstream is invalid — stop and pivot the state
formulation before writing anything else. A day here beats a catastrophe in month four.

**Also week 1, because latency not work is the longest pole:** email the EA for the SC120002 data
packages, and send the GeoSampa questions (§11).

### M1 — The thin visible slice · week 2
Retires: *does three.js accept our device at r185? does the bundle boundary survive contact? does the
GIS path work with no auth?*

**Elevation = ANADEM (bare-earth), Δx = 10 m, 1024².** Everything else stubbed against a named
deepening pass: flat 60 mm/h rain, no infiltration, no drainage, no buildings, uniform n = 0.03.

1. `csim prepare --bbox … --dx 10 --source anadem` → a bundle `csim validate` passes, **< 60 s, no key**.
2. **A three.js material samples a texture our compute pass wrote** — via `blit.wgsl` to a storage
   texture, *the path that ships*, not vertex-stage storage buffers (unsupported on ~45% of compat
   devices). Direct VTF stays as a fast path behind a capability check.
3. Press Play → water accumulates in the Aricanduva valley within 10 s of wall clock.
4. **`on-ground volume == i·A·t` to 1%** (no infiltration, no drainage, closed boundaries) — a number,
   not "the HUD shows < 1%".
5. `just check-device` — asserts `compatibilityMode === false`, MSAA not force-off, no pipeline
   declares > 8 storage buffers in any stage.
6. **`pnpm dev` works with the network disabled**, from the committed fixture bundle.
7. Throughput recorded on **one non-Apple GPU** (a cloud Windows GPU VM for an afternoon).

### M1b — Ten LiDAR tiles by hand · week 3 · 2 days
Retires the product's central question in week 3 rather than week 14. **GeoSampa's LAZ endpoint is
WAF-blocked**, so: hand-download ~10 tiles for one Aricanduva sub-area through a browser, grid to 2 m,
build one bundle, run one storm. No mirror, no fetcher, nothing committed. **If 2 m LiDAR doesn't look
categorically better than 30 m, the entire high-resolution tier needs rethinking — and you want to
know that now.**

### M2 — Analytic validation + the θ answer · weeks 4–5
SWASHES (Delestre et al. 2013 — use the **hal-02633461 erratum**), generated by Python, committed as
`.npy` so `bench/` has no Python dependency at test time.

1. **Rain on an inclined plane** — rain-on-grid with friction, exactly our regime. Exact
   `h(x) = (n·i·x/√S₀)^(3/5)`. PASS: relative L1 < 2%, L∞ < 5%, convergence order ≥ 0.8. *Also the
   named open-boundary validation.*
2. MacDonald subcritical — well-balancedness on a non-trivial bed with friction. PASS: L1 < 1%.
3. Thacker parabolic bowl — mass drift < 0.1%. Amplitude damping **pinned, not gated** (local inertial
   is diffusive and will damp; pinning means a *change* in the damping rate fails).
4. **Ritter dry-bed dam break — a PINNED KNOWN FAILURE.** The scheme is formally proven to develop a
   spurious shock at moving wetting fronts. A *green* Ritter test means the scheme changed.
5. `just bench theta-sweep` — θ ∈ {0.7…1.0} × n ∈ {0.016, 0.02, 0.03} at Δx = 2 m, scored on a
   chequerboard metric. **There is no published θ default for asphalt — this is the largest remaining
   numerical unknown.** Answer written to `solverHints.theta` and justified in an ADR.

### M3 — EA Test 2 · week 6 — *first external evidence this is a flood model*
**No external data needed** — the DEM is analytically specified (a product of sinusoids), so
`ea_test2_gen.py` generates it in-repo, MIT-clean. *This is why Test 2 comes before Test 8A.*
2000 × 2000 m, 4×4 matrix of ~0.5 m depressions, inflow hydrograph peaking at 20 m³/s on a 100 m line,
run to t = 48 h.

**Exit: final volume ∈ [97,150, 97,260] m³** — the published full-model band (LISFLOOD-FP 97,162;
TUFLOW/SOBEK 97,200; ANUGA 97,223; MIKE FLOOD 97,252). All 16 depression time series within the
inter-model spread. Ledger residual < 0.1% independently. **This is the first exercise of a Forcing on
a `region` — the interface's second real user, before any hazard exists to retrofit it to.**
*Measure its runtime on lavapipe first; ~62,000 steps × 6 dispatches is dispatch-latency-bound and may
belong on nightly rather than every push.*

### M4 — Freeze `csb/1` + the full Python CLI · weeks 7–9
1. `just check-spec` regenerates TS types and asserts Python round-trips the golden manifest
   byte-identically. Diff-clean in CI.
2. `csim prepare --dx 2` completes **< 180 s cold**, `csim validate` passing (schema + sha256 +
   physical invariants: finite z, sane `datumOffsetM`, no NaN, self-consistent flags).
3. `prepare` twice on the same bbox → **identical `bundleId`**.
4. CRS test green **including mainland Norway 32V and Svalbard 32X/34X/36X**, where
   `floor((lon+180)/6)+1` is wrong.
5. Categorical rasters resampled `-r near`, structurally (only `warp_continuous` / `warp_categorical`
   exist — there is no generic `warp`).
6. **Overture building footprints → `FLAG_BUILDING`** land here, so M6's side-by-side artefact is
   produced with buildings.
7. **Source-coverage contract:** `covers(bbox) -> full|partial|none`; refuse on `none`, fill-and-flag
   on `partial`, write `quality.coverageFraction`. Handles GLO-30's `−32767` NoData, ocean AOIs, tile
   edges, S3 5xx, rate limits.
8. A deliberately degraded bundle (no `hsg`, no `region`) loads with the corresponding controls
   **greyed out and annotated**; a bundle with unknown layers and unknown manifest keys loads clean.

### M5 — Forcings + the honesty layer · weeks 10–11
1. IDF → alternating-block hyetograph; **cross-language golden vectors identical Python↔TS to 1e-9**;
   asserted T=2 → 39.3 mm/h, T=10 → 60.0, T=25 → 70.5, T=100 ≈ 85 at D = 1 h; guarded at T ≥ 1.05.
2. SCS-CN with Ksat floor: **rain stops, ponded water keeps draining at the floor.**
3. `D = 1e6 mm/h` at Δt = 10 s produces h ≥ 0 and no NaN anywhere.
4. **Calibration sanity:** >60 mm/h for 30–60 min over Aricanduva produces widespread flooding;
   20 mm/h does not. *If it doesn't, the parameters are wrong, not the storm.*
5. Climate slider `i_future = i_present·(1+α)^ΔT`, α = 7%/°C (IPCC AR6 WG1 Ch.11), 4–8% range.
6. **Boundary-truncation instrumentation** — when `boundary_out / rain_in > 20%`, the UI says *"your
   domain is smaller than the contributing catchment"* and escalates the validity flag. Plus
   `--buffer` on `prepare`.
7. **Parameter panel, designed** (one day, before the code): **Story** (T, D, ΔT, drainage — four
   controls, the default view) / **Model** (building mode, infiltration, roughness multiplier) /
   **Numerics** (θ, α, δ, Froude — behind `?debug` and **excluded from the scenario encoding**, so a
   shared link can't reproduce a chequerboarding θ).
8. **Honesty audit** against a checklist: non-dismissable USGS-worded banner; `NOT-MODELLED.md`
   rendered in-app; **automatic escalation** — when >5% of wet cells are outside the validated
   envelope, the banner goes amber *and the depth legend degrades from metres to ankle/knee/waist*;
   ledger HUD; provenance stamp on every export; **no address search, no per-property output, no risk
   score, no confidence percentage** — enforced by a grep test.

### M6 — GeoSampa 2 m LiDAR tier · weeks 12–14 — the slog, deliberately late
1. Enumerate tiles **via WFS `quadricula_folha_mdt_mds_2020`** (5,401 features, verified working) —
   no articulação shapefile needed. **The LAZ fetch itself is WAF-blocked; budget for a
   browser-assisted or manual mirror step, and mirror once.** The prepare path never hits GeoSampa again.
2. LAZ → ground raster via `laspy` + `lazrs`, class-2 filter, `binned_statistic_2d` /
   `LinearNDInterpolator`; report `quality.groundReturnCoverage`.
3. Vertical datum recorded. **Note: for single-source pluvial routing the vertical datum is
   irrelevant** — only relative elevation within the tile matters. It gates multi-source mosaics and
   coastal only. Don't let M6 wait on an email.
4. A 2 m / 2048² Aricanduva bundle simulates at an interactive rate (number measured at M1, not
   asserted here).
5. **Side-by-side, same storm: 30 m ANADEM vs 2 m LiDAR, with buildings.** This artefact justifies the
   whole milestone.

### M7 — EA Test 8A · week 15 — *gated on data requested in week 1*
Cockenzie Street, Glasgow, 0.4 × 0.96 km, 2 m grid, rainfall peaking at **400 mm/h over 3 min (20 mm
total)** plus a **5 m³/s point source at t ≈ 37 min**, n = 0.02 roads / 0.05 elsewhere, run to 5 h.
The closest published analogue to this product.

Exit: Point 1 peak depth > 0.5 m and within ~5% of the SWE-model mean; Points 2, 4, 7 within 0.04 m;
Point 3 final level within 0.07 m. **Points 6, 8, 9 are NOT scored** — the EA report states
DEM-resampling differences there are "of the same magnitude or even larger than typical peak depths".
θ re-swept; if it disagrees with M2, M2's answer *changes and is documented as changed*.

**Hedge, starting week 1:** digitise the Test 2 depression curves and the Test 8A point hydrographs
from the public SC120002 PDF figures (both PDFs verified downloadable). Set a hard decision date at
end-of-week-6. **If the EA never sends data, M7 is marked NOT ACHIEVED, not quietly redefined.**

### M8 — Hydro-conditioning + buildings · weeks 16–17
Retires *the #1 way this project fails invisibly.*

1. Three switchable building modes end-to-end: **BLOCK** (no-flow, valid only at Δx ≤ 2 m), **STAMP**
   (`z = DTM + height`, rendering), **ROUGHNESS** (raise n, correct at Δx ≥ 5 m). **STAMP is always
   rendered regardless of routing mode.** A regression test proves buildings are never baked into the
   routing raster by default.
2. **Two surfaces:** void-filled-only is what water runs on; Priority-Flood + Lindsay selective breach
   derives the drainage skeleton *only*. **Never fill before simulating** — in a pluvial model the
   depressions *are* the product (underpasses, sag points, plazas, piscinões). `dep_delta` ships as a
   user-visible diagnostic overlay.
3. **The culvert problem.** A LiDAR DTM has the road embankment but not the culvert through it, so
   every unrepresented culvert becomes a permanent fake lake and every bridge deck becomes a dam —
   this can *invert* the map of where flooding appears, and the Marginais are full of them. Burn
   drainage lines (`geoportal:drenagem`, 28,117 verified features) with `quality.culvertsBurned`
   counted; label what remains.

### M9 — The render stack · weeks 18–21
1. CDLOD terrain, 200–500k triangles, **no LOD popping at a street-level camera**.
2. **60 fps at 2048²** measured with `timestamp-query`, never `performance.now()` (which reads 16.6 ms
   at 60 Hz whether the GPU spent 2 ms or 14 ms). `diag` and `blit` costs measured *separately* and
   included in the budget table.
3. `just check-no-readback` — zero `mapAsync` in the steady-state frame loop (the ~1 Hz ledger read
   explicitly exempted and named).
4. Water shading: Beer-Lambert absorption + screen-space refraction + flow-map-advected normals along
   `(qx,qy)` + foam at the wetting front. **Below h = 0.1 m: a separately authored shader** — zero
   refraction, darkened and smoothed ground albedo, sharp specular. At 0.05 m, Beer-Lambert
   transmittance is a <2% tint, i.e. literally invisible; thin film sells as *wetness*, not water.
5. `FieldRegistry` renders **three** fields (depth, `vmag`, `dep_delta`) through one path with no code
   change beyond a registry entry. *This is the proof that heat and any later overlay will be cheap.*
6. Storage-texture fallback **exercised by a test that forces it**.
7. Colourblind-safe depth ramp (viridis/cividis); **pt-BR strings** extracted from day one, default for
   `br-*` bundles; a 512²/1024² mobile tier (iOS 26 Safari has WebGPU).

### M10 — Scenario, share, compare, export · week 22
Scenario round-trips through `#s=base64url(deflateRaw(...))` (~250 bytes; a fragment, so it never hits
a server), **carrying `bundleId`** so a rebuilt bundle warns rather than silently changing the answer.
The same Scenario run twice produces **bit-identical `hmax`** — which works only because Δt is
GPU-resident and frame-independent. Compare mode: two `Solver`s, one `SolverStatics`, swipe + split +
difference overlay. **`shot.ts` extended to dump depth frames + a ~200-line scrubber** — this is
simultaneously the PNG/WebM export path *and* the no-WebGPU fallback for the ~16% of browsers without it.

### M11 — Validation against São Paulo · weeks 23–24
1. **`mancha_inundacao` comparison** (the find in §1): rasterize FCTH's `qt_profundidade_maxima` at
   TR = 5/25/100 onto our grid via WFS bbox queries, run our model at the matching return period, and
   report depth RMSE, extent CSI at h > 0.05/0.10/0.30 m, and a difference map. **Characterisation, not
   pass/fail** — two models agreeing proves nothing; disagreeing is informative. Caveat stated
   prominently: FCTH's manchas are *inundação* (channel overflow), ours is *alagamento* (pluvial), so
   agreement is expected only where the two mechanisms overlap.
2. `just bench null-models` — **beat the best of** lowest-k%-by-elevation, constrained bathtub, and
   HAND-below-threshold, **at matched flagged-area fraction** (otherwise a model that floods everything
   wins), with a 10,000-resample bootstrap 95% CI.
3. **Never compute CSI against flood *points*.** CGE data is collected by CET traffic agents on major
   thoroughfares — the observation set maps where agents patrol, not where water is, and it is biased
   toward exactly the wide low-lying arterials any topographic model already flags. Report **point hit
   rate only**, on the *alagamento* set.
4. Optional: SFINCS as a containerised subprocess (GPL at arm's length) for a second cross-check.

### M12 — Rivers + detention basins · weeks 25–26
`F_SOURCE` on inflow-region cells with a discharge hydrograph; `F_SINK_BUDGETED` for piscinões using
**`reservatorio_amortecimento`'s published `qt_volume_maximo_capacidade`** (72 features, verified).
High São Paulo relevance — this turns "rain on a neighbourhood" into "rain on a neighbourhood with the
Aricanduva rising", which is the actual failure mode.

**The solver work is one switch case; the real cost is data.** A DTM has no channel bathymetry, so the
channel is a flat-bottomed trench of unknown depth. **Default: mask permanent water bodies out of the
routing domain** (ship `PERM_WATER` as no-flow from week 1, not week 25 — otherwise a 5 m Tietê cell
runs above its own CFL limit every step and permanently pollutes the violation counter). Offer a
trapezoidal channel burned from OSM waterway width behind a "synthetic bathymetry" toggle that forces
the amber banner. Cross-check: Aricanduva piscinões ≈ 1.4 M m³; measured 10-yr peak flow went
165 → 24 m³/s with the reservoirs in place. **Refused: routing the upstream catchment** — that needs a
catchment model above the domain; use an externally supplied hydrograph.

### M13 — Coastal, heat, wind-driven rain · weeks 27–28
- **Coastal / sea level — ~4 days.** `F_STAGE_DIRICHLET` on a region of sea cells, constrained to
  hydraulically connected cells; series = tide + surge + SLR offset. Makes "any coastal region" real.
  **Zero São Paulo relevance** (inland plateau, ~730–800 m) and it is the most criticised method there
  is — bathtub over-predicts extent ~36% and depths up to 100%. Ship it labelled loudly as a static
  what-if, never as a simulation.
- **Heat — ~5 days, almost all Python, zero engine work.** An `lst` layer from Landsat 8/9 Collection 2
  `ST_B10` (30 m, free, STAC-discoverable) rendered through the existing Overlay path. Optionally LST
  regressed on GHSL impervious fraction and NDVI — defensible precisely because it is a fit to
  observations, not a physics claim. Labelled: *"observed land surface temperature, date X — not a
  simulation, not air temperature."* **A UHI surface-energy-balance simulation is refused** — it shares
  no equations, no state and no passes with water routing; it is a second project wearing this one's
  clothes for 6+ weeks and a worse result.
- **Wind — ~3 days, and it is not a wind simulation.** Build **wind-driven rain obliquity**: a wind
  vector tilts the rainfall vector so sloped and windward surfaces receive
  `i·(1 + (U/w_t)·tanθ)` and leeward areas less. Plugs into the rain Forcing as a per-cell multiplier,
  changes the answer in a defensible direction, and gives you a real wind slider. **The CFD refusal is
  documented in `docs/hazards/wind.md`, not silently omitted.**

### Not scheduled — refused, with the seam named
| Item | Cost | Why | The seam that exists |
|---|---|---|---|
| **Snow / snowmelt** | 4 days *(because the Forcing exists)* + a snowpack model | Zero São Paulo value | `F_SOURCE` + a per-cell SWE budget. Degree-day only, never energy balance |
| **1D–2D SWMM sewer coupling** | 6–10 weeks **plus data that does not exist** | `drenagem` carries no diameters or inverts (**verified**). Building it is fabricated precision — the worst failure mode this project has | The road sink already matches a coupled model's peak volume to ±0.7–6.9%. A real network arrives as a new Forcing mode writing the same sink buffer. **EA Test 8B is the ready-made validation case** |
| **Landslide susceptibility** | 4 days | Genuinely relevant to São Paulo's *encostas* and cheap — but the infinite-slope FoS needs soil thickness `z_s`, which is in **no dataset here**, so it collapses to a monotone function of slope + land cover. Same fabricated-precision failure. Ship only as an unnumbered qualitative "steep + wet" overlay, if at all | `dzx/dzy` + the wetting front already exist |
| **Subgrid / city scale** | months | Don't start before M11 | `subgrid.wgsl`'s three identities + `tiling` in the loader make it additive (Casulli 2009 / Volp 2013) |

---

## 7. Test strategy

| Tier | What | Runner | Gate |
|---|---|---|---|
| Unit (TS) | hyetograph closure, IDF, wire→GPU packing, scenario round-trip, dt policy, ledger carry | vitest | every push |
| Unit (Py) | CRS incl. Norway 32V/Svalbard, categorical warp, TR-55 CN, Priority-Flood vs a hand-built 5×5 | pytest | every push |
| Contract | schema ↔ generated TS ↔ pydantic; forward-compat with unknown keys/layers | `just check-spec` | every push |
| **Tier 0** — machine precision | lake at rest (**exact**), the absolute-z negative control, lake over a dry bump (+positive control), closed-basin mass, **determinism**, NaN hygiene | Dawn/lavapipe + Dawn/macOS | every push, <30 s |
| **Tier 1** — analytic | SWASHES rain-plane, MacDonald, Thacker | Dawn/lavapipe | every push |
| **Tier 3** — pinned failure | Ritter dry-bed dam break | Dawn | every push |
| **Differential** | identical WGSL under Dawn vs wgpu | both | nightly, L∞ ≤ 1e-4 m |
| **Tier 2** — EA Test 2, 8A | dev machine | committed results + **shader-hash staleness check** |
| **Tier 4** — mancha_inundacao, null models | dev machine | characterisation, regenerated |
| Perf | throughput regression | self-hosted + one non-Apple GPU | ≤15% vs trailing 7-day median |

**Two channels for goldens, not one.** Exact-hash equality is **informational** and prints a toolchain
diff first (Mesa point releases, Dawn bumps, workgroup-size changes and dispatch reordering are all
legitimate causes). The **failing** gate is L∞/L2 tolerance + ledger + physics invariants.
Hash-as-build-failure is reserved for the same-device determinism test, where a difference is
unambiguously a bug. Pin the CI container to an image digest and record Mesa/Dawn versions with every
golden.

**Structural invariants beat greps.** Instead of grepping shaders for absolute `z`, assert over the
hand-written `LAYOUTS` objects that the momentum/limiter/continuity bind groups do not contain the `z`
buffer. Exact, not textual, and free. Same instinct: `warp.py` exposes no generic `warp`;
`vertical_datum.py` raises on unknown datums.

---

## 8. Honesty posture (a feature, shipped from M1)

- Persistent, **non-dismissable** banner using USGS's exact wording: *"not for navigation, regulatory,
  permitting, or other legal purposes."*
- **No address search. No per-property output. No risk score. No confidence percentage.** Property-level
  output is where educational tools become de facto risk products; a confidence % implies quantified
  uncertainty you have not computed, which is worse than no number. Enforced by a test.
- Every render stamped with the full parameter set (T, D, CN, drainage, DEM source, resolution,
  `demType`, building mode) and the `bundleId`.
- A permanent, in-app **"What this does NOT model"** list: sewer hydraulics, culverts and underpasses,
  blocked-inlet dynamics, reservoir operation, sediment, groundwater, backwater from the Tietê.
- **Automatic escalation into honesty:** when >5% of wet cells fall outside the validated envelope, or
  the bundle is `bareEarth: false`, the banner goes amber *and the depth legend degrades from metres to
  ankle/knee/waist*. Degrading into honesty rather than into confident fiction is the best product idea
  in this plan — protect it.
- The generated benchmark page (`docs/validation/index.html`) is a build artefact from week one and is
  linked from the banner.

---

## 9. What actually ships

v1 is **N pre-baked São Paulo bundles** on Cloudflare R2 (no egress fee, S3-compatible) or GitHub
Releases, ~10.5 MB gzipped each, immutably cached and content-addressed. Arbitrary-bbox selection is
v2 and needs the FastAPI wrapper around `service.py` — the seam exists from M4 but isn't built.
**Deploy the seed bundles at M1** so the path is exercised from week 2 rather than discovered at month six.

---

## 10. Toolchain

**JS/TS:** node 26.5.0 · pnpm workspaces · typescript 7.0.2 · vite 8.1.5 · vitest · **three 0.185.1** ·
`@webgpu/types` 0.1.71 · zod · `wgpu-matrix` · `webgpu@0.4.0` (Dawn node bindings, dev-only) ·
deno 2.9.3 (built-in WebGPU — the second implementation) · `dependency-cruiser`.
⚠️ **`npm approve-scripts webgpu` is required** — npm 11 blocks postinstall by default and the Dawn
binary is placed by one.

**Python: pin 3.13 via `uv`** (already installed), with a `continue-on-error` 3.14 CI job. Not because
3.14 is broken — I verified rasterio 1.5.0 ships cp314 wheels — but because `numba` carries
`priority_flood.py` and there is **zero upside to 3.14 for this workload**. Flipping later is one line.

The real casualties are version-independent and are **designed out, not pinned around**:

| Package | Status | Resolution |
|---|---|---|
| `richdem` | newest wheels are **cp37**, dead | Write Priority-Flood ourselves (Barnes 2014, `@numba.njit`, ~80 lines) — we need the fill *delta*, not the filled surface |
| `pysheds` | **GPL-3.0** despite the vibe | Banned by the licence allow-list. Importing it obligates the whole project |
| `pdal` (python) | **no PyPI wheels at all** | Not used. `laspy` + `lazrs` + `binned_statistic_2d`. GeoSampa LAZ is already ground-classified |
| `fiona` | tops out at cp313 | Banned. Use `pyogrio` |
| `GDAL` bindings | no cp314, sdist only | Never installed separately — GDAL rides inside the rasterio wheel, PROJ inside pyproj |
| `whitebox-workflows` | freeware, not open source | Banned |

**This removes conda, pixi and Homebrew from the critical path entirely.** The whole toolchain is
`uv sync`.

**Licence hygiene is a CI gate, not an intention.** Project ships MIT; `pip-licenses` +
`license-checker` with an allow-list. GPL tools (SFINCS, LISFLOOD-FP, ANUGA) run as containerised
subprocesses — file in, file out, never linked. **FABDEM is refused** (CC BY-NC-SA: non-commercial
*and* share-alike, infects derivatives). **Mapbox Terrain-RGB is refused** — assume extracting
elevation for physics is not permitted until legal review. The Copernicus attribution string is
mandatory and emitted verbatim.

---

## 11. Week 1, task by task

**Day 1 — start the long-latency clocks first, then scaffold.**
1. **Email `fcerm.evidence@environment-agency.gov.uk`** for the SC120002 data packages (Tests 2, 8A,
   8B). State non-commercial research use; **ask explicitly whether the inputs may be redistributed.**
2. **Send the GeoSampa questions** (see §12) — the reuse licence one blocks redistributing derived tiles.
3. `git init`; MIT LICENSE; README with scope and honesty posture on the first screen; pnpm workspaces;
   `justfile`; `uv python pin 3.13 && uv sync`; assert `import rasterio, pyproj, numba` is clean.
4. `pnpm add -D webgpu@0.4.0 @webgpu/types vitest typescript` **and `npm approve-scripts webgpu`.**
5. `bench/{deno.json,run.ts,node.ts}` + `harness/device.ts` — `just bench hello` under both runtimes.
6. `.github/workflows/ci.yml` on `ubuntu-latest`+lavapipe and `macos-14`. **Get CI green today.**
7. Commit `docs/adr/0003-h-and-face-delta-never-absolute-z.md` and `0007-ping-pong-q-not-in-place.md`
   **now**, with the evidence, while the reasoning is fresh. These two are load-bearing.
8. **Spike: is GEDTM30 reachable?** `s3.opengeohub.org` 500'd three times during planning. If it comes
   back, it is the global bare-earth answer (CC-BY-4.0, COG, with a per-pixel uncertainty band). If not,
   the global path is GLO-30 labelled `demType: "dsm"`.

**Day 2 — lake at rest. The single most important day in the project.**
9. `common.wgsl` (SimParams, Grid, `idx()`, `WET_DRY = 2e-4`); `init_faces.wgsl` computing `dzx`,`dzy`
   — **unit-test that it is exact against an fp64 CPU reference.**
10. `momentum_x/_y.wgsl` (θ=1 first, Bates only) + `limiter.wgsl` + `continuity.wgsl` operating on
    **volume** via `subgrid.wgsl`'s identities. ~250 lines. **`q` ping-ponged from the first commit.**
11. `gpu/buffers.ts` with the arithmetic proving 4096² fits in 64 MiB/field; `gpu/layouts.ts` with
    hand-written bind groups (**never `auto`**).
12. `tier0/lake_at_rest.ts` at 1024²/2048²/4096² — **assert `max|q| === 0.0` exactly.**
13. `tier0/lake_over_dry_bump.ts` (the case that kills a wrong `ĥ` formula) with **both** a null and a
    positive control.
14. **The absolute-`z` variant that must FAIL.** *If gate 12 fails: stop everything and escalate to a
    two-float split of the η reconstruction before writing anything else.*

**Day 3 — throughput, determinism, and the sign check.**
15. `perf/throughput.ts` + `workgroup_sweep.ts` via `timestamp-query`. **Pick the default resolution
    tier from the measurement.**
16. `tier0/determinism.ts` — 3 repeats, bit-compared, **at θ = 0.8**.
17. **`tier1/swashes_rain_plane.ts`** — the momentum sign check that lake-at-rest structurally cannot do.
18. `harness/differential.ts` — the same case under Deno/wgpu, L∞ ≤ 1e-4 m.
19. Wire all of Tier 0 into CI. **Exit criterion for the day: CI is red if the physics is wrong.**

**Day 4 — the ledger, and the Forcing interface before there are hazards to retrofit it to.**
20. `Ledger.ts` — workgroup tree reduction → one `atomicAdd`/workgroup in litres → i64 hi/lo → async
    staging ring → fp64 CPU mirror. Separate clamp-gain / clamp-loss / immobile-film channels from the start.
21. `tier0/closed_basin.ts` — `|residual|/V_rain < 1e-6`.
22. `forcing/Forcing.ts` + `sources.wgsl` — **all six mode constants declared, two implemented.**
    Declaring all six costs an hour and stops the interface being shaped around rain alone.
23. `reduce_hmax.wgsl` → GPU-resident `clock.dt`, no readback; `hmax`/`tArrive` accumulated **per
    substep**; CFL-violation atomic.
24. `Flags.ts` with bits 0–5, `PERM_WATER` no-flow from day one.

**Day 5 — the interface, written down; the report, generated.**
25. Draft `spec/csb-1.schema.json` with **only what M1 needs** — plus `quality.demType`,
    `capabilities.bareEarth`, `region`, `regions[]` and `boundary`, so M3 (week 6) doesn't consume a
    format M4 then freezes differently.
26. Hand-build and **commit** `spec/fixtures/minimal.csb` (64×64, ~40 KB).
27. `packages/bundle/src/{types,load,pack}.ts` against the fixture; `just bench load-fixture` runs 100
    steps on it under Deno. **The bundle boundary is proven end-to-end in week 1, before any real
    geospatial code exists.**
28. `harness/report.ts` → `docs/validation/{results/*.json,index.html}`, **committed**. The validation
    page is a build artefact from week one, not something written at the end.
29. Start `docs/NOT-MODELLED.md` now, while the list is freshest. It grows weekly and it ships in the UI.

**End-of-week state:** no pixel rendered. A solver whose still water is provably motionless to the last
bit, whose mass balances to a part in 10⁶, proven race-free, running identically under two independent
WGSL implementations, with a GPU-resident frame-independent clock and a declared hazard interface, that
regenerates its own validation page. Two external clocks ticking. **Week two is when it gets a face.**

---

## 12. Open questions

**Decisions only you can make**
1. **Does wind need to appear as wind?** My recommendation is the obliquity model (§ M13) with the CFD
   refusal documented. If it must look like wind, the honest cost is 3–6 months and a second physics
   codebase. **The biggest scope decision in the plan.**
2. **Will this ever be commercial?** Decides whether FABDEM is even a fallback (currently designed out)
   and whether derived São Paulo tiles can be published at all.
3. **Which São Paulo IDF standard** — DAEE/CTH (Martinez & Magni 1999) or the municipal "Precipitação
   de Projeto" (Carvalho et al. 1999)? They give different numbers. My pick is Martinez & Magni, cited
   in the manifest, alternative documented. **Never average them.**
4. **Target device floor.** Everything is budgeted against WebGPU spec defaults (8 storage buffers,
   128 MiB binding). Confirm mid-range Windows/Android matters, or several passes simplify.

**Blocked on an external answer (asked Day 1)**
5. Will the EA send the SC120002 data packages, and may they be redistributed? *Gates M7; the PDF-figure
   digitisation is the hedge.*
6. **GeoSampa reuse licence** — metadata says access is `semRestricoes` but use is "governed by formal
   licensing terms" without naming them. Blocks redistributing derived tiles, not local use.
7. GeoSampa MDT vertical datum — orthometric or SIRGAS 2000 ellipsoidal? *Note this is **not** a
   blocker for pluvial routing (§ M6.3); it gates multi-source mosaics and coastal only.*
8. Is there a way around the WAF on `downloadArquivo.aspx`, or is browser-assisted download the answer?

**Resolved by a named spike**
9. **The θ default for n ≈ 0.016–0.02 at Δx = 2 m** — no published value. M2 sweeps it, M7 re-sweeps.
   The largest remaining numerical unknown.
10. **GEDTM30 availability** (Day 1) — decides whether the global path is bare-earth or a labelled DSM.
11. **Browser vs native throughput.** Every performance number in this plan is Dawn-native on Metal with
    no reduction, no readback and no render. **Do not quote a "seconds per storm" figure until a browser
    measures it.** M1 measures; `perf.yml` tracks it continuously.
12. Are CGE and GeoSampa flood points independent, or the same municipal records re-published? If the
    latter, treating them as two sources double-counts the same patrol bias.

---

## Appendix — deeper material on disk

A 1,673-line version of this plan with full WGSL pass listings, complete bind-group budgets, the Python
module-by-module breakdown, and the parameter tables (TR-55 CN by soil group, Rawls ψ/Ks/porosity,
WorldCover→Manning's n) is at
`~/.claude/plans/i-want-to-create-enchanted-widget-agent-aa064c0e9a4e352d3.md`, alongside three
independent design variants and a red-team critique. **Day 1 task: copy the merged one into
`docs/design/` in the repo and delete the rest.**
