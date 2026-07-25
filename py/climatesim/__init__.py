"""climatesim — turn any region on Earth into a simulation-ready terrain bundle.

The browser half of this project owns the physics; this half owns everything that has to be true
*before* the physics can be trusted: the right datum, a metric grid, bare-earth terrain, categorical
rasters resampled without inventing classes, and a manifest that records exactly where each number
came from.
"""

__version__ = "0.0.1"
