"""
Apply manual edits to the converted DXF and export it to CAD / GIS formats.

Edits arrive from the browser as a *diff* against the converted DXF:

    {
      "deleted": ["2F", ...],                           # entity handles
      "updated": [{"h": "30", "type": "polyline", "layer": "ROAD",
                   "points": [[x, y], ...], "closed": true, "z": 12.0,
                   "attrs": {"Class": "Road"}}],
      "created": [{"id": "n1", "type": "polyline"|"point"|"hatch",
                   "layer": "ROAD", "points": [[x, y], ...], "closed": false,
                   "z": 0, "copy_from": "2F", "attrs": {...},
                   "rings": [[[x, y], ...], ...],            # hatch only
                   "hatch": {"pattern": "ANSI31", "scale": 1, "color": 3}}],
      "layers": {"ROAD": {"color": 1}}                     # ACI colours / new layers
    }

Formats
  DXF  R2000-R2018 natively with ezdxf; R12/R14 through ODA File Converter
  DWG  R12-R2018 through ODA File Converter (free, opendesign.com)
  DGN  MicroStation V7 through GDAL's ogr2ogr (QGIS / OSGeo4W / conda)
  GPKG / SHP (zip) / GeoJSON / KML through geopandas
"""

import glob
import math
import os
import shutil
import subprocess
import tempfile
import zipfile
from collections import OrderedDict

from ..conversion import XDATA_APP_NAME
from ..conversion.converter import add_single_xdata_value, clean_layer_name
from .preview import parse_xdata

NATIVE_DXF = ("R2000", "R2004", "R2007", "R2010", "R2013", "R2018")
ODA_VERSIONS = ("R12", "R14") + NATIVE_DXF

VERSION_LABELS = OrderedDict([
    ("R2018", "AutoCAD 2018 format (AutoCAD 2018 – 2026)"),
    ("R2013", "AutoCAD 2013 format (2013 – 2017)"),
    ("R2010", "AutoCAD 2010 format (2010 – 2012)"),
    ("R2007", "AutoCAD 2007 format (2007 – 2009)"),
    ("R2004", "AutoCAD 2004 format (2004 – 2006)"),
    ("R2000", "AutoCAD 2000 format (2000 – 2002)"),
    ("R14", "AutoCAD R14 (needs ODA)"),
    ("R12", "AutoCAD R12 (needs ODA)"),
])

FORMATS = OrderedDict([
    ("dxf", {"label": "AutoCAD DXF", "ext": ".dxf", "kind": "cad"}),
    ("dwg", {"label": "AutoCAD DWG", "ext": ".dwg", "kind": "cad"}),
    ("dgn", {"label": "MicroStation DGN (V7)", "ext": ".dgn", "kind": "cad"}),
    ("gpkg", {"label": "GeoPackage", "ext": ".gpkg", "kind": "gis"}),
    ("shp", {"label": "Shapefile (ZIP)", "ext": ".zip", "kind": "gis"}),
    ("geojson", {"label": "GeoJSON (WGS84)", "ext": ".geojson", "kind": "gis"}),
    ("kml", {"label": "Google Earth KML (WGS84)", "ext": ".kml", "kind": "gis"}),
])

HATCH_PATTERNS = ["SOLID", "ANSI31", "ANSI32", "ANSI37", "NET", "DOTS", "GRASS", "EARTH", "BRICK", "CROSS", "SQUARE"]


# ------------------------------------------------------------------
# external tools
# ------------------------------------------------------------------

def _first_existing(patterns):
    for pattern in patterns:
        hits = sorted(glob.glob(os.path.expanduser(pattern)), reverse=True)
        for hit in hits:
            if os.path.isfile(hit):
                return hit
    return None


def find_oda(configured=""):
    if configured and os.path.isfile(configured):
        return configured
    found = shutil.which("ODAFileConverter")
    if found:
        return found
    return _first_existing([
        r"C:\Program Files\ODA\ODAFileConverter*\ODAFileConverter.exe",
        r"C:\Program Files (x86)\ODA\ODAFileConverter*\ODAFileConverter.exe",
        "/usr/bin/ODAFileConverter",
        "/Applications/ODAFileConverter.app/Contents/MacOS/ODAFileConverter",
    ])


