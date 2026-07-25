# What this does NOT model

This file ships **inside the application**, not just in the repository. It is rendered in the UI and
linked from the persistent banner. It grows every week; nothing is ever quietly removed from it.

The reason it exists: a photorealistic 3D render communicates a precision the physics does not have.
The better the graphics get, the louder this list has to be.

---

## Not represented at all

- **The storm sewer network.** There is no pipe network, no manholes, no invert levels, no surcharge
  dynamics. Drainage is a capacity-limited sink on road cells — a single number in mm/h. This is a
  defensible approximation (it reproduces a fully coupled 1D–2D model's peak inundation volume to
  within a few percent) but it is an approximation, and it cannot show you a specific street flooding
  because a specific pipe was undersized. São Paulo's published drainage layer carries no diameters
  or invert levels, so building a "real" network would mean inventing one. See ADR 0010.
- **Culverts, bridge underpasses and storm tunnels.** A bare-earth terrain model contains the road
  embankment but *not* the culvert through it. Every unrepresented culvert becomes a permanent
  artificial lake, and every bridge deck becomes a dam. This can invert where flooding appears, and
  the Marginais are full of them. Where we burn a culvert in, `quality.culvertsBurned` counts it and
  the `dep_delta` overlay shows exactly what was changed. Everything we missed is still there.
- **Blocked drains and debris.** The dominant real-world failure mode in São Paulo, and entirely
  outside the model. The "blocked drains %" slider is a crude scaling of the sink term, not a
  simulation of blockage.
- **Reservoir and piscinão operation.** Detention basins are modelled as fixed-capacity sinks with
  published volumes, not as operated structures with gates and pumps.
- **Sediment, debris flow, and erosion.** The terrain is rigid.
- **Groundwater.** Infiltrated water leaves the model and never returns. There is no water table, no
  saturation-excess return flow, and no baseflow.
- **Backwater from the Tietê, Pinheiros or Tamanduateí.** Unless a fluvial boundary is explicitly
  configured, the domain boundary is either closed or free-outflow. A real river stage that is high
  enough to prevent drainage is not represented.
- **Wind as a flow field.** There is no wind simulation. Where a wind control exists it tilts the
  rainfall vector (wind-driven rain obliquity), which is a real and cited effect, but it is not a
  wind field and there is no flow around buildings. An honest urban wind model needs CFD over
  building geometry — a separate project. See `docs/hazards/wind.md`.
- **Snow and snowmelt.**

## Represented, but with known limits

- **The numerical scheme is outside its documented validity envelope on smooth urban surfaces.**
  The local-inertial scheme is documented as valid for Froude < 1 and Manning's n ≥ 0.03. Asphalt is
  n ≈ 0.016–0.02, and steep São Paulo streets can go supercritical. Cells that leave the envelope are
  **flagged and counted**, and when more than 5% of wet cells are outside it the interface escalates:
  the banner turns amber and the depth legend degrades from metres to a qualitative
  ankle / knee / waist scale. It degrades into honesty rather than into confident fiction.
- **Dry-bed dam-break fronts are wrong, and knowably so.** The scheme is formally proven to develop a
  spurious shock at moving wetting fronts and to forbid drying of a wet bed. Our Ritter dam-break
  benchmark is a **pinned known failure** — it is expected to be wrong, in a specific direction, by a
  specific amount. A *passing* Ritter test would mean the scheme changed.
- **A thin immobile film accumulates.** Below a depth threshold (2 × 10⁻⁴ m) flux is suppressed, so
  a sub-threshold film can only leave by infiltration or drainage. It is mass-conserved and it is
  reported as its own ledger channel, and sub-threshold cells are excluded from every "flooded area"
  statistic — but it exists.
- **Domain truncation.** The simulated area is a rectangle carved out of a real catchment. Runoff
  arriving from upstream of the boundary is absent unless configured, which under-predicts depth.
  When boundary outflow exceeds 20% of rainfall input the interface says so explicitly.
- **Resolution.** At Δx = 2 m a street canyon is a handful of cells. The Environment Agency's own
  benchmark report states that *"a resolution of 2 m is likely to be insufficient in a case of
  high-resolution urban flood modelling."* Coarser tiers (5/10/30 m) are labelled `screening` and
  cannot resolve kerbs, low walls, or street cross-sections — which are the mechanism of urban
  pluvial flooding.
- **Surface models versus terrain models.** Where only a DSM is available for a region, water is
  routed over rooftops and tree canopy. Such bundles carry `capabilities.bareEarth: false`, which
  forces the amber banner. Check the provenance panel before believing anything.

## Deliberate product refusals

These are not missing features. They will not be added.

- **No address search, and no per-property output.** Property-level results are where an educational
  tool becomes a de facto risk product. This tool will not tell you whether your house floods.
- **No single "risk score".**
- **No confidence percentage.** It would imply a quantified uncertainty we have not computed, which
  is worse than offering no number at all.

---

*This product is not for navigation, regulatory, permitting, or other legal purposes.*
