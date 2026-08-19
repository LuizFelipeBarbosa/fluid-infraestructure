"""Reachability probes for every data source on the critical path.

This exists because "the dataset is available" is a claim with a shelf life. During planning,
Copernicus GLO-30, ANADEM and ESA WorldCover all answered range requests without a key, while the
entire GEDTM30 30 m bucket returned HTTP 500 and GeoSampa's LiDAR endpoint returned a WAF block
page. Those facts drove ADR 0009 and ADR 0010, and they will drift.

Run `csim probe` before blaming your own code for a missing layer.

The probes deliberately use HTTP range requests rather than downloading anything: a 206 with the
right magic bytes proves both that the object exists and that it supports the windowed reads the
whole pipeline depends on. An endpoint that 200s with an HTML error page — GeoSampa's failure mode —
is caught by checking the magic bytes rather than the status code.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

import httpx

# Little-endian classic TIFF (II*\0) and BigTIFF (II+\0). Both are valid COGs.
_TIFF_MAGIC = (b"II\x2a\x00", b"II\x2b\x00", b"MM\x00\x2a", b"MM\x00\x2b")
_PNG_MAGIC = (b"\x89PNG",)
# LAS/LAZ public header block signature.
_LAS_MAGIC = (b"LASF",)


class Expect(str, Enum):
    TIFF = "tiff"
    PNG = "png"
    JSON = "json"
    LAS = "las"
    ANY = "any"


@dataclass(frozen=True)
class Probe:
    key: str
    what: str
    url: str
    expect: Expect = Expect.TIFF
    #: Set when a source is known to be unavailable, so a red row is expected rather than alarming.
    known_broken: str | None = None


@dataclass(frozen=True)
class ProbeResult:
    probe: Probe
    ok: bool
    status: int | None
    detail: str


#: Ordered as the DEM resolver prefers them (ADR 0009), then everything else.
PROBES: tuple[Probe, ...] = (
    Probe(
        "anadem",
        "ANADEM 30 m bare-earth DTM, South America (tile 23K = Sao Paulo)",
        "https://metadados.snirh.gov.br/files/anadem_v1_tiles/anadem_v1_23K.tif",
    ),
    Probe(
        "gedtm30-30m",
        "GEDTM30 30 m bare-earth DTM, global (CC-BY-4.0)",
        "https://s3.opengeohub.org/global/dtm/v1.2/"
        "gedtm_rf_m_30m_s_20060101_20151231_go_epsg.4326.3855_v1.2.tif",
        # Was known_broken (whole bucket HTTP 500, 2026-07-25). Re-probed live 2026-07-28 and
        # again 2026-08-18 — ADR 0009's revisit trigger has fired; the resolver uses it as the
        # global fallback (plan-revision-1.md, decision 4).
    ),
    Probe(
        "gedtm30-120m",
        "GEDTM30 120 m bare-earth DTM via Zenodo (BigTIFF, 19.3 GB, range-readable)",
        "https://zenodo.org/api/records/15689805/files/"
        "gedtm_rf_m_120m_s_20060101_20151231_go_epsg.4326.3855_v20250611.tif/content",
    ),
    Probe(
        "copernicus-glo30",
        "Copernicus GLO-30 (DSM! see ADR 0009) — Sao Paulo tile",
        "https://copernicus-dem-30m.s3.amazonaws.com/"
        "Copernicus_DSM_COG_10_S24_00_W047_00_DEM/Copernicus_DSM_COG_10_S24_00_W047_00_DEM.tif",
    ),
    Probe(
        "worldcover",
        "ESA WorldCover v200 10 m land cover (CC-BY-4.0)",
        "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/"
        "ESA_WorldCover_10m_2021_v200_S24W048_Map.tif",
    ),
    Probe(
        "geosampa-wfs",
        "GeoSampa WFS — flood-hazard reference, drainage, LiDAR tile index",
        "http://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs"
        "?service=WFS&version=2.0.0&request=GetFeature"
        "&typeNames=geoportal:reservatorio_amortecimento&count=1&outputFormat=application/json",
        expect=Expect.JSON,
    ),
    Probe(
        "geosampa-lidar",
        "GeoSampa MDT LiDAR download (ASPX)",
        "http://download.geosampa.prefeitura.sp.gov.br/PaginasPublicas/downloadArquivo.aspx"
        "?orig=DownloadMDTLAZ&arq=MDT_2017%5C2342-363.laz&arqTipo=LAZ",
        # Expect LAS, not ANY. The WAF answers 200 with an HTML block page, so a status-code check
        # would report this source as healthy — the exact false positive this probe exists to catch.
        expect=Expect.LAS,
        known_broken="PRODAM WAF returns an HTML block page; ADR 0010 — manual mirror only",
    ),
)


def run_probe(probe: Probe, client: httpx.Client) -> ProbeResult:
    try:
        response = client.get(probe.url, headers={"Range": "bytes=0-1023"})
    except httpx.HTTPError as exc:
        return ProbeResult(probe, False, None, f"{type(exc).__name__}: {exc}")

    body = response.content
    status = response.status_code

    if status not in (200, 206):
        return ProbeResult(probe, False, status, _describe_error_body(body))

    # A 200 is not success on its own — GeoSampa's WAF and several S3 fronts return HTML or XML
    # error documents with a 200 or a 500. Check what actually arrived.
    match probe.expect:
        case Expect.TIFF:
            ok = body.startswith(_TIFF_MAGIC)
            detail = "TIFF" if ok else f"not a TIFF: {_describe_error_body(body)}"
        case Expect.PNG:
            ok = body.startswith(_PNG_MAGIC)
            detail = "PNG" if ok else f"not a PNG: {_describe_error_body(body)}"
        case Expect.JSON:
            ok = body.lstrip()[:1] in (b"{", b"[")
            detail = "JSON" if ok else f"not JSON: {_describe_error_body(body)}"
        case Expect.LAS:
            ok = body.startswith(_LAS_MAGIC)
            detail = "LAS/LAZ" if ok else f"not LAZ: {_describe_error_body(body)}"
        case _:
            ok = True
            detail = f"{len(body)} B"

    if ok and status == 200 and probe.expect is not Expect.JSON:
        # Range was ignored. Everything downstream does windowed COG reads, so this matters.
        detail += " (range ignored — windowed reads may fetch whole objects)"

    return ProbeResult(probe, ok, status, detail)


def run_all(timeout: float = 45.0) -> list[ProbeResult]:
    with httpx.Client(timeout=timeout, follow_redirects=True) as client:
        return [run_probe(p, client) for p in PROBES]


def _describe_error_body(body: bytes) -> str:
    text = body[:400].decode("utf-8", errors="replace").strip()
    lowered = text.lower()
    if "requisicao bloqueada" in lowered or "requisição bloqueada" in lowered:
        return "PRODAM WAF block page"
    if lowered.startswith("<?xml") or lowered.startswith("<error"):
        return " ".join(text.split())[:160]
    if lowered.startswith("<!doctype") or lowered.startswith("<html"):
        return "HTML page (not data)"
    return " ".join(text.split())[:160] or "(empty)"