def find_ogr2ogr(configured=""):
    if configured and os.path.isfile(configured):
        return configured
    found = shutil.which("ogr2ogr")
    if found:
        return found
    return _first_existing([
        r"C:\Program Files\QGIS*\bin\ogr2ogr.exe",
        r"C:\OSGeo4W*\bin\ogr2ogr.exe",
        r"~\miniconda3\Library\bin\ogr2ogr.exe",
        r"~\anaconda3\Library\bin\ogr2ogr.exe",
        r"~\miniconda3\envs\*\Library\bin\ogr2ogr.exe",
        r"~\anaconda3\envs\*\Library\bin\ogr2ogr.exe",
        "/usr/local/bin/ogr2ogr",
    ])


def tools_status(config):
    oda = find_oda(config.get("ODA_FILE_CONVERTER", ""))
    ogr = find_ogr2ogr(config.get("OGR2OGR", ""))
    try:
        import geopandas  # noqa: F401
        gis_ok = True
    except ImportError:
        gis_ok = False
    return {
        "oda": oda, "ogr2ogr": ogr, "gis": gis_ok,
        "formats": {
            "dxf": True,
            "dwg": bool(oda),
            "dgn": bool(ogr) or gis_ok,
            "gpkg": gis_ok, "shp": gis_ok, "geojson": gis_ok, "kml": gis_ok,
        },
    }


def _oda_convert(src, dest, version, oda_path):
    import ezdxf
    from ezdxf.addons import odafc

    if not oda_path:
        raise RuntimeError(
            "DWG export needs the free ODA File Converter.\n"
            "Install it from https://www.opendesign.com/guestfiles/oda_file_converter "
            "and restart the app (or set ODA_FILE_CONVERTER to its .exe path)."
        )
    if os.name == "nt":
        ezdxf.options.set("odafc-addon", "win_exec_path", f'"{oda_path}"')
    else:
        ezdxf.options.set("odafc-addon", "unix_exec_path", oda_path)
    odafc.convert(src, dest, version=version, audit=True, replace=True)


# ------------------------------------------------------------------
# edits
# ------------------------------------------------------------------

def _ensure_layer(doc, name, color=None):
    name = clean_layer_name(name)
    if name in doc.layers:
        layer = doc.layers.get(name)
    else:
        layer = doc.layers.add(name)
    if color is not None:
        layer.color = int(color)
    return name


def _coerce(value, kind):
    if value is None or value == "":
        return None
    if kind == "real":
        try:
            return float(value)
        except (TypeError, ValueError):
            return str(value)
    if kind in ("int32", "bool/int16"):
        try:
            return int(float(value))
        except (TypeError, ValueError):
            return str(value)
    if kind == "string":
        return str(value)
    if kind is None and isinstance(value, str):
        text = value.strip()
        try:
            return int(text)
        except ValueError:
            try:
                return float(text)
            except ValueError:
                return value
    return value


def _set_attributes(entity, attrs, field_order, app=XDATA_APP_NAME):
    """Merge `attrs` into the entity's GIS_ATTRIBUTES XDATA (types kept)."""
    rows = []
    if entity.has_xdata(app):
        rows = parse_xdata(entity.get_xdata(app), field_order)
    current = OrderedDict((r["field"], (r["value"], r["type"] if r["type"] in ("real", "int32", "bool/int16", "string") else None)) for r in rows)
    for field, value in attrs.items():
        kind = current[field][1] if field in current else None
        current[field] = (_coerce(value, kind), kind)
    xdata = []
    for field, (value, _kind) in current.items():
        if value == "":
            value = None
        add_single_xdata_value(xdata, field, value)
    if xdata:
        entity.set_xdata(app, xdata)


