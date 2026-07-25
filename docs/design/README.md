# Design documents

These are the reasoning behind the code, kept in the repository so a decision can be re-examined
rather than re-litigated. They are snapshots, not living documents — when a decision changes, the
change is recorded in `docs/adr/`, which supersedes anything here.

| File | What it is | How to read it |
|---|---|---|
| `plan.md` | The approved implementation plan: milestones, exit gates, the week-one schedule. | **Start here.** This is the working document. |
| `research-digest.md` | A consolidated technical survey — elevation data, hydraulic schemes, runoff parameterisation, the GPU stack, the geospatial pipeline, prior art and validation. Contradictions between sources are resolved explicitly rather than averaged. | Reference. Look things up in it; do not read it front to back. |
| `detailed-implementation-plan.md` | The long-form version of `plan.md`: full WGSL pass listings, bind-group budgets, the Python module breakdown, and the parameter tables (TR-55 curve numbers by soil group, Rawls ψ/Ks/porosity, WorldCover→Manning's n). | Reach for it when implementing a specific module. |

## Things in here that are already out of date

The research digest was written before any of it was checked against the live internet. Four of its
conclusions did not survive contact, and the ADRs are authoritative where they disagree:

- It treats **Copernicus GLO-30 as the default elevation source** without flagging that it is a
  *surface* model. Routing water over a DSM is the single most damaging mistake available here.
  → **ADR 0009**.
- It concludes that **no São Paulo flood extent data exists** and that validation against reality is
  "permanently impossible". GeoSampa's WFS publishes FCTH-modelled flood depth surfaces at 5, 25 and
  100-year return periods — 424,765 polygons at TR=100, with per-polygon maximum depth.
  → **ADR 0010**.
- It describes GeoSampa's LiDAR download as *tedious* (≈1,390 HTTP requests). It is **blocked** by a
  WAF, which is a different problem with a different answer. → **ADR 0010**.
- It flags **Python 3.14 wheel availability** as an open risk. The wheels exist; the actual
  casualties are `richdem`, `pysheds`, `pdal` and `fiona`, none of which are version-shaped
  problems. → `py/pyproject.toml` and **ADR 0008**.
- Both plan documents cite a measurement of **"1,039,959 of 1,048,576 floats differing"** from an
  in-place `q` update. **That number does not reproduce** and should not be quoted. Attempting the
  aliased binding is a WebGPU *validation error* in both Dawn and wgpu, so the dispatch never runs —
  a stronger result than the one claimed, and it changes why the ping-pong is safe rather than
  whether it is. → **ADR 0007**.
