# Flood Simulator — Consolidated Technical Digest
**Scope:** interactive 3D urban extreme-rainfall (pluvial) flood simulator. First city: São Paulo. Stretch goal: any region worldwide.
**Source:** six independent research reports (elevation data, flood physics, rainfall/infiltration, GPU/render stack, geospatial pipeline, prior art/validation). Where they disagree, the disagreement is resolved below rather than averaged.

---

## 0. Executive verdict

Build **one** thing: a WebGPU, GPU-resident, **local-inertial (Bates 2010)** shallow-water solver on a **2 m metric grid** over a **bare-earth DTM**, at **neighbourhood scale (2048² cells ≈ 4×4 km)**, with buildings as a separate obstacle layer, **SCS-CN + Ksat-floor** infiltration, and a **road-restricted drainage sink**. Everything geospatial happens server-side in containerised Python/GDAL. Validation is against **UK EA 2D benchmark Test 2 + Test 8A** and an offline **SFINCS** run — never against São Paulo flood *points*, which are monitoring-biased.

The single highest-leverage insight in the whole corpus: **the games-industry "virtual pipes" GPU architecture and the peer-reviewed Bates local-inertial scheme are algebraically the same scheme.** Take the shader architecture from graphics, the momentum equation from hydraulics, and you get both defensibility and interactive speed with no compromise.

---

## 1. Contradictions between reports — resolved

| # | Conflict | Resolution | Why |
|---|---|---|---|
| 1 | **Virtual pipes: ship it (Report 4) vs never ship it (Report 6) vs fix it (Report 2)** | **Report 2 is right and dissolves the conflict.** Ship the virtual-pipes *architecture* (4 directional face fluxes, ping-pong buffers, per-cell K outflow limiter) with the *Bates momentum update* substituted in. | Mei's `f^{t+Δt} = f^t + Δt·A·g·Δh/l` with `A = ĥ·Δy`, `l = Δx`, divided by `Δy`, reduces exactly to the Bates numerator `q^{n+1} = q^n − Δt·g·ĥ·∂(h+z)/∂x`. The only differences are (a) no friction, (b) constant `A`, (c) unsigned one-way fluxes. Fixing those is ~2 lines. Report 4's "ship Mei as-is" is wrong (no friction ⇒ wrong wave celerity, non-convergent); Report 6's "graphics schemes have no standing" is wrong once the substitution is made. |
| 2 | **Local inertial is documented valid only for n ≥ 0.03 (Report 6), but urban asphalt is n ≈ 0.016–0.02 (Reports 2, 3)** | Both true. **The default target sits outside the documented envelope.** Mitigation is mandatory, not optional: de Almeida (2012) θ-weighted flux stencil (θ ≈ 0.7–0.9, θ=1 recovers Bates), plus depth-varying Manning (n=0.10 below 0.03 m). Detect and flag cells with Fr > 1 rather than silently reporting their depths. | de Almeida et al. 2012 (WRR 48, doi:10.1029/2011WR011570) exists specifically because Bates 2010 chequerboards on smooth low-friction surfaces. Budget for it day one. |
| 3 | **Infiltration: CN (Report 3) vs Green-Ampt (Report 2) vs both (Report 6)** | **CN wins on data availability, not on physics.** Incremental SCS-CN with a hydrologic-soil-group Ksat floor as default; Green-Ampt behind a toggle. | GCN250 (Jaafar et al. 2019, Sci. Data, DOI 10.6084/m9.figshare.7756202, CC-BY) is a ready-made global 250 m Curve Number raster shipped in three antecedent-wetness variants. Green-Ampt needs Ks/ψ/Δθ per cell via pedotransfer from SoilGrids, plus an implicit solve at ponding, and has no global parameter raster. One COG read vs a pipeline. |
| 4 | **GPU state layout: packed RG32F/vec4 textures (Report 2) vs separate r32float storage buffers (Report 4)** | **Report 4 wins on verified arithmetic.** Separate `r32float` storage *buffers*, ping-ponged. | 4096² × 16 B (vec4<f32>) = **exactly 268,435,456 B = 256 MiB** — simultaneously the WebGPU default `maxBufferSize` and 2× the default `maxStorageBufferBindingSize` (128 MiB). The packed layout dies at precisely the target grid size. Split buffers are 64 MiB each. Buffers also dodge the read-write-storage-texture restriction (only r32uint/r32sint/r32float are ever `read_write`) and the `float32-filterable` sampling restriction. |
| 5 | **GeoSampa LiDAR: 8 pts/m² 2017 (Report 1) vs 10 pts/m² 2020 (Report 5) vs 10 pts/m² 2017 (Report 6)** | **Report 1 is authoritative.** Official metadata: 2017 campaign, Optech Gemini helicopter, Feb–Jun 2017, nominal **8 pts/m²** (5–30 post-classification), ~1,544 km². The "10 pts/m²" figure is third-party and attaching it to the 2020 campaign (Report 5) is a conflation — **2020 density is not published**. | Reports 5 and 6 both trace to the same secondary write-ups (spamlab.github.io). Metadata record 03944df3-cd3c-4ea1-bbe8-44732d6f8be4 is primary. |
| 6 | **Does GeoSampa ship a 0.5 m *raster*, or only LAZ point clouds?** (Report 5/6 say raster; Report 1 says every download path returns LAZ) | **Assume LAZ. Plan to grid it yourself with PDAL `writers.gdal`.** UNVERIFIED. | The existence of two community repos whose entire purpose is gridding (`geoinfo-smdu/usando-MDT`, `cem-usp/mdt-sampa` — "0.5 m mean-elevation raster from triangulated ground points, 317 quadrants") is strong evidence the raster is not the deliverable. The metadata's "resolução espacial 0,50 m" describes the intended product spec, not the download. |
| 7 | **Global bare-earth DEM: FABDEM (Report 1) vs ANADEM (Report 5)** | **For South America, ANADEM.** For the rest of the world, GLO-30 + your own building/canopy removal. FABDEM only if the project stays permanently non-commercial. | ANADEM (Remote Sensing 2024, 16, 2321) cuts mean bias **9.6 m → 1.5 m** vs FABDEM's 2.16 m *in the same comparison*, covers all of South America, and is served by OpenTopography as `OTSDEM.082025.4674.1`. Report 1 simply didn't find it. Caveat: ANADEM is **EPSG:4674 (SIRGAS 2000)**, not WGS84. FABDEM is CC BY-NC-SA 4.0 — non-commercial **and** share-alike, which infects derivatives. |
| 8 | **Depression filling: precompute Priority-Flood fills (Report 2) vs filling deletes the answer (Report 5)** | **Report 5's framing is correct and supersedes.** Keep **two** surfaces: the void-filled-only DEM is what water runs on; a Priority-Flood + selective-breach conditioned DEM is used **only** to derive the drainage skeleton. Ship the delta raster as a diagnostic. | In a pluvial simulator the depressions *are* the product — underpasses, sag points, plazas, piscinões. Filling them deletes every location the user came to find. Report 2's use of Priority-Flood to *identify* depressions and spill elevations is still valid as an overlay. |
| 9 | **WebGL2 fallback solver: needed?** (Report 6 flags Safari as unverified; Report 4 verified it) | **No fallback solver.** Report 4's data is current: Safari/WebKit ships WebGPU **enabled by default** in macOS Tahoe 26 / iOS 26 / iPadOS 26; Firefox 141+ on Windows, 145+ on Apple Silicon; caniuse 83.63% global. | Dual-implementing the solver in GLSL fragment ping-pong is a second physics codebase with its own drift bugs. Ship a WebGL2 **replay/viewer** mode (precomputed depth-field texture array + scrubbing) for the remaining ~16%. |
| 10 | **Grid budget: 1024²/2048² @ 2 m (Report 2) vs up to 4096² (Report 4) vs 2048² is the honest ceiling (Report 6)** | **Default 2048² @ 2 m (4.1 × 4.1 km). Hard cap 4096², only with explicitly-raised `requiredLimits`.** | All three converge once Report 4's limits arithmetic is applied. 2048² = 4.2M cells ≈ 100 MB of state across 6 fields; 4096² = 16.8M ≈ 400 MB and needs the default limits overridden. Cross-check: TUFLOW's desktop-GPU benchmark suite tops out at 12.5M 2D cells. |
| 11 | **fp32 ULP: 1.2e-4 m at "São Paulo elevation ~1024 m" (Report 2) vs 9.5e-5 m at 800 m (Report 5)** | Both arithmetic is right; **Report 2's 1024 m is a convenient power of two, not São Paulo's elevation** (~730–800 m per Report 6). Use 800 m: ULP ≈ 9.5e-5 m. Conclusion is unchanged — the fix (store `h`, precompute face `Δz`, subtract a per-tile datum) is mandatory either way. | Sterbenz's lemma makes the adjacent-cell `Δz` difference exact in fp32, so precomputing it costs nothing and removes the cancellation structurally. |
| 12 | **EA benchmark: is Test 8A the urban rain-on-grid case?** (Report 6 says unconfirmed) | **Yes — Report 2 confirmed it with full spec**, cross-checked against the LISFLOOD-FP GMD 16, 2391 paper. Test 8A: ~1.0 × 0.4 km Glasgow urban catchment, 2 m DEM, spatially uniform **400 mm/h from t=1 min to t=4 min (20 mm total)**, plus a point-source surcharging sewer peaking at **5 m³/s at t=37 min** over a 400 × 960 m low-lying area. Test 8B = same surface, sewer only, no rainfall. | Report 6 was working from the report index; Report 2 got the numbers from two independent sources. |
| 13 | **CRS: hardcode EPSG:31983 (Report 1) vs auto-select UTM via pyproj (Report 5)** | **Report 5.** `pyproj.database.query_utm_crs_info(datum_name="WGS 84", area_of_interest=AreaOfInterest(...))`, `contains=False`; fall back to bbox-centred LAEA (`+proj=laea +lat_0=<c> +lon_0=<c> +datum=WGS84 +units=m`) when the bbox spans >1.5 zones or |lat| > 80°. | Naive `floor((lon+180)/6)+1` is **wrong** for mainland Norway (zone 32V widened 3°–12°E) and Svalbard (32X/34X/36X deleted). SIRGAS 2000 ≈ WGS84 to well under a metre, so EPSG:31983 vs 32723 is a non-issue for São Paulo. |