def apply_edits(doc, diff, field_order, log=print):
    msp = doc.modelspace()
    db = doc.entitydb
    if XDATA_APP_NAME not in doc.appids:
        doc.appids.add(XDATA_APP_NAME)
    stats = {"deleted": 0, "updated": 0, "created": 0, "skipped": 0, "layers": 0}

    for name, props in (diff.get("layers") or {}).items():
        _ensure_layer(doc, name, (props or {}).get("color"))
        stats["layers"] += 1

    # read the attributes of copy sources first – a join/break deletes the original
    source_xdata = {}
    for new in diff.get("created") or []:
        handle = str(new.get("copy_from") or "")
        if handle and handle not in source_xdata:
            src = db.get(handle)
            if src is not None and src.is_alive and src.has_xdata(XDATA_APP_NAME):
                source_xdata[handle] = [(t.code, t.value) for t in src.get_xdata(XDATA_APP_NAME)]

    for handle in diff.get("deleted") or []:
        entity = db.get(str(handle))
        if entity is not None and entity.is_alive:
            msp.delete_entity(entity)
            stats["deleted"] += 1

    for upd in diff.get("updated") or []:
        entity = db.get(str(upd.get("h")))
        if entity is None or not entity.is_alive:
            stats["skipped"] += 1
            continue
        kind = entity.dxftype()
        if upd.get("layer"):
            entity.dxf.layer = _ensure_layer(doc, upd["layer"])
        if kind == "LWPOLYLINE":
            if upd.get("points"):
                entity.set_points([(float(x), float(y)) for x, y in upd["points"]], format="xy")
            if "closed" in upd:
                entity.closed = bool(upd["closed"])
            if upd.get("z") is not None:
                entity.dxf.elevation = float(upd["z"])
        elif kind == "POINT":
            loc = entity.dxf.location
            x, y = (upd["points"][0] if upd.get("points") else (loc.x, loc.y))
            z = float(upd["z"]) if upd.get("z") is not None else loc.z
            entity.dxf.location = (float(x), float(y), z)
        elif upd.get("points") or "closed" in upd:
            stats["skipped"] += 1
            continue
        if upd.get("attrs"):
            _set_attributes(entity, upd["attrs"], field_order)
        stats["updated"] += 1

    for new in diff.get("created") or []:
        layer = _ensure_layer(doc, new.get("layer") or "0")
        kind = new.get("type")
        if kind == "path":          # accept the browser's internal name too
            kind = "polyline"
        z = float(new.get("z") or 0.0)
        entity = None
        if kind == "polyline" and len(new.get("points") or []) >= 2:
            entity = msp.add_lwpolyline([(float(x), float(y)) for x, y in new["points"]],
                                        close=bool(new.get("closed")), dxfattribs={"layer": layer})
            entity.dxf.elevation = z
        elif kind == "point" and new.get("points"):
            x, y = new["points"][0]
            entity = msp.add_point((float(x), float(y), z), dxfattribs={"layer": layer})
        elif kind == "hatch" and new.get("rings"):
            spec = new.get("hatch") or {}
            color = int(spec.get("color") or 256)
            entity = msp.add_hatch(color=color, dxfattribs={"layer": layer})
            for ring in new["rings"]:
                if len(ring) >= 3:
                    entity.paths.add_polyline_path([(float(x), float(y)) for x, y in ring], is_closed=True)
            pattern = (spec.get("pattern") or "SOLID").upper()
            if pattern == "SOLID":
                entity.set_solid_fill(color=color)
            else:
                entity.set_pattern_fill(pattern, color=color, scale=float(spec.get("scale") or 1.0),
                                        angle=float(spec.get("angle") or 0.0))
            entity.dxf.elevation = (0, 0, z)
        if entity is None:
            stats["skipped"] += 1
            continue
        tags = source_xdata.get(str(new.get("copy_from") or ""))
        if tags:
            entity.set_xdata(XDATA_APP_NAME, tags)
        if new.get("attrs"):
            _set_attributes(entity, new["attrs"], field_order)
        stats["created"] += 1
    return stats


