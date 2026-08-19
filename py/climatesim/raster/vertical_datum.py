"""The vertical-datum registry — and it RAISES on anything it does not know.

A wrong vertical datum is a constant offset, which the datum-relative z layer makes hydraulically
harmless — but "harmless so ignore it" is how a manifest field silently becomes fiction. So every
source must be registered here explicitly, with its confidence stated, before a bundle can be
written from it (ADR 0009: ANADEM being SIRGAS 2000 rather than WGS 84 is exactly this class of
metadata-correctness issue).
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class VerticalDatum:
    epsg: int
    #: 'verified' | 'offset-applied' | 'unresolved' — the manifest enum.
    confidence: str
    note: str


_REGISTRY: dict[str, VerticalDatum] = {
    "anadem": VerticalDatum(
        epsg=3855,
        confidence="unresolved",
        note=(
            "EGM2008 assumed from the Copernicus GLO-30 lineage (Laipelt et al. 2024); "
            "not yet verified against product documentation."
        ),
    ),
    "gedtm30": VerticalDatum(
        epsg=3855,
        confidence="verified",
        note="The distribution filename itself declares epsg.4326.3855.",
    ),
    "synthetic": VerticalDatum(
        epsg=3855,
        confidence="unresolved",
        note="Synthetic terrain; the datum is notional.",
    ),
}


def lookup(source_key: str) -> VerticalDatum:
    try:
        return _REGISTRY[source_key]
    except KeyError:
        raise KeyError(
            f"no vertical datum registered for source {source_key!r}. Register it in "
            "climatesim/raster/vertical_datum.py with its confidence stated — do not guess "
            "and do not default."
        ) from None