---

## 2. Decisions

| Decision | Recommendation | Conf. | Why |
|---|---|---|---|
| **DEM source strategy** | Source-priority resolver: local LiDAR (GeoSampa MDT 0.5 m) → national/regional DTM → **ANADEM** (South America, 30 m bare-earth) → **Copernicus GLO-30**, read anonymously from `s3://copernicus-dem-30m` via GDAL `/vsis3/` + `AWS_NO_SIGN_REQUEST=YES`. OpenTopography `/API/globaldem` only as a dev-path feature flag. | **High** | Direct S3 = no key, no quota, no cost, and GLO-30's COG layout (3600×3600 px, 1024×1024 internal tiles, DEFLATE + overviews) is built for windowed reads. OpenTopography's free tier is **50 calls/24 h non-academic** — dead by lunchtime with 10 users. |
| **DTM vs DSM** | **Always route over bare-earth DTM.** Buildings are a *separate* layer the solver consumes, never baked into the routing raster by default. Three switchable modes: BLOCK (no-flow cells, valid only at Δx ≤ 2 m), STAMP (z = DTM + height, for rendering), ROUGHNESS (raise n, correct at Δx ≥ 5 m). Always render STAMP visually. | **High** | This is the #1 way the project fails invisibly. DSM failure modes: roofs become closed depressions where water ponds forever; tree canopy over a road becomes a linear dam; D8 accumulation fragments into thousands of spurious sinks. Iliadis et al. 2024 (J. Flood Risk Mgmt, doi:10.1111/jfr3.12950). Published effect size of building treatment: **33% → 85% accuracy** (Schubert & Sanders, Adv. Water Resour. 41, 49–64, 2012). |
| **Hydraulic solver** | **Bates/Horritt/Fewtrell 2010 local inertial**, staggered (Arakawa C) grid, semi-implicit Manning friction, de Almeida (2012) θ-weighted stencil (default θ ≈ 0.8) as a stability knob, Froude clamp, Mei K positivity limiter — implemented inside a virtual-pipes GPU pass structure. | **High** | Same governing equations as LISFLOOD-FP ACC, SFINCS, Wflow.jl, HydroPol2D, Inunda. CFL is **linear in Δx** (halving Δx costs 8×) vs diffusive wave's Δx² (16×). 2-cell stencil, x/y decoupled, no Riemann solver, no reconstruction → maps to a compute shader with zero friction. Velocity field falls out free for the flow-map render. |
| **Infiltration model** | Incremental **SCS-CN** with Ksat floor. State: `P_cum` per cell. `S = 25400/CN − 254` (mm); `Ia = 0.2S`; `F(t) = S(P−Ia)/(P−Ia+S)`; rate `f(t) = [S/(P−Ia+S)]²·i(t)`, clamped to `≥ min(Ksat_HSG, h/Δt)`. Green-Ampt `f = Ks(1 + ψΔθ/F)` behind a toggle. | **High** | GCN250 gives per-cell CN globally in one COG read; nothing else does. The Ksat floor patches CN's fatal flaw for a *ponding* simulator (f ∝ i(t), so puddles never drain once rain stops). Use Rawls' **half the measured Ks** rule if you do implement Green-Ampt. |
| **Land cover source** | **ESA WorldCover v200 (2021)** 10 m, 11 classes, CC-BY 4.0, `s3://esa-worldcover` (eu-central-1, no auth) for classes; **GHSL GHS-BUILT-S R2023A** 10 m for *continuous* impervious fraction (m² per 100 m² cell ÷ 100); **GCN250** for baseline CN. Brazil bonus: MapBiomas Collection 10 (30 m, annual, includes impervious binary). | **High** | Only combination with zero auth on the critical path. Dynamic World and ESRI 10 m both require Earth Engine/GCP auth. A single "Built-up" class cannot distinguish a leafy neighbourhood from Sé — GHSL's continuous fraction can, and feeds both the TR-55 composite CN (`CN = CN_perv + f_imp·(98 − CN_perv)`) and Manning blending. |
| **CRS / projection** | Auto-select **WGS 84 / UTM** via `pyproj.database.query_utm_crs_info`; bbox-centred **LAEA** for zone-straddling/polar. Never mosaic two UTM zones — reproject the whole domain into the centroid's zone. Reserve EPSG:3857 for tile delivery only. Stamp CRS (WKT2 + EPSG if any) into the package manifest; client never re-derives. | **High** | UTM worst-case scale error ~1000 ppm at zone edge vs Web Mercator's `k = 1/cos φ` = **+9.1% linear / +19% areal at São Paulo, +100%/+300% at 60°**. Rainfall volume `V = i·A·dt` is wrong by the square of that factor. EPSG:4326 gives dx ≠ dy by 8.3% at São Paulo and dx varies by row. |
| **Compute platform** | **WebGPU compute** (three.js r185+ `WebGPURenderer`, TSL compute nodes over storage buffers, zero readback). Hard-require `navigator.gpu` for live simulation. WebGL2 gets a **replay/scrub viewer**, not a solver. | **High** | three.js's automatic WebGL2 fallback covers *rendering only* — TSL compute (`Fn(...)().compute(n)`, `renderer.compute()`, `storage()`, atomics, barriers) is WebGPU-backend-only. "Graceful fallback" would fall back to a renderer with no physics. WGSL also ports 1:1 to native `wgpu` (Bevy 0.18 / Tauri 2) with no shader rewrite. |
| **Render framework** | Raw **three.js** for the 3D scene + **CDLOD** terrain (Strugar 2009, quadtree + vertex-shader LOD morph, vertex-texture-fetch displacement, ~200–500k tris on screen). **MapLibre GL JS v6 side-by-side as a 2D companion map only — never interleaved.** Water: fork `three/addons/objects/Water2Mesh.js`. | **High** | MapLibre `CustomLayerInterface.render` hands you a `WebGL2RenderingContext` — building on it permanently forecloses WebGPU. deck.gl WebGPU: own docs say "not production ready", extensions and picking broken, WGSL shader hook list empty. CesiumJS: WebGL only, WebGPU "longer term". CDLOD morphs instead of using skirts, so no skirt shimmer at the street-level camera. |
| **Preprocessing language / deployment** | Containerised **Python: FastAPI + rasterio 1.5 / GDAL 3.12 + pyproj + RichDEM**, same code exposed as a CLI (`climate-sim prepare --bbox ... --dx 5`). Deploy on **Cloud Run / ECS Fargate** (2–4 GB RAM), **not** plain Lambda. Nothing geospatial in the browser. | **High** | The reprojection step is where 30 years of PROJ datum/grid-shift correctness lives. proj4js carries no transformation-grid database (silently wrong for SIRGAS 2000 legacy chains / SAD69 — exactly Brazilian municipal data). gdal3.js is async-only, CLI-apps-only, and "runs slower than native". Lambda fights you on the 250 MB unzipped layer limit and cold starts with GDAL+PROJ. |
| **Grid resolution + extent budget** | **Δx = 2 m default** (matches EA Test 8A, coarsest that resolves a street canyon). Tiers: 5 m and 10 m preview, 30 m regional/screening-only (labelled as such). Domain **2048² = 4.1 × 4.1 km** default; hard cap 4096² with explicitly-raised limits. Cap the *request* at 4096² cells and reject/downsample beyond. | **High** | Cost scales as Δx⁻³. 1 m is 8× the cost of 2 m for marginal gain when the DEM's own vertical accuracy is the limiting factor, and at 1 m the blocked-building assumption creates single-cell channels that dominate the CFL. São Paulo municipality at 0.5 m native = **6.2 billion cells** — three orders of magnitude off browser feasibility. |
| **State layout** | 4–6 separate `r32float` storage buffers (h, qx, qy, z, F_cum, + rgba8 land-cover/params texture), ping-ponged. Pass `requiredLimits` derived from `adapter.limits`; request `core-features-and-limits`. | **High** | See contradiction #4. Also: three.js requests `featureLevel: 'compatibility'` and `requiredLimits: {}` (WebGPUBackend.js:93) and force-disables MSAA (`renderer._samples = 0`) in compat mode. Issue #29865 closed as not-planned — you must intervene. |
| **Precision** | fp32 throughout. Store **depth h**, never water-surface elevation. Precompute per-face `Δz = z_i − z_{i+1}` into a static texture; slope `S = [(h_i − h_{i+1}) + Δz]/Δx`. Subtract per-tile datum so z is O(100 m). Accumulate the volume budget in fp64 on CPU from periodic readbacks; **display mass error in the UI**. | **High** | fp64 is 2–32× slower on consumer GPUs and outside WebGPU's core feature set. fp16 is unusable (ULP at 1000 m ≈ 0.98 m, max 65504) — visualisation pass only. |
| **Drainage / sewer** | Per-cell capacity-limited sink `s = −min(D_cell, h/Δt)`, with `D_road ≈ 150 mm/h` on road/impervious cells (or cells within a configurable distance of GeoSampa "Rede de Drenagem" lines) and 0 elsewhere. **One** UI slider in catchment-average mm/h (default 10–30), labelled by design return period (T = 2/5/10 yr microdrenagem). Optional "blocked drains %" slider. | **Med-High** | Road-restricted sink reproduces a full 1D-2D coupled model's peak inundation volume to ±0.7–2.6% (idealised) / ±2.0–6.9% (real), improving on uniform subtraction by 2.6–58.8% (Zhang et al., Front. Env. Sci. 2023). Uniform subtraction drains rooftops and parkland at gully rates. Real SWMM coupling needs pipe diameters and inverts that GeoSampa does not publish. |
| **Rainfall input** | Expose **return period T + duration D + peak position r** (default 0.375, Chicago), not raw mm/h. Alternating-block hyetograph at Δt = 5 min from an IDF curve. Tier: São Paulo → Martinez & Magni IAG-USP equation hardcoded; national IDF where available; global fallback → **PXR-4** closed-form (`μ_d = a·d^α`, `σ_d = b·d^β`) or GPEX 0.1°. | **High** | "150 mm/h" is meaningless to users and to hydrologists. Alternating block is source-agnostic (same 20 lines for São Paulo and Ulaanbaatar), is standard Brazilian practice (*blocos alternados*), and is inherently nested. A flat-block storm systematically under-predicts peak depth. |
| **Climate knob** | One slider: **global mean warming ΔT in °C**, applied as `i_future = i_present × (1 + α)^ΔT` with α = 7 %/°C (Clausius-Clapeyron), user-visible range 4–8 %/°C, optional "super-CC" 14 %/°C toggle for sub-hourly. | **High** | Traceable to IPCC AR6 WG1 Ch.11 ("4–8% per °C"; >90% of CMIP6 models show Rx1day increase consistent with ~7%/K over ~83% of global land). Zero climate model data to download. CMIP5+CMIP6 agree SE Brazil gets **wetter** (>75% model agreement), so positive scaling for São Paulo is defensible rather than arbitrary. |
| **Validation** | Tier 0 (machine precision): lake-at-rest / C-property + closed-basin mass conservation. Tier 1 (analytic, SWASHES): inclined-plane rainfall equilibrium `h(x) = (n·i·x/√S₀)^(3/5)`, MacDonald subcritical, Thacker parabolic bowl. Tier 2: **EA Test 2** then **EA Test 8A**. Tier 3: Ritter dry-bed dam-break as a **pinned known-failure**. Tier 4: model-to-model vs offline **SFINCS**. | **High** | Two codes agreeing proves nothing; SWASHES (Delestre et al. 2013, IJNMF 72(3):269-300, use the hal-02633461 erratum) ships exact solutions *with rain and friction*. Local inertial is formally proven to develop a spurious shock at moving wetting/drying fronts and to **forbid drying of a wet bed** (arXiv:1904.12564) — a failing Ritter test is expected physics, not a defect. |
| **Honesty posture** | Persistent non-dismissable banner using USGS wording: *"not for navigation, regulatory, permitting, or other legal purposes."* **No address search. No per-property output. No single risk score.** Every render stamped with the full parameter set. Permanent "What this does NOT model" list. Link the benchmark results page from the banner. | **High** | The failure mode is reputational, not technical: a photoreal 3D render implies precision the physics does not have, and it *will* be screenshotted into a property dispute. WRI Aqueduct — far better resourced — states it "has limited applicability at the local level". USGS ships a dedicated uncertainty map sheet with every product. |