def add_elevation_labels(doc, layers, height, decimals=2, skip_zero=True):
    """TEXT label with the elevation at the middle of every contour polyline."""
    from ezdxf.enums import TextEntityAlignment

    msp = doc.modelspace()
    wanted = {l.lower() for l in layers} if layers else None
    count = 0
    for entity in list(msp.query("LWPOLYLINE")):
        layer = entity.dxf.layer
        if wanted is not None and layer.lower() not in wanted:
            continue
        z = entity.dxf.get("elevation", 0.0)
        if skip_zero and abs(z) < 1e-12:
            continue
        pts = entity.get_points("xy")
        if len(pts) < 2:
            continue
        seg = [math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]
        total = sum(seg)
        if total <= height * 2:
            continue
        half, run, i = total / 2, 0.0, 0
        while i < len(seg) - 1 and run + seg[i] < half:
            run += seg[i]
            i += 1
        t = (half - run) / seg[i] if seg[i] else 0
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        x, y = x0 + (x1 - x0) * t, y0 + (y1 - y0) * t
        angle = math.degrees(math.atan2(y1 - y0, x1 - x0))
        if angle > 90 or angle <= -90:
            angle += 180
        label_layer = _ensure_layer(doc, f"{layer}-LABEL")
        text = msp.add_text(f"{z:.{decimals}f}", height=height, rotation=angle, dxfattribs={"layer": label_layer})
        text.set_placement((x, y, z), align=TextEntityAlignment.MIDDLE_CENTER)
        count += 1
    return count


# ------------------------------------------------------------------
# DXF -> GIS frames
# ------------------------------------------------------------------

def _entity_geometries(entity):
    from shapely.geometry import LineString, Point, Polygon

    kind = entity.dxftype()
    if kind == "LWPOLYLINE":
        pts = [tuple(p) for p in entity.get_points("xy")]
        if entity.closed and len(pts) >= 3:
            return [Polygon(pts)], entity.dxf.get("elevation", 0.0)
        if len(pts) >= 2:
            return [LineString(pts)], entity.dxf.get("elevation", 0.0)
    elif kind == "POINT":
        loc = entity.dxf.location
        return [Point(loc.x, loc.y)], loc.z
    elif kind == "HATCH":
        from ezdxf import path as ezpath

        rings = [[(v.x, v.y) for v in p.flattening(0.01)] for p in ezpath.from_hatch(entity)]
        rings = [r for r in rings if len(r) >= 3]
        if rings:
            return [Polygon(rings[0], rings[1:])], 0.0
    elif kind == "TEXT":
        ins = entity.dxf.insert
        return [Point(ins.x, ins.y)], ins.z
    return [], 0.0


def doc_to_frames(doc, field_order, crs_wkt):
    """One GeoDataFrame per DXF layer with all XDATA attributes as columns."""
    import geopandas as gpd

    by_layer = OrderedDict()
    for entity in doc.modelspace():
        geoms, z = _entity_geometries(entity)
        if not geoms:
            continue
        attrs = OrderedDict()
        if entity.has_xdata(XDATA_APP_NAME):
            for row in parse_xdata(entity.get_xdata(XDATA_APP_NAME), field_order):
                field = row["field"]
                if field.lower() == "fid":          # reserved by GeoPackage / OGR
                    field = "src_fid"
                attrs[field] = None if row["value"] == "" else row["value"]
        attrs["dxf_layer"] = entity.dxf.layer
        attrs["dxf_type"] = entity.dxftype()
        attrs["dxf_elev"] = float(z or 0.0)
        if entity.dxftype() == "TEXT":
            attrs["text"] = entity.dxf.get("text", "")
        for geom in geoms:
            row = dict(attrs)
            row["geometry"] = geom
            by_layer.setdefault(entity.dxf.layer, []).append(row)
    frames = OrderedDict()
    for layer, rows in by_layer.items():
        frames[layer] = gpd.GeoDataFrame(rows, geometry="geometry", crs=crs_wkt or None)
    return frames


