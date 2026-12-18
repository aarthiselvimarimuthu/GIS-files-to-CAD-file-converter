"""
Georeferencing grid for background maps.

Web map tiles (Esri, OSM, ...) are in Web Mercator (EPSG:3857); the drawing is
in the dataset's own CRS (state plane, UTM, WGS84, ...). The converter never
reprojects, so the browser needs a way to place tiles under the drawing.

This module samples pyproj transforms on two regular grids:
  forward  : data CRS  -> EPSG:3857   (which tiles are visible)
  inverse  : EPSG:3857 -> data CRS    (where each tile corner lands)
The browser interpolates bilinearly between the grid nodes, which is accurate
to well under a pixel for city/county sized areas.
"""

import math

MERC_MAX = 20037508.342789244
GRID_N = 33


def _transformers(crs_wkt):
    from pyproj import CRS, Transformer

    src = CRS.from_user_input(crs_wkt)
    fwd = Transformer.from_crs(src, CRS.from_epsg(3857), always_xy=True)
    inv = Transformer.from_crs(CRS.from_epsg(3857), src, always_xy=True)
    return fwd, inv


def _finite(*values):
    return all(v is not None and math.isfinite(v) for v in values)


def build_georef(crs_wkt, bounds, pad_factor=1.5):
    """Return the grids as plain lists for JSON, or raise ValueError."""
    if not crs_wkt:
        raise ValueError("The dataset has no coordinate system, so a background map can't be aligned.")
    minx, miny, maxx, maxy = bounds
    w = max(maxx - minx, 1e-9)
    h = max(maxy - miny, 1e-9)
    size = max(w, h)
    pad = size * pad_factor
    gx0, gy0, gx1, gy1 = minx - pad, miny - pad, maxx + pad, maxy + pad
    fwd, inv = _transformers(crs_wkt)

    # forward grid over the padded data extent
    xs = [gx0 + (gx1 - gx0) * i / (GRID_N - 1) for i in range(GRID_N)]
    ys = [gy0 + (gy1 - gy0) * j / (GRID_N - 1) for j in range(GRID_N)]
    fx, fy = [], []
    for y in ys:
        mx, my = fwd.transform(xs, [y] * GRID_N)
        fx.extend(float(v) for v in mx)
        fy.extend(float(v) for v in my)
    if not all(_finite(v) for v in fx + fy):
        # geographic data near the poles or an extent too large for one grid
        good = [(a, b) for a, b in zip(fx, fy) if _finite(a, b)]
        if len(good) < 4:
            raise ValueError("The coordinate system can't be transformed to Web Mercator.")
        fx = [a if _finite(a) else good[0][0] for a in fx]
        fy = [b if _finite(b) else good[0][1] for b in fy]

    # inverse grid over the mercator bbox of that area
    mx0, mx1 = max(min(fx), -MERC_MAX), min(max(fx), MERC_MAX)
    my0, my1 = max(min(fy), -MERC_MAX), min(max(fy), MERC_MAX)
    us = [mx0 + (mx1 - mx0) * i / (GRID_N - 1) for i in range(GRID_N)]
    vs = [my0 + (my1 - my0) * j / (GRID_N - 1) for j in range(GRID_N)]
    ix, iy = [], []
    for v in vs:
        dx, dy = inv.transform(us, [v] * GRID_N)
        ix.extend(float(a) for a in dx)
        iy.extend(float(b) for b in dy)

    # accuracy check: round trip at the data centre
    cx, cy = (minx + maxx) / 2, (miny + maxy) / 2
    mcx, mcy = fwd.transform(cx, cy)
    rx, ry = inv.transform(mcx, mcy)
    return {
        "n": GRID_N,
        "forward": {"x0": gx0, "y0": gy0, "x1": gx1, "y1": gy1, "mx": fx, "my": fy},
        "inverse": {"x0": mx0, "y0": my0, "x1": mx1, "y1": my1, "dx": ix, "dy": iy},
        "roundtrip_error": math.hypot(rx - cx, ry - cy),
    }