---

## 3. The solver, concretely

**Momentum (face i+1/2, x and y fully decoupled):**
```
q^(n+1) = [ q^n − g·ĥ·Δt·S^n ] / [ 1 + g·Δt·n²·|q^n| / ĥ^(7/3) ]
ĥ_{i+1/2} = max(h_i+z_i, h_{i+1}+z_{i+1}) − max(z_i, z_{i+1})     ← NOT the average, NOT max(h_i,h_{i+1})
S^n       = [ (h_i − h_{i+1}) + Δz_face ] / Δx                     ← Δz precomputed, exact by Sterbenz
```
**de Almeida θ-weighting** (replace `q^n` in the numerator; θ=1 recovers Bates):
```
q^(n+1)_{i−1/2} = { θ·q^n_{i−1/2} + ((1−θ)/2)·(q^n_{i−3/2} + q^n_{i+1/2}) − g·h_f·(Δt/Δx)·(η_i − η_{i−1})·Δy }
                  / { 1 + g·Δt·n²·|q^n_{i−1/2}| / (h_f^(7/3)·Δy) }
```
**Continuity:**
```
h_i^(n+1) = h_i^n + (Δt/Δx)·(q_{i−1/2} − q_{i+1/2} + q_{j−1/2} − q_{j+1/2}) + Δt·(r − f + s)
```
**Mei K positivity limiter** (per cell, applied to all four outflows):
```
K = min(1, d·l_X·l_Y / ((f^L + f^R + f^T + f^B)·Δt))
```
**Froude clamp:** `|q| ≤ h^(3/2)·√g`
**Drainage sink:** `s = −min(D_cell, h/Δt)`
**Timestep:** `Δt = α·Δx/√(g·h_max)`, α = 0.5 default (expose 0.2–0.7), h_max via GPU reduction **every 16–32 steps**, not every step.

