# Data attribution and licensing

The code in this repository is MIT. The data it consumes is not. Every bundle carries a
`provenance.json` listing each source it used, with the fetch time, checksum and licence; the
strings below are reproduced verbatim in that file and in the application's provenance panel.

**A CI job enforces this.** `pip-licenses` and `license-checker` run against an allow-list, and any
GPL-licensed tool is invoked as a containerised subprocess — file in, file out — never linked,
never imported, never vendored.

## Elevation

**Copernicus DEM GLO-30** — attribution is mandatory and must appear verbatim:

> © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by
> the European Union and ESA; all rights reserved

**ANADEM** — *A Digital Terrain Model for South America*, Laipelt et al., *Remote Sensing* 2024,
16(13), 2321. Distributed via SNIRH (Agência Nacional de Águas). Cite the paper.

**GEDTM30** — Global Ensemble Digital Terrain Model 30 m, OpenGeoHub / OpenLandMap.
**CC-BY-4.0.** DOI 10.5281/zenodo.14900181.

**GeoSampa (MDT/MDS, and all vector layers)** — Prefeitura Municipal de São Paulo.
⚠️ **Reuse terms unresolved.** Metadata states access is `semRestricoes` but that use is "governed
by formal licensing terms" which are not named. Until answered (see `tools/geosampa-questions.md`):
**no GeoSampa-derived data is committed to this repository or published in any bundle.** Local use
only.

## Land cover, soil, hydrology

- **ESA WorldCover v200 (2021)** — © ESA / VITO / Brockmann Consult / CS. **CC BY 4.0.**
- **GHSL GHS-BUILT-S R2023A** — European Commission Joint Research Centre.
  DOI 10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA.
- **GCN250** — Jaafar, Ahmad & El Beyrouthy (2019), *Scientific Data*. **CC-BY.**
  DOI 10.6084/m9.figshare.7756202.
- **HYSOGs250m** — ORNL DAAC, DOI 10.3334/ORNLDAAC/1566.
- **Overture Maps** buildings — **ODbL**. Share-alike applies to derived *databases*; keep derived
  building layers separable and attributed.
- **São Paulo IDF** — Martinez & Magni (1999), Convênio DAEE-USP; gauge IAG-USP / DAEE E3-035 /
  ANA 02346059, record 1931–1994.

## Explicitly refused, and why

| Source | Reason |
|---|---|
| **FABDEM** | CC BY-NC-SA 4.0 — non-commercial **and** share-alike. Share-alike infects every derivative, including bundles we would publish. |
| **Mapbox Terrain-RGB / Terrain-DEM** | Assume extracting elevation for *physics* rather than rendering is not permitted until a legal review says otherwise. Terrarium (`s3://elevation-tiles-prod`) is used instead, and only for the 2D companion map. |
| **`pysheds`** | GPL-3.0 despite the general impression otherwise. Importing it would obligate this entire project. We implement Priority-Flood ourselves. |
| **`whitebox-workflows`** | Freeware, not open source. `whitebox-tools` is marked legacy. |
| **OpenTopography as a default path** | The free tier is 50 calls per 24 h for non-academic use — exhausted almost immediately at any real usage. Dev feature flag only. |

## GPL tools kept at arm's length

**SFINCS** (GPL-3.0), **LISFLOOD-FP** (GPL-3.0) and **ANUGA** (GPL-2.0+) are used for
model-to-model cross-checks. They run as containerised offline subprocesses reading and writing
files. They are never imported, linked or vendored, so this project remains MIT.
