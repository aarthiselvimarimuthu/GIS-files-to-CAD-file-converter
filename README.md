<div align="center">

# GIS to CAD File Converter

**Convert GIS data to CAD, correct it like in AutoCAD or MicroStation, and export to DXF, DWG, DGN or back to GIS.**

![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![Flask](https://img.shields.io/badge/Flask-3.x-000000?logo=flask&logoColor=white)
![GeoPandas](https://img.shields.io/badge/GeoPandas-139C5A?logo=pandas&logoColor=white)
![ezdxf](https://img.shields.io/badge/ezdxf-DXF%20R2000--R2018-39FF88)
![Export](https://img.shields.io/badge/export-DXF%20·%20DWG%20·%20DGN%20·%20GPKG%20·%20SHP%20·%20KML-555)

![Editing: contours re-classified into major / minor layers](docs/editing-classify.png)

</div>

---

## What it does

1. **Upload** Shapefile, GeoPackage, GeoJSON or ZIP data (drag and drop files or whole folders).
2. **Convert** to DXF with the existing converter engine (`converter.py`). Coordinates are kept, elevation is applied and every attribute is stored as XDATA.
3. **Correct** misclassifications and geometry with CAD editing tools. Every step can be undone and redone.
4. **Check** the result over a background map (Esri satellite, OpenStreetMap and others) or side by side with the source.
5. **Export** to DXF or DWG (AutoCAD 2000 to 2018 formats, plus R12/R14 through ODA), MicroStation DGN V7, or back to GeoPackage, Shapefile, GeoJSON or KML.

---

## Features

### Conversion
- Shapefile (with `.shx .dbf .prj .cpg`), GeoPackage (all layers), GeoJSON and ZIP, including dropped folders.
- Missing shapefile parts are flagged. Dropping a forgotten `.prj` later attaches it and the data is read again.
- Live progress, stage and log. *Convert all* processes every dataset.
- Warnings before conversion: missing CRS, geographic coordinates, mixed CRS between layers, empty geometries.

### Editing (AutoCAD / MicroStation style)
| Group | Tools |
|---|---|
| **Undo** | Undo / Redo (Ctrl+Z / Ctrl+Y) for every edit, plus a History panel where clicking a step goes back to it |
| **Select** | Click, Shift+click, window (drag →), crossing (drag ←), Select all, Same layer |
| **Modify** | Move, Copy (base point → second point, or typed `@dx,dy`), Erase, Join, Break, Close/Open, Reverse, Simplify |
| **Vertex** | Drag grips to move vertices, Add vertex, Delete vertex |
| **Draw** | Polyline, Point, Hatch (SOLID, ANSI31, ANSI37, NET, DOTS, GRASS, EARTH, BRICK and more) on a chosen current layer |
| **Classification** | Change layer, Elevation, Attribute, and **Classify**: by attribute value (one layer per value) or contours split into major and minor layers by elevation interval |
| **Drafting** | Snap to vertices (F3), Ortho (F8), Measure distance, perimeter and area |
| **Layers** | Show/hide, isolate, zoom to layer, set the DXF colour (AutoCAD Color Index), set the current layer |

- Edits are **saved automatically** and restored after a page reload or server restart.
- Objects keep their GIS attributes when moved, re-layered, joined or broken.
- The status bar shows the edit count, and the DXF view shows ✎ EDITED.

### View
- **Background maps:** Esri World Imagery (satellite), Esri Imagery with labels, Esri Streets, Esri Topographic, OpenStreetMap, OpenTopoMap, and CARTO Dark and Light. Opacity is adjustable.
  The drawing stays in its own CRS; tiles are aligned through a pyproj georeferencing grid (state plane, UTM, WGS84 and so on). An internet connection is required.
- **Dark and light** interface themes. In the light theme, AutoCAD colour 7 is drawn black, as in AutoCAD.
- Input, DXF and Split views with synced zoom. Grid, polygon fill, layer tint, zoom window, zoom extents.

### Export
| Format | Versions | Needs |
|---|---|---|
| **DXF** | AutoCAD 2018 format (opens in AutoCAD 2018–2026), 2013, 2010, 2007, 2004, 2000 | nothing extra |
| **DXF R12 / R14** | old releases | free [ODA File Converter](https://www.opendesign.com/guestfiles/oda_file_converter) |
| **DWG** | R12 – 2018 format | free [ODA File Converter](https://www.opendesign.com/guestfiles/oda_file_converter) |
| **DGN** | MicroStation V7. DXF layers become levels, and a level table CSV is included | best with QGIS / OSGeo4W `ogr2ogr`; a basic single-level DGN works without it |
| **GeoPackage / Shapefile (ZIP)** | corrected data back to GIS, all attributes | nothing extra |
| **GeoJSON / KML** | reprojected to WGS84 | nothing extra |

Optional when exporting to DXF or DWG: **elevation labels** placed on contours, written as TEXT on `<layer>-LABEL` layers.

> AutoCAD saves only a few file formats: the **2018 format** is used by AutoCAD 2018 to 2026, so there is no separate "2019", "2020" or "2025" format. For **DGN V8**, open the exported DWG/DXF in MicroStation and save it as V8.

---

## Screenshots

| Drawing tools with snap | Light theme |
|---|---|
| ![Drawing a polyline](docs/drawing-tools.png) | ![Light theme](docs/light-theme.png) |

| Export dialog |
|---|
| ![Export dialog](docs/export-dialog.png) |

---

## Installation

```bat
git clone https://github.com/<your-user>/gis-to-cad-converter.git
cd gis-to-cad-converter
start_windows.bat
```

On the first run `start_windows.bat` creates a virtual environment, installs `requirements.txt` and opens <http://127.0.0.1:5000>.

Manual setup (any OS):

```bash
python -m venv .venv
.venv\Scripts\activate        # Windows   (macOS / Linux: source .venv/bin/activate)
pip install -r requirements.txt
python run.py                 # --port 8080 · --host 0.0.0.0 · --no-browser
```

**Optional tools** (detected automatically; restart the app after installing):
- **ODA File Converter:** DWG export and DXF R12/R14. Or set `ODA_FILE_CONVERTER=C:\path\ODAFileConverter.exe`.
- **QGIS / OSGeo4W** (`ogr2ogr`): DGN with one level per layer. Or set `OGR2OGR=C:\path\ogr2ogr.exe`.

The *Export* ribbon tab shows which tools were found.

---

## Using it

1. **Home → Upload** (or drag files in). Check the input view and *Properties* (CRS, fields, warnings).
2. Choose the elevation field and DXF version, then press **Convert** (Ctrl+Enter).
3. **Edit** tab: select objects and fix them. Re-classify with *Classify* or *Change layer*, correct geometry with grips, vertex tools, Join and Break, and add hatches or new lines.
4. **View** tab: switch on a background map to check positions, or change the theme.
5. **Export** tab: pick DXF, DWG, DGN or a GIS format and a version. **Download DXF** (Ctrl+S) also includes your edits.

### Mouse and keyboard
| Action | Input |
|---|---|
| Zoom | Wheel at the cursor, `+` / `−` |
| Pan | Middle-drag or right-drag |
| Zoom extents | Double middle-click, `ZE` |
| Select | Click · Shift+click · drag → window · drag ← crossing |
| Move a vertex | Drag a grip of a selected object |
| Finish / cancel a tool | Enter or right-click / Esc |
| Undo · Redo | Ctrl+Z · Ctrl+Y |
| Erase · Select all | Delete · Ctrl+A |
| Snap · Ortho · Grid | F3 · F8 · F7 |
| Export dialog | Ctrl+Shift+S |
| Input · DXF · Split | `1` · `2` · `3` |

### Command line (AutoCAD aliases)
Start typing anywhere; `Tab` completes and Enter on an empty line repeats the last command. While a tool is running, type `x,y` or `@dx,dy` to enter a point.

`UNDO (U)` · `REDO` · `ERASE (E)` · `MOVE (M)` · `COPY (CO)` · `JOIN (J) [fuzz]` · `BREAK (BR)` · `CLOSEOPEN` · `REVERSE` · `SIMPLIFY [tol]` · `VADD` · `VDEL` · `PLINE (PL)` · `POINT (PO)` · `HATCH (H)` · `MEASURE (DI)` · `CHLAYER [name]` · `CLAYER name` · `SETZ z` · `ATTR field=value` · `CLASSIFY` · `SELECTALL` · `SELLAYER` · `EXPORT [dxf|dwg|dgn|gpkg|shp|geojson|kml]` · `BASEMAP [id|off]` · `THEME [dark|light]` · `SNAP` · `ORTHO` · `ZOOM` · `LAYON` / `LAYOFF` / `LAYISO` · `HELP`

---

## How it works

```
Upload ─► read_gis_file()  (converter.py)         ─► input preview, CRS, fields
Convert ─► convert_gis_to_dxf()  (converter.py)   ─► DXF, read back with ezdxf ─► DXF preview
Edit ─► browser keeps every change as an undoable command
        └─ saved as a diff against the DXF (handles) ─► edits.json
Export ─► ezdxf applies the diff to the DXF (attributes kept, new layers + colours, hatches, labels)
          ├─ DXF   ezdxf (R2000–R2018) · ODA File Converter (R12/R14)
          ├─ DWG   ODA File Converter
          ├─ DGN   ogr2ogr (levels) or bundled GDAL
          └─ GIS   geopandas (GPKG, SHP, GeoJSON, KML)
Basemap ─► pyproj grid (dataset CRS ↔ Web Mercator) ─► browser places Esri / OSM tiles under the drawing
```

The conversion engine `webapp/conversion/converter.py` is used unchanged.

## Project structure

```
gis-to-cad-converter/
├── run.py · config.py · requirements.txt · start_windows.bat · start.sh
└── webapp/
    ├── conversion/converter.py   # GIS → DXF engine (unchanged)
    ├── services/
    │   ├── workspace.py          # per-browser storage, upload grouping, ZIP
    │   ├── inspector.py          # input checks (CRS, fields, warnings)
    │   ├── jobs.py               # background inspect / convert / export jobs, saved edits
    │   ├── preview.py            # drawing JSON (GIS input, DXF read back), XDATA lookup
    │   ├── cadexport.py          # apply edits, labels, DXF/DWG/DGN/GIS export
    │   └── georef.py             # CRS ↔ Web Mercator grid for background maps
    ├── routes/api.py · pages.py
    ├── templates/index.html
    └── static/
        ├── css/workspace.css     # dark + light theme
        └── js/
            ├── viewer.js         # canvas CAD viewer: selection, grips, snap, hatches
            ├── editor.js         # editing commands, undo/redo, diff
            ├── basemap.js        # web-map tiles in the drawing CRS
            ├── aci.js            # AutoCAD Color Index table
            └── app.js            # UI controller, dialogs, command line
```

## Configuration

| Variable | Default | |
|---|---|---|
| `MAX_UPLOAD_MB` | 1024 | per upload |
| `CONVERSION_WORKERS` | 2 | parallel jobs |
| `WORKSPACE_ROOT` | `instance/workspaces` | storage |
| `WORKSPACE_TTL_HOURS` | 72 | cleanup at start-up |
| `ODA_FILE_CONVERTER` | auto-detect | path to `ODAFileConverter.exe` |
| `OGR2OGR` | auto-detect | path to `ogr2ogr.exe` |
| `BASEMAPS_EXTRA` | – | JSON list of extra XYZ tile services, e.g. a company WMTS |
| `SECRET_KEY` | generated | session key |

## Limits

- Editing runs in the browser. Drawings with up to about 1 million vertices stay responsive.
- DGN V7 stores no attributes and at most 63 levels. Shapefile field names are cut to 10 characters.
- Background maps need internet access, and the tile providers' usage terms apply.
- Re-converting a dataset discards its manual edits; you are asked to confirm first.

## License

No license has been chosen yet. Add a `LICENSE` file (for example MIT) if others should use or change this code.

<div align="center">Built with Flask · GeoPandas · ezdxf · pyproj</div>