**WebGPU pass order per substep:** (1) boundary flux init → (2) Bates momentum on faces → (3) K outflow scaling → (4) continuity + rain/infiltration/drainage sources → (5) cell-centre velocity for the flow-map render. Reference architecture: `lisyarus/webgpu-shallow-water` (MIT), `bshishov/UnityTerrainErosionGPU`, `GPU-Gang/WebGPU-Erosion-Simulation`.

**Water shading stack:** Beer-Lambert `T(λ) = exp(−σ(λ)·d)` for deep + screen-space refraction scaled by depth + two phase-offset normal maps advected along the (qx,qy) flow map with cross-fade (Vlachos, "Water Flow in Portal 2", SIGGRAPH 2010) + foam from `|∇h|` and `∂h/∂t` at the wetting front + depth-buffer-delta shoreline softening. **Below h = 0.1 m: suppress refraction entirely, darken + smooth the ground albedo (wetness) and boost specular.**

---

## 4. Hard numbers

### Resolution & accuracy
| Number | Source |
|---|---|
| Copernicus GLO-30: 1 arc-sec, **< 4 m LE90** absolute vertical, < 2 m relative (slopes ≤20%), < 6 m CE90 horizontal; WGS84 / **EGM2008 (EPSG:3855)**; TanDEM-X 2011–2015; ~149 M km² | dataspace.copernicus.eu COP-DEM |
| GLO-30 longitudinal spacing **degrades poleward of ±50°**; São Paulo (23.5°S) gets native square 1"×1" | OpenTopography OT.032021.4326.1 |
| At São Paulo (cos φ = 0.9168): 1"×1" cell = **30.9 m N-S × 28.3 m E-W (8.3% anisotropy)** | derived from grid defs |
| Web Mercator at São Paulo: **k = 1.0908** → +9.1% linear, **+19.0% areal**. At 60°: k=2.0, **+300% areal** | standard Mercator relation |
| UTM: CM scale factor exactly 0.9996, zone edge ≈ 1.00098 → **total range ~1381 ppm (~1 m/km)** | PSU GEOG 862 |
| FABDEM vs COPDEM30 mean vertical error: built-up **1.61 → 1.12 m**; forest **5.15 → 2.88 m**. RMSE urban **2.87 → 2.33 m**; forest <52°N **7.98 → 4.96 m** | Hawker et al. 2022, ERL 17 024016 |
| ANADEM mean bias vs COPDEM: **9.6 m → 1.5 m** (FABDEM 2.16 m same comparison) | Remote Sensing 2024, 16, 2321 |
| SRTM 1": **16 m LE90**, coverage stops **60°N / 56°S** (breaks "worldwide") | USGS EROS |
| GeoSampa 2017 MDT/MDS: **8 pts/m² nominal** (5–30 post-classification), 0.50 m stated resolution, EPSG:31983, **5,362 tiles / ~1,544 km²** ≈ 0.29 km²/tile | GeoSampa metadata 03944df3 |
| ESA WorldCover v200: **10 m**, 11 classes, 3°×3° COG tiles, 2651 tiles, EPSG:4326, CC-BY 4.0 | esa-worldcover.org |
| GCN250: **250 m** (7.5 arc-sec), 3 rasters — ARC I global mean CN **62**, ARC II **78**, ARC III **90** | Jaafar et al. 2019, Sci. Data |
| Google Flood Hub urban flash-flood model: **20 km × 20 km** resolution, ≤24 h — *not* a competitor at street scale | support.google.com/flood-hub |

### File sizes (20 × 20 km AOI = 400 km²)
| Grid | Cells | Raw f32 | Note |
|---|---|---|---|
| 1 m | 20,000² = 4.0e8 | **1.6 GB** (800 MB int16) | ~0.5–1.0 GB DEFLATE GeoTIFF *(estimate)* |
| 10 m | 2,000² = 4.0e6 | 16 MB | ~5–8 MB compressed *(estimate)* |
| 30 m | 667² = 4.45e5 | 1.78 MB | <1 MB compressed |
| Source LAZ @ 8 pts/m² | 3.2e9 points | ~**16 GB** MDS, 2–4 GB MDT *(estimate)* | ~1,390 GeoSampa tiles for 400 km² |
| Terrarium z15 @ São Paulo | 4.38 m/px, 256px tile ≈ 1,121 m | 18×18 = **324 tiles** (~10–30 MB) | z17 ≈ 1.1 m/px, 5,184 tiles |

GPU state: **RGBA32F = 16 B/texel** → 1024² = 16.8 MB, 2048² = 67.1 MB, 4096² = 268.4 MB, 8192² = 1.07 GB. **Ping-pong doubles it.** Separate r32float at 4096² = **64 MiB per field**.

### WebGPU limits (W3C Cand. Rec. 2026-07-14) — the ones that bite
`maxTextureDimension2D` **8192** · `maxStorageBufferBindingSize` **134,217,728 B (128 MiB)** · `maxBufferSize` **256 MiB** · `maxStorageBuffersPerShaderStage` **8** · `maxStorageTexturesPerShaderStage` **4**. In compatibility mode **~45% of devices support ZERO storage buffers/textures in the vertex stage** — which breaks the zero-readback trick if the water mesh's vertex shader reads solver buffers directly.

### Timestep (Δt = α·Δx/√(g·h), g = 9.81) — *derived arithmetic, UNVERIFIED as published table*
| Δx | h = 0.1 | h = 0.5 | h = 1 | h = 2 | h = 5 |
|---|---|---|---|---|---|
| **1 m** (α=0.7 / 0.4) | 0.71 / 0.40 s | 0.32 / 0.18 | 0.22 / 0.13 | 0.16 / 0.090 | — |
| **5 m** | 3.5 / 2.0 | 1.58 / 0.90 | 1.12 / 0.64 | 0.79 / 0.45 | — |
| **30 m** | — | 9.5 / 5.4 | 6.7 / 3.8 | 4.7 / 2.7 | 3.0 / 1.7 |

**Steps for a 1-hour storm (α=0.7, h=1 m): ~16,150 at 1 m · ~3,210 at 5 m · ~540 at 30 m.** At Δx=2 m, h=2 m, α=0.7 → Δt ≈ 0.32 s → a 2-hour storm ≈ **22,500 steps**. Δt is set by the **deepest cell in the domain** — one 5 m river cell halves the global timestep.

Courant defaults in the wild: LISFLOOD-FP ACC **0.7**, HydroPol2D **0.4**, Inunda **0.4**, FV1 **0.5**, DG2 **0.33**, SERGHEI ≤ **0.5**.

