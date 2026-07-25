# Environment Agency — 2D benchmark data request

**Send on day 1.** This is latency-bound, not work-bound: the request costs twenty minutes and the
reply may take weeks. It gates M7 (EA Test 8A), which is the closest published analogue to what this
project does.

**To:** `fcerm.evidence@environment-agency.gov.uk`
**Subject:** Request for SC120002 2D hydraulic model benchmark input data (non-commercial research)

---

Dear Environment Agency Evidence team,

I am developing an open-source (MIT), non-commercial research tool that simulates urban pluvial
flooding using a 2D shallow-water solver — the Bates/Horritt/Fewtrell (2010) local-inertial scheme
with the de Almeida (2012) flux stencil — running on GPU compute shaders in a web browser.

I have downloaded the public reports for both benchmarking studies:

- *Benchmarking the latest generation of 2D hydraulic modelling packages* (SC120002, 2013)
- *Desktop review of 2D hydraulic modelling packages* (SC080035/SR2, 2010)

I would like to request the accompanying **input data packages**, specifically for:

- **Test 2** — filling of floodplain depressions
- **Test 8A** — rainfall and point-source surface flow in an urban area (Cockenzie Street, Glasgow)
- **Test 8B** — surface flow from a surcharging sewer

so that I can benchmark my implementation against the published multi-model results.

Two questions, if I may:

1. Are the input data packages available for non-commercial research use, and is there a form or
   process I should follow?
2. **May the input data (or derived test fixtures) be redistributed** as part of an open-source
   repository, so that the benchmark is reproducible by others? If not, I will keep the inputs
   out of version control and publish only my results alongside the published reference values.

I am happy to share my benchmark results with you once complete.

With thanks,
<name>
<affiliation / project URL>

---

## Follow-up policy

**Hard decision date: end of week 6.** If there is no usable reply by then:

- Proceed with the fallback already scheduled for week 1 — digitise the Test 2 depression-level
  curves and the Test 8A point hydrographs from the figures in the public SC120002 PDF (verified
  downloadable, 5.3 MB). This gives M3 an actual number to gate on and removes the unbounded
  external dependency from both milestones.
- **M7 is then marked NOT ACHIEVED in `docs/validation/`, not quietly redefined** against a
  self-built São Paulo analogue. A benchmark you built yourself and passed is not a benchmark.

## What we already have without any reply

- **Test 2 needs no data at all.** Its DEM is analytically specified — a product of sinusoids with a
  1:1500 north–south and 1:3000 west–east gradient — so `py/climatesim/validate/ea_test2_gen.py`
  generates it in-repo, MIT-clean. Published final volumes to gate against: LISFLOOD-FP 97,162 m³;
  TUFLOW / JFLOW+ / SOBEK / InfoWorks 97,200; ISIS 2D GPU 97,204; ANUGA 97,223; MIKE FLOOD 97,252.
  **This is why Test 2 is scheduled before Test 8A.**
- **Test 8A's forcing is fully specified in the report text:** uniform rainfall peaking at 400 mm/h
  over a 3-minute base (t = 1→4 min, 20 mm total), plus a point source peaking at 5 m³/s at
  t ≈ 35–38 min over a 15-minute base; n = 0.02 on roads and pavements, 0.05 elsewhere; all
  boundaries closed; dry bed; run to t = 5 h. What we lack is the 0.5 m LiDAR DEM and the reference
  point time series.