def _safe(name):
    keep = "".join(c if (c.isalnum() or c in "-_") else "_" for c in name)
    return keep.strip("_") or "layer"


# ------------------------------------------------------------------
# export
# ------------------------------------------------------------------

def run_export(src_dxf, out_dir, base_name, fmt, version, diff, options, field_order, crs_wkt, tools, log=print):
    import ezdxf

    fmt = fmt.lower()
    if fmt not in FORMATS:
        raise ValueError(f"Unknown format {fmt}")
    os.makedirs(out_dir, exist_ok=True)
    warnings = []

    log("Reading the converted DXF…")
    doc = ezdxf.readfile(src_dxf)
    if diff and any(diff.get(k) for k in ("deleted", "updated", "created", "layers")):
        stats = apply_edits(doc, diff, field_order, log)
        log(f"Edits applied: {stats['updated']} modified, {stats['created']} created, "
            f"{stats['deleted']} deleted, {stats['layers']} layer change(s)")
        if stats["skipped"]:
            warnings.append(f"{stats['skipped']} edit(s) could not be applied (unsupported entity type).")
    else:
        log("No manual edits – exporting the converted drawing as it is.")

    labels = options.get("labels") or {}
    if labels.get("enabled"):
        n = add_elevation_labels(doc, labels.get("layers") or [], float(labels.get("height") or 1.0),
                                 int(labels.get("decimals") or 0), labels.get("skip_zero", True))
        log(f"Elevation labels added: {n}")

    name = base_name + FORMATS[fmt]["ext"]
    out_path = os.path.join(out_dir, name)
    files = [name]

    if fmt == "dxf":
        if version in NATIVE_DXF:
            doc.dxfversion = version
            doc.saveas(out_path)
        elif version in ODA_VERSIONS:
            with tempfile.TemporaryDirectory() as tmp:
                src = os.path.join(tmp, "src.dxf")
                doc.saveas(src)
                log(f"Converting to DXF {version} with ODA File Converter…")
                _oda_convert(src, out_path, version, tools.get("oda"))
        else:
            raise ValueError(f"Unsupported DXF version {version}")
        log(f"DXF {version} written.")

    elif fmt == "dwg":
        if version not in ODA_VERSIONS:
            raise ValueError(f"Unsupported DWG version {version}")
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "src.dxf")
            doc.dxfversion = "R2018"
            doc.saveas(src)
            log(f"Converting to DWG {version} with ODA File Converter…")
            _oda_convert(src, out_path, version, tools.get("oda"))
        log(f"DWG {version} written.")

    elif fmt == "dgn":
        files += _export_dgn(doc, out_dir, base_name, field_order, crs_wkt, tools, log, warnings)

    else:
        frames = doc_to_frames(doc, field_order, crs_wkt)
        if not frames:
            raise ValueError("Nothing to export – the drawing is empty.")
        if fmt in ("geojson", "kml") and not crs_wkt:
            raise ValueError(f"{FORMATS[fmt]['label']} needs WGS84; the dataset has no CRS to reproject from.")
        if fmt == "gpkg":
            for layer, frame in frames.items():
                frame.to_file(out_path, driver="GPKG", layer=_safe(layer))
            log(f"GeoPackage written with {len(frames)} layer(s).")
        elif fmt == "shp":
            with tempfile.TemporaryDirectory() as tmp:
                written = 0
                for layer, frame in frames.items():
                    kinds = [g.geom_type for g in frame.geometry]
                    for gtype in sorted(set(kinds)):
                        part = frame[[k == gtype for k in kinds]]
                        stem = _safe(f"{layer}_{gtype}")
                        part.to_file(os.path.join(tmp, stem + ".shp"), driver="ESRI Shapefile")
                        written += 1
                with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as archive:
                    for entry in sorted(os.listdir(tmp)):
                        archive.write(os.path.join(tmp, entry), entry)
            log(f"Shapefile ZIP written with {written} shapefile(s).")
            warnings.append("Shapefile field names are limited to 10 characters; longer names are shortened.")
        else:
            import pandas as pd
            import geopandas as gpd

            merged = gpd.GeoDataFrame(pd.concat(list(frames.values()), ignore_index=True), crs=crs_wkt)
            merged = merged.to_crs(4326)
            driver = "GeoJSON" if fmt == "geojson" else "KML"
            merged.to_file(out_path, driver=driver)
            log(f"{FORMATS[fmt]['label']} written ({len(merged)} features, reprojected to WGS84).")

    sizes = {f: os.path.getsize(os.path.join(out_dir, f)) for f in files if os.path.exists(os.path.join(out_dir, f))}
    return {"files": [{"name": f, "size": sizes.get(f, 0)} for f in files], "warnings": warnings}