### Throughput
| Datapoint | Source |
|---|---|
| Inunda (local inertial, GPU-native), Brays Bayou 1.2M cells @ 10 m, 6-day event: A100 **254 s / 3,738 steps/s**; H100 125 s / 7,597; B200 82 s / ~11,400 → **~4.5×10⁹ cell-updates/s on A100** | arXiv:2607.09614 |
| Consumer-GPU extrapolation (10–30× penalty): **1.5–4.5×10⁸ cell-updates/s** → 1024² at ~140–430 steps/s → **1 hour of storm in 13–40 s** | *derived, UNVERIFIED* |
| LISFLOOD-FP 8.1 GPU-vs-12-thread-CPU: 95k cells **0.9×–1.4× (GPU slower/flat)**; 590k **1.65×**; 1.37M **2.1×**; 2.7M **21×**; 6.2M **28×**. Efficiency only above ~**500k cells** | GMD 16, 2391, 2023 |
| Browser measured: WebGPU-Erosion-Simulation **80+ fps at 2250²**, **~40 fps at 4.5K²** on RTX 3060 Laptop; optimal workgroup **8×8**. Jako2011 port real-time to **~2048²** on RTX 4070 Laptop, buffer ceilings above | GPU-Gang / joshbrew repos |
| SERGHEI full-SWE Roe solver: **~8.6 M cells/s** on A100 (for contrast) | GMD 16, 977, 2023 |
| TUFLOW: 8 CPU cores → 1 high-end GPU ≈ **15×**; benchmark suite spans 7,500 → **12,500,000** 2D cells; licence AUD **$19,855** incl. GST | wiki.tuflow.com |

**Frame budget:** target ~6–8 ms compute + ~6–8 ms render at 60 Hz; auto-tune substeps-per-frame from `timestamp-query`; surface "**simulated minutes per real second**" in the UI. Checkpoint ring buffer (half-float, downsampled depth snapshots every N sim-seconds) for backward scrubbing.

### Rainfall — São Paulo
**Martinez & Magni (1999) DAEE-USP, IAG-USP gauge (DAEE E3-035 / ANA 02346059), record 1931–1994, valid 10 ≤ t ≤ 1440 min:**
```
i(t,T) = 39.3015·(t+20)^(−0.9228) + 10.1767·(t+20)^(−0.8764) · [ −0.4653 − 0.8407·ln( ln( T/(T−1) ) ) ]
   i in mm/MINUTE, t in MINUTES, T in years
```
Evaluated 1-hour intensities: **T=2 → 39.3 mm/h · T=10 → 60.0 · T=25 → 70.5 · T=100 → ~85 mm/h**. 24-h T=100 → ~152 mm.

Observed: **46.8 mm in one hour** at Penha, 19 Jan 2024 (~100 mm/24 h, 24+ simultaneous flooding points per CGE) — *news-derived, UNVERIFIED against CGE/INMET primary*. Mirante de Santana 24-h record **151.8 mm, 21 Dec 1988** — *same caveat*.

**Calibration target: >40 mm/h for 30–60 min over a built-up catchment is the São Paulo flooding threshold. Anything above ~60 mm/h should produce widespread flooding, or your parameters are wrong.**

Drainage design return periods (Brazil): **microdrenagem 2–10 yr**, **macrodrenagem 25–100 yr**. Road-cell sink cross-check: 10 L/s per gully ÷ (30 m spacing × 7 m carriageway = 210 m²) = 4.76e-5 m/s = **171 mm/h on road cells**; independently, 9–26 mm/h catchment-average × (roads ≈ 15% of catchment) = 60–173 mm/h. The two agree → **default ~150 mm/h on road cells**.

### Parameter tables to hardcode
**Green-Ampt (Rawls/Brakensiek/Miller 1983, via TUFLOW)** — ψ (mm) / Ks (mm/hr) / porosity:
Sand 49.5/117.8/0.417 · Loamy sand 61.3/29.9/0.401 · Sandy loam 110.1/10.9/0.412 · Loam 88.9/7.6/0.434 · Silt loam 166.8/3.4/0.486 · Sandy clay loam 218.5/1.5/0.330 · Clay loam 208.8/1.0/0.309 · Silty clay loam 273.0/1.0/0.432 · Sandy clay 239.0/0.6/0.321 · Silty clay 292.2/0.5/0.423 · Clay 316.3/0.3/0.385. **Ks spans 400×** — it is the dominant parameter.

**TR-55 CN (ARC II, Ia=0.2S)** by hydrologic soil group A/B/C/D:
Impervious (paved, roofs, streets w/ curbs) 98/98/98/98 · Commercial 85% imp 89/92/94/95 · Industrial 72% imp 81/88/91/93 · Residential 1/8 ac 65% imp 77/85/90/92 · 1/4 ac 38% imp 61/75/83/87 · 1/2 ac 25% imp 54/70/80/85 · Open space good 39/61/74/80 · fair 49/69/79/84 · poor 68/79/86/89 · Gravel road 76/85/89/91 · Dirt road 72/82/87/89 · Pasture good 39/61/74/80 · Meadow 30/58/71/78 · Woods good 30/55/70/77 · Brush good 30/48/65/73.

**Manning's n → WorldCover mapping:** 10 Tree→0.12 · 20 Shrub→0.07 · 30 Grass→0.05 · 40 Crop→0.04 · **50 Built-up→interpolate 0.05 (100% imp) → 0.15 (low density) by GHSL fraction** · 60 Bare→0.03 · 80 Water→0.035 · 90 Wetland→0.10 · 95 Mangrove→0.14 · 100 Moss→0.04. **Reduce published 1D values by ~15–30% for a 2D solver.** Depth-varying: **n = 0.10 for d < 0.03 m, tapering to the land-cover value above 0.1 m.**

**Wet/dry threshold δ:** research-code standard 1×10⁻³ m; **TUFLOW recommends 2×10⁻⁴ m for rain-on-grid** without subgrid sampling. Expose as a numerical setting; **always add thresholded water to a mass-balance ledger rather than deleting it.**

### Encoding
| Encoding | Quantum | Decode |
|---|---|---|
| **Terrarium** (AWS `elevation-tiles-prod`, no key) | **1/256 m = 3.9 mm** | `(R·256 + G + B/256) − 32768` |
| Mapbox Terrain-RGB | 0.1 m (**26× coarser**) | `−10000 + (R·65536 + G·256 + B)·0.1` |
| uint16 over 800 m range | **1.22 cm — NOT 1 cm** (needs 17 bits) | per-tile scale/offset: over 200 m urban relief → 3.1 mm |
| fp32 at 800 m | ULP ≈ 9.5e-5 m | fine for z, catastrophic for `η − z` |

Mapbox Terrain-DEM is **SDK-only, capped at zoom 14**, and mixes NAVD 88 / EGM 96 / Ordnance Datum Newlyn across regions. Raster Tiles API free tier 750k tiles/month, 12 h max-age.

### Validation targets
CSI = TP/(TP+FN+FP). Literature band for **fluvial** models calibrated against observed **extent** imagery: **C = 0.7–0.9**. For urban pluvial validated against **points**, CSI is not computable — report a point hit rate only. HAND under-predicts extent by up to **40%** in flat urban areas (under-predicts flooded area in **82%** of NWM-HAND cases). Bathtub over-predicts extent by ~**36%**, depths by up to **100%**, extent errors can exceed **200%**.

---

## 5. Traps — silent wrongness, with fixes

1. **Routing water over a DSM.** Roofs become closed depressions holding permanent rooftop lakes; canopy over a road becomes a linear dam; flow accumulation fragments into thousands of spurious sinks. In São Paulo's Tietê/Tamanduateí floodplain the relief driving flooding is a few metres while GLO-30's built-up bias is ~1.6 m — **the error exceeds the signal**. *Fix:* DTM for routing, buildings as a separate switchable obstacle layer. Never bake.
2. **The culvert problem — the #1 producer of garbage in rain-on-grid.** A raw LiDAR DTM has road embankments but **not** the culverts, storm tunnels and bridge underpasses through them. Every unrepresented culvert becomes a permanent fake lake; every bridge deck becomes a dam. The Marginais are full of these. This alone can *invert* the map of where flooding appears. *Fix:* burn drainage lines into the DEM (hydro-enforcement), or accept and loudly label the artefacts. Elevated viaducts frequently classify as ground.
3. **Computing depth as `h = η − z` in fp32.** At 800 m, ULP ≈ 0.095 mm, so a 10 mm film is ~100 ULPs and the error compounds over 16,000+ steps. *Fix:* store `h`; precompute face `Δz` (exact by Sterbenz); subtract a per-tile datum.
4. **Wrong face depth.** `ĥ` must be `max(η_i, η_{i+1}) − max(z_i, z_{i+1})` — **not** the average of depths, **not** `max(h_i, h_{i+1})`. Get it wrong and the scheme is no longer well-balanced: still water over sloping terrain spontaneously starts flowing. *Fix:* the lake-at-rest test is non-negotiable and must be the **first thing built, before any rendering**.
5. **Explicit friction.** Manning's `n²|q|/ĥ^(7/3)` is stiff as h→0. In the numerator it oscillates then reverses velocity sign at thin depths. *Fix:* semi-implicit — friction in the **denominator**, as published.
6. **δ = 1 mm in a rain-on-grid model.** For EA Test 8A's 20 mm total storm that silently deletes **5% of all water** across the whole domain before anything moves. *Fix:* δ = 2×10⁻⁴ m for rain-on-grid; ledger the thresholded water.
7. **Packed vec4 GPU state at 4096².** = exactly 256 MiB = `maxBufferSize` and 2× `maxStorageBufferBindingSize`. Dies at precisely the target grid size. *Fix:* separate r32float buffers + explicit `requiredLimits` from `adapter.limits`.
8. **Assuming three.js's WebGL2 fallback carries the physics.** It does not — TSL compute is WebGPU-backend-only. *Fix:* hard-gate on `navigator.gpu`; WebGL2 gets a replay viewer.
9. **Simulating in EPSG:4326 or EPSG:3857.** 4326: dx ≠ dy by 8.3% at São Paulo and dx varies by row. 3857: **+19% cell area at São Paulo, +300% at 60°** — rainfall volume `i·A·dt` wrong by the square of the scale factor, and the bias grows with latitude so it is *invisible in São Paulo testing*. *Fix:* metric UTM/LAEA for the solver; Mercator only for tile delivery.
10. **Bilinear resampling a categorical raster.** Land-cover class 30 halfway between 20 and 40 invents nonexistent classes. *Fix:* `-r near` for classes and soil groups, always; bilinear only for elevation.
11. **Depression filling before simulating.** Priority-Flood / ArcGIS Fill raises every underpass, sag point and detention basin to its pour-point — deleting exactly what the product exists to find. *Fix:* two surfaces — void-filled-only for hydraulics, conditioned (Priority-Flood + Lindsay 2016 selective breach) for the drainage skeleton only. Ship the delta.
12. **Mixing vertical datums silently.** GLO-30/FABDEM = EGM2008 (EPSG:3855); SRTM/NASADEM/AW3D30 = EGM96 (EPSG:5773); OT's `*_E` variants = WGS84 ellipsoidal; Mapbox mixes three. `cem-usp/mdt-sampa` states **geoid adjustment was still pending**. Ellipsoidal-vs-orthometric mismatch in Brazil is several metres — **larger than every flood depth you are simulating**. *Fix:* verify every raster's vertical datum before first sim; keep everything in EGM2008; apply constant per-tile offsets rather than full geoid transforms (geoid tilt ≈ 5 cm/km ≈ 0.1–0.5% of urban terrain slope — irrelevant for relative routing).
13. **Global timestep set by one deep cell.** A single 5 m Tietê/Pinheiros channel cell halves Δt for a 1 m floodplain, slowing everything 2–3×. *Fix:* mask permanent water bodies out of the `h_max` reduction, or clamp.
14. **Uncapped drainage sink.** `s = −D·Δt` can drive h negative at large Δt, and a negative depth in `ĥ^(7/3)` produces NaN that propagates through the whole domain. *Fix:* `s = −min(D, h/Δt)`, always. Same for a single unhandled NoData cell (GLO-30 uses **−32767**).
15. **Validation theatre.** Overlaying CGE flood points and declaring victory. **CGE data is collected by CET traffic agents on major thoroughfares and the expanded downtown only** — the observation set maps where agents patrol, not where water is, and it is biased toward exactly the wide low-lying arterials any topographic model flags. You will get flattering agreement for the wrong reason. *Fix:* benchmark tests + SFINCS cross-comparison as the real validation; points as a qualitative overlay reporting **point hit rate, never CSI**; and beat an explicit null model ("just pick the lowest 5% of cells").
16. **Mass-conservation drift.** If you cannot print `volume in = on ground + drained + infiltrated` and have it balance to <1%, you have an animation, not a model. **Never fix drift by renormalising total volume** — that hides the actual bug (threshold sink, boundary leak, mis-scaled K limiter) and turns a diagnosable error into an undiagnosable one.
17. **Licence contamination.** **pysheds is GPL-3.0** (not MIT, despite the vibe) — importing it for DEM conditioning obligates your whole project. SFINCS and LISFLOOD-FP GPL-3.0; ANUGA GPL-2.0+; **FABDEM CC BY-NC-SA** (non-commercial *and* share-alike, infects derivatives); **Whitebox Workflows is freeware, not open source**, and `jblindsay/whitebox-tools` is explicitly marked **legacy**. Permissive: Landlab (MIT), RichDEM, WebFlood (MIT), lisyarus/webgpu-shallow-water (MIT), Hydro3DJS (MIT). *Fix:* use GPL tools as **separate offline processes**, never as linked libraries. Copernicus attribution string is mandatory: *"© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved"*.
18. **Expecting Beer-Lambert to communicate depth.** At d = 0.05 m with plausible turbid σ_rgb ≈ (0.35, 0.12, 0.08) m⁻¹, transmittance ≈ (0.983, 0.994, 0.996) — a **<2% tint, literally invisible**. *Fix:* thin film sells via darkened+smoothed ground albedo, sharp specular, high-frequency ripples, zero refraction offset — a separately-authored path from the deep-water shader. *(σ values illustrative, UNVERIFIED.)*
19. **GeoSampa operational fragility.** No REST API. ASPX endpoint whose `arq` parameter contains a literal backslash that **must be percent-encoded as `%5C`**. No bulk archive. You need the *articulação* shapefile to enumerate ~5,362 tile IDs, and a 400 km² AOI is **~1,390 separate HTTP downloads**. *Fix:* mirror it once into your own bucket.
20. **Profiling with CPU timers.** `performance.now()` reads ~16.6 ms at 60 Hz whether the GPU spent 2 ms or 14 ms. *Fix:* `trackTimestamp: true` + `resolveTimestampsAsync()` from day one.

---

## 6. Cut list — do NOT build in v1