def _export_dgn(doc, out_dir, base_name, field_order, crs_wkt, tools, log, warnings):
    """MicroStation V7 DGN: one element layer; DXF layers become DGN levels 1-63."""
    import geopandas as gpd
    import pandas as pd

    frames = doc_to_frames(doc, field_order, crs_wkt)
    if not frames:
        raise ValueError("Nothing to export – the drawing is empty.")
    layer_names = list(frames.keys())
    level_of = {name: (i % 63) + 1 for i, name in enumerate(layer_names)}
    if len(layer_names) > 63:
        warnings.append("DGN V7 has 63 levels; layers beyond that share levels (see the level table).")
    colors = {}
    for name in layer_names:
        try:
            colors[name] = int(abs(doc.layers.get(name).color)) % 256
        except Exception:
            colors[name] = 7
    parts = []
    for name, frame in frames.items():
        n = len(frame)
        texts = list(frame["text"]) if "text" in frame.columns else [None] * n
        part = gpd.GeoDataFrame({"Level": [level_of[name]] * n, "ColorIndex": [colors[name]] * n, "Text": texts},
                                geometry=list(frame.geometry), crs=crs_wkt or None)
        parts.append(part)
    elements = gpd.GeoDataFrame(pd.concat(parts, ignore_index=True), crs=parts[0].crs)
    out_path = os.path.join(out_dir, base_name + ".dgn")
    table_name = base_name + "_levels.csv"
    with open(os.path.join(out_dir, table_name), "w", encoding="utf-8") as handle:
        handle.write("level,dxf_layer,color_index,elements\n")
        for name in layer_names:
            handle.write(f'{level_of[name]},"{name}",{colors[name]},{len(frames[name])}\n')

    ogr = tools.get("ogr2ogr")
    if ogr:
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "elements.gpkg")
            elements.to_file(src, driver="GPKG", layer="elements")
            env = dict(os.environ)
            share = os.path.normpath(os.path.join(os.path.dirname(ogr), "..", "share", "gdal"))
            args = [ogr, "-f", "DGN", out_path, src, "elements"]
            seed = os.path.join(share, "seed_2d.dgn")
            if os.path.isdir(share):
                env.setdefault("GDAL_DATA", share)
            if os.path.exists(seed):
                args[3:3] = ["-dsco", f"SEED={seed}"]
            if os.path.exists(out_path):
                os.remove(out_path)
            log(f"Writing DGN V7 with {os.path.basename(ogr)}…")
            result = subprocess.run(args, capture_output=True, text=True, env=env, timeout=600,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if result.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError("ogr2ogr could not write the DGN:\n" + (result.stderr or result.stdout)[-1500:])
        log(f"DGN V7 written: {len(elements)} elements on {len(layer_names)} level(s).")
    else:
        # geometry-only fallback through the GDAL bundled with geopandas/pyogrio
        log("ogr2ogr not found – writing DGN with the bundled GDAL (all elements on one level).")
        elements[["geometry"]].to_file(out_path, driver="DGN")
        warnings.append("Install QGIS (or set OGR2OGR) to keep DXF layers as separate DGN levels and colours.")
    warnings.append("DGN V7 cannot store attributes; they are kept in the other export formats.")
    return [table_name]