| Cut | Reason |
|---|---|
| **A second (WebGL2/GLSL) solver** | Two physics codebases that will diverge, with independent numerical-drift bugs, serving users whose machines would be slow at it anyway. Ship a replay/scrub viewer instead. |
| **1D–2D SWMM / EPA-SWMM sewer coupling** | Needs pipe diameters, invert levels and manhole locations. GeoSampa's "Rede de Drenagem" is 1:2,000 centreline geometry derived from the 2004 Modelo Digital da Cidade; **its metadata does not indicate diameters or inverts**. Building it would be fabricated precision. Also needs sign-flip damping + under-relaxation for stability. v2 interface only. |
| **HAND and TWI as flood products** | HAND is defined relative to a drainage network that **pluvial flooding does not reference**, and under-predicts extent up to 40% in flat urban terrain. TWI blows up in flat areas — "accumulation numbers in flat areas will be very large, so TWI will not be a relevant variable" — precisely where urban pluvial flooding happens. |
| **Global (unconstrained) bathtub fill** | Over-predicts extent ~36% and depth up to 100%. Only defensible constrained to a depression's own hydraulically-connected catchment, as an instant preview while the dynamic sim spins up. |
| **Full-SWE Riemann solvers (Roe/HLLC), DG2, adaptive/non-uniform grids** | 5–20× per-cell cost, wetting/drying-safe reconstruction, well-balanced source terms, CFL 0.5 not 0.7. Buys convective acceleration you only need at dam-break fronts you are not simulating. Non-uniform grids cost you the flat-array GPU texture layout that makes the whole approach cheap. |
| **WCA2D / CADDIES cellular automata** | Strictly dominated: no simpler to implement than local inertial, abandons momentum conservation entirely, gives no velocity field (which you need for the flow-map render), and inherits diffusive-wave friction-dependent stability. |
| **Per-cell local timestepping** | Correct but a large complexity increase and awkward on a uniform GPU grid. Global adaptive Δt + K limiter is sufficient. |
| **Address search / per-property output / a single "risk score" / a confidence percentage** | Property-level output is where educational tools become de facto risk products. A confidence % implies quantified uncertainty you have not computed — worse than no number. |
| **City-wide São Paulo at native resolution** | 1,544 km² at 0.5 m = **6.2 billion cells**. Three orders of magnitude off browser feasibility. Ship one neighbourhood tile. |
| **Wind fields** | Physically honest urban wind needs RANS/LES CFD over building geometry — a separate multi-month project. The cheap version (noise-advected particles) is decoration that *actively damages credibility* by looking simulated when it isn't. Worst value/cost ratio in the corpus. |
| **Snow / snowmelt** | Irrelevant to São Paulo, needs an energy-balance model plus temperature/radiation series, shares only the heightmap. Lowest ratio. |
| **Urban heat island as a *simulation*** | Surface energy balance, radiation and anthropogenic heat share nothing with water routing. If wanted, do it as a **Landsat 8/9 LST data overlay** — low cost, medium value. |
| **Coastal SLR / storm surge** | Trivial to implement (elevation threshold + connectivity flood fill) and good for the "any region" story, but **zero relevance to São Paulo** (inland plateau, ~730–800 m) and it is the most scientifically criticised method there is. Add only as a clearly labelled static what-if. |
| **The "any region worldwide" path, before São Paulo works** | Outside cities with open LiDAR the best free DEM is 30 m, which cannot resolve kerbs, low walls or street cross-sections — while the UI keeps rendering confidently. Building the global path first turns a credible tool into a global misinformation generator. |
| **CMIP6 downscaled projections (CLIMBra etc.)** | More defensible scientifically but needs per-region pipelines and ensemble handling and does not generalise. Use CC scaling; cite CLIMBra (Sci. Data doi:10.1038/s41597-023-01956-z, 19 models, SSP2-4.5 / SSP5-8.5) as the São Paulo validation reference. |
| **Precomputing global terrain tiles** | There is no single metric CRS for the planet — you would be precomputing in the wrong projection. |
| **Building on MapLibre `CustomLayerInterface`, deck.gl, or Cesium for the 3D view** | One-way architectural door that permanently forecloses WebGPU. |

---

## 7. UNVERIFIED register

**Numbers the researchers derived rather than sourced:** all Δt tables from the CFL formula; consumer-GPU throughput extrapolation (1.5–4.5×10⁸ cell-updates/s, assumed 10–30× A100 penalty, excludes WebGPU dispatch overhead); the 171 mm/h gully→road-cell conversion; compressed file sizes and LAZ bytes/point; fp32 ULP/Sterbenz analysis; the Mei↔Bates algebraic equivalence (derivation, not a published statement); Beer-Lambert σ values; geoid tilt in cm/km; the roofline estimate (~100 B/cell traffic → ~1.7 GB/step at 4096²).

**Must be resolved before building:**
- **GeoSampa vertical datum** — orthometric (Imbituba? MAPGEO2015?) or ellipsoidal SIRGAS 2000? Determines the constant offset for any blend with Copernicus/EGM2008. `cem-usp/mdt-sampa` flags geoid adjustment as pending.
- **GeoSampa reuse licence** — metadata says access `semRestricoes` but use is "governed by formal licensing terms" without naming them. Blocks redistributing derived tiles.
- **Does GeoSampa ship rasters or only LAZ?** (see contradiction #6)
- **Does "Rede de Drenagem" carry diameters and inverts?** Single answer decides whether 1D coupling is even possible.
- **EA Test 8A/8B numeric acceptance criteria** — the SC120002 result tables resisted PDF extraction in every report. Also unconfirmed whether the input DATA packages (not just reports) are freely redistributable, or must be requested from `fcerm.evidence@environment-agency.gov.uk`.
- **Whether an fp32 local-inertial solver passes lake-at-rest at São Paulo elevations** — measurable in a half-day spike. **Build this first, before any rendering.**
- **The correct θ default** for de Almeida on n ≈ 0.016–0.02 asphalt at Δx = 2 m. No published default; needs a sweep against Test 8A.
- **Actual browser/consumer-GPU throughput** — benchmark a trivial ping-pong kernel at 1024² and 2048² on Apple Silicon (Safari 26 **and** Chrome) and a mid NVIDIA laptop before committing to a resolution tier.
- **Whether three.js's `featureLevel: 'compatibility'` can be overridden without forking `WebGPUBackend.js`** — the escape hatch appears to be creating the `GPUDevice` yourself and passing it as the `device` parameter, but not verified end-to-end against r185.
- **TSL `storageTexture` / `textureLoad` maturity** — open community reports of `textureLoad` failing on StorageTexture instances. Storage buffers sidestep it entirely.
- **Wall-clock for the full bbox→package pipeline** — the sub-minute SLA is a **budget, not a measurement**. No published benchmark for windowed `/vsis3/` read + `gdal.Warp` + RichDEM fill on 4096².
- **São Paulo observed flood EXTENT dataset** (SAR, aerial, or insurance claims) — if none exists, CSI validation against reality is **permanently impossible** and model-to-model vs SFINCS is the ceiling.
- **Are CGE and GeoSampa/COMDEC flood points independent, or the same records re-published?** If both trace to municipal field reporting, treating them as two sources double-counts the bias.
- **Mapbox ToS** on extracting elevation from Terrain-RGB for physics rather than rendering. **Assume it is not permitted** until legal review.
- **Whether FABDEM V2 exists** now that Fathom sells FABDEM+ commercially; whether free V1-2 is still current.
- **Copernicus GLO-30 excluded-country list** — "a small subset of tiles covering specific countries are not yet released."
- **Per-latitude-band longitudinal reduction factors above ±50°** — the table is in `geo1988-copernicusdem-spe-002_producthandbook_i5.0.pdf`, which failed text extraction in two reports.
- **AMC/ARC conversion equations** `CN1 = 4.2·CN2/(10 − 0.058·CN2)`, `CN3 = 23·CN2/(10 + 0.13·CN2)` — attributed to Chow/Maidment/Mays 1988, **could not be confirmed against a primary source**; multiple competing formulae exist and disagree. GCN250 ships all three ARC rasters, so sidestep it.
- **Water 15(6):1127** "Assessing the Extent of Flood-Prone Areas in a South-American Megacity Using Different High Resolution DTMs" — MDPI returned 403. **Most directly relevant São Paulo prior art found**; its DTM-resolution sensitivity numbers would directly inform the grid choice.
- **McClean et al. 2020 WRR** "Implications of Using Global DEMs for Flood Risk Analysis in Cities" (doi:10.1029/2020WR028241) — paywalled (HTTP 402). Worth obtaining.
- **Sanders 2024** "Flooding is Not Like Filling a Bath" (Earth's Future, doi:10.1029/2024EF005164) — paywalled. Likely the best single citation for the "why not bathtub" docs section.
- **`rw-storage-texture-tier-2`** shipping status (rgba32float read-write) — referenced as planned, not confirmed shipped.
- **WebGL2 `MAX_TEXTURE_SIZE` distribution** — webglstats.com and opengl.gpuinfo.org both 403'd. WebGL2 only guarantees ≥ 2048.
- **São Paulo IDF coefficients**: Report 3 verified the Martinez & Magni equation by *evaluation* (self-consistent, right order of magnitude) and cross-confirmed in a second PDF; Report 6 could not extract Table 2.6 at all. Treat the equation as **usable but secondary-sourced**. Note there are **two competing São Paulo standards** — DAEE/CTH state equations vs the municipal "Precipitação de Projeto" (Carvalho, Amadio, Goi & Magni 1999, frequency factor `K_T = 1.0031 + 0.50764·[−ln ln(T/(T−1))]`). They give different numbers. **Pick one and cite it.** Guard the slider at **T ≥ 1.05** — `ln(ln(T/(T−1)))` is undefined at T=1. Do not extrapolate below t=10 min.
- **rio-rgbify is abandoned** with a known bug requiring a manual patch. Do not put it on the critical path — vendor it or use a GDAL-based encoder.
- **TauDEM 2026 maintenance status** — unverified.

---

## 8. URL / dataset appendix

**Elevation**
`s3://copernicus-dem-30m` + `s3://copernicus-dem-90m` (eu-central-1, `--no-sign-request`); path `Copernicus_DSM_COG_10_{N|S}yy_00_{E|W}xxx_00_DEM/`; inventory `tileList.txt` · https://copernicus-dem-30m.s3.amazonaws.com/readme.html · https://registry.opendata.aws/copernicus-dem/
FABDEM: https://data.bris.ac.uk/data/dataset/s5hqmjcdj8yo2ibzi9b4ew3sn · GEE `projects/sat-io/open-datasets/FABDEM`
ANADEM: OpenTopography `OTSDEM.082025.4674.1` · https://www.mdpi.com/2072-4292/16/13/2321
MERIT Hydro: https://hydro.iis.u-tokyo.ac.jp/~yamadai/MERIT_Hydro/ (dual CC-BY-NC / ODbL, Google-Form gated)
OpenTopography API: `https://portal.opentopography.org/API/globaldem?demtype=COP30&south=&north=&west=&east=&outputFormat=GTiff&API_Key=` · demtypes SRTMGL3/GL1/GL1_E, AW3D30(_E), SRTM15Plus, NASADEM, COP30, COP90, GEDI_L3, GEBCO*, ANADEM, EU_DTM, REMA*, ArcticDEM*, LINZ*, CA_MRDEM · max area 450,000 km² @30 m
Terrain Tiles: `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png` (also `normal/`, `geotiff/`, `skadi/`) · attribution: tilezen/joerd `docs/attribution.md`
STAC: https://planetarycomputer.microsoft.com/api/stac/v1 (`cop-dem-glo-30/90`, `nasadem`, `alos-dem`) · https://earth-search.aws.element84.com/v1/

**São Paulo**
GeoSampa portal https://geosampa.prefeitura.sp.gov.br/ · MDS `http://download.geosampa.prefeitura.sp.gov.br/PaginasPublicas/downloadArquivo.aspx?orig=DownloadMDSLAZ&arq=MDS_2017%5C2342-363.laz&arqTipo=LAZ` · MDT `...?orig=DownloadMapaArticulacao&arq=MDT_2017%5C2342-363.zip&arqTipo=MAPA_ARTICULACAO` · WMS/WFS `http://wms.geosampa.prefeitura.sp.gov.br/geoserver/ows`, `http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs`
Flood occurrences: "Alagamento (dados de Ocorrências)" 2013→present, monthly, record `432c06b1-03a1-4b1f-9210-423e1b58e869`; "Inundação" record `9d08d20d-f6c7-463d-a349-c28c47babff2`. **Semantic split: *alagamento* = transient street ponding from drainage failure; *inundação* = watercourse overflow.**
CGE: https://www.cgesp.org/v3/alagamentos-classificacao.jsp (transitável/intransitável × ativo/inativo, ~480 points/14 yr, 5-min updates)
Gridding recipes: `geoinfo-smdu/usando-MDT` (PDAL + laspy), `cem-usp/mdt-sampa`
IDF: http://www.leb.esalq.usp.br/disciplinas/Fernando/leb1440/Aula%203/DAEE_Eq_Chuvas_SP.pdf
Priority watersheds for flood management: **Aricanduva, Água Espraiada, Cabuçu de Baixo, Mandaqui, Morro do S.** Aricanduva piscinões (I/II/III + Caguaçu + Limoeiro) ≈ **1,400,000 m³**; measured 10-yr peak flow **165 → 24 m³/s** with reservoirs in place.

**Land cover / soil / rainfall**
ESA WorldCover: `s3://esa-worldcover/v200/2021/map` · https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/
GHSL GHS-BUILT-S R2023A: DOI 10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA (**Mollweide ESRI:54009 — must reproject**)
GCN250: DOI 10.6084/m9.figshare.7756202 · HYSOGs250m: DOI 10.3334/ORNLDAAC/1566 (**Earthdata login required**)
SoilGrids v2.0: https://files.isric.org/soilgrids/latest/ (no hydraulic properties — needs a pedotransfer function)
MapBiomas Brazil Collection 10 · Overture buildings: `s3://overturemaps-us-west-2/release/2026-07-22.0/theme=buildings/type=building/*` (ODbL; height, num_floors, min_height, roof_shape; buildings ≥900 m excluded)
Google Open Buildings 2.5D Temporal: `gs://open-buildings-temporal-data/v1` (50 cm px, ~4 m effective, MAE 1.5 m — **validated only in N. America, Europe, Japan; no Brazilian validation**)
IMERG V07: `GPM_3IMERGHH` / `GPM_3IMERGDF` (0.1°, half-hourly; Early 4 h / Late 14 h / **Final ~4 months latency**) · CHIRPS v2/v3 (0.05°, daily only)
PXR-2/PXR-4: https://github.com/lrntct/pxr (ERA5-derived, 31 km **areal**, underestimates sub-3-h convective) · GPEX: https://data.4tu.nl/articles/dataset/GPEX_Global_Precipitation_EXtremes/12764429 (**min duration 3 h**) · GSDR-IDF: Sci. Data 2026

**Code / models**
SFINCS https://github.com/Deltares/SFINCS (GPL-3.0 source, freeware binaries) + https://github.com/Deltares/hydromt_sfincs
LISFLOOD-FP 8.x (GPL-3.0) https://seamlesswave.com/LISFLOOD8.0 · GMD 16, 2391, 2023 · GMD 14, 3577, 2021
Landlab (**MIT**, has an `OverlandFlow` de Almeida 2012 component) · RichDEM (permissive, Priority-Flood + breaching) · **pysheds = GPL-3.0**
WebFlood (MIT) https://github.com/aeplay/WebFlood · lisyarus/webgpu-shallow-water (MIT) · Hydro3DJS (MIT, **visualizer only, no solver**) · bshishov/UnityTerrainErosionGPU · GPU-Gang/WebGPU-Erosion-Simulation · fstrugar/CDLOD
SWASHES https://www.idpoisson.fr/en/swashes/ (**use the hal-02633461 erratum**)
EA benchmarks: SC080035/SR2 (2010) https://assets.publishing.service.gov.uk/media/5a75765c40f0b6360e4744dd/scho0510bsno-e-e.pdf · SC120002 (2013) https://assets.publishing.service.gov.uk/media/6033a943d3bf7f721f4b0d49/_SC120002_Benchmarking_2D_hydraulic_models_Report.pdf
Tooling: GDAL 3.12.4 · rasterio 1.5.0 (needs Python 3.12+, GDAL 3.8+, numpy 2+) · pyproj 3.7.2 · PMTiles v3 https://docs.protomaps.com/pmtiles/ · Mapterhorn (BSD-3) https://github.com/mapterhorn/mapterhorn · TiTiler https://devseed.com/titiler/ · geotiff.js · gdal3.js

**Commercial reference points**
3Di https://3diwatermanagement.com/features/ — "3Di Livesite" lets users change rainfall/wind/cross-sections/breaches/pump capacity **mid-run in a browser**. This is the closest analogue and it validates the product category. Subgrid technique: Casulli 2009 / Volp, van Prooijen & Stelling, WRR 49, 2013 (doi:10.1002/wrcr.20324) — "results of coarse-grid simulations become as good as high-resolution results, but at much lower computational cost." **This is the v2 technique that would let you go from a neighbourhood to a city.**