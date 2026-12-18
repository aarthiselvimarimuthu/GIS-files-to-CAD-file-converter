"""
JSON API used by the workspace UI.

GET    /api/health                              engine + library versions
GET    /api/workspace                           datasets in this browser's workspace
DELETE /api/workspace                           reset: delete every file, start fresh
POST   /api/upload                              multipart "files" (SHP set, ZIP, GPKG, GeoJSON)
DELETE /api/datasets/<id>                       remove one dataset
POST   /api/datasets/<id>/inspect               re-read the input
POST   /api/datasets/<id>/convert               start conversion  -> job
GET    /api/jobs/<job_id>?since=N               job status + new log lines
GET    /api/datasets/<id>/log                   last log of the dataset (?format=txt to download)
GET    /api/datasets/<id>/preview/input         input drawing (GIS geometry)
GET    /api/datasets/<id>/preview/output        output drawing (read back from the DXF)
GET    /api/datasets/<id>/feature/<layer>/<n>   attributes of one input feature
GET    /api/datasets/<id>/entity/<handle>       properties + XDATA of one DXF entity
GET    /api/datasets/<id>/download              the DXF file
"""

import datetime
import gzip
import json
import os
from importlib import metadata

from flask import Blueprint, Response, abort, current_app, jsonify, request, send_file

from ..conversion import XDATA_APP_NAME
from ..services import jobs, workspace as ws_service
from ..services.preview import dxf_entity_info

api_bp = Blueprint("api", __name__)

_ACTIVE = ("inspecting", "queued", "converting")


def _workspace():
    return ws_service.current_workspace()


def _dataset_or_404(workspace, dataset_id):
    dataset = workspace.get(dataset_id)
    if dataset is None:
        abort(404, description="Dataset not found in this workspace.")
    return dataset


def _workspace_payload(workspace):
    return {"ok": True, "workspace": workspace.id, "datasets": workspace.list()}


# ------------------------------------------------------------------

@api_bp.get("/health")
def health():
    versions = {}
    for package in ("flask", "geopandas", "ezdxf", "pyproj", "shapely", "pyogrio", "pandas"):
        try:
            versions[package] = metadata.version(package)
        except metadata.PackageNotFoundError:
            try:
                versions[package] = getattr(__import__(package), "__version__", "installed")
            except ImportError:
                versions[package] = None
    return jsonify(ok=True, versions=versions, xdata_app=XDATA_APP_NAME, dxf_versions=current_app.config["DXF_VERSIONS"])


@api_bp.get("/workspace")
def get_workspace():
    return jsonify(_workspace_payload(_workspace()))


@api_bp.delete("/workspace")
def reset_workspace():
    fresh = ws_service.reset_workspace(_workspace())
    return jsonify(_workspace_payload(fresh))


@api_bp.post("/upload")
def upload():
    workspace = _workspace()
    files = request.files.getlist("files")
    if not files:
        abort(400, description="No files received.")
    new_ids, updated_ids, ignored = ws_service.ingest_upload(workspace, files)
    for dataset_id in new_ids + updated_ids:
        jobs.clear_outputs(workspace, dataset_id)
        jobs.submit_inspection(workspace, dataset_id)
    payload = _workspace_payload(workspace)
    payload.update(new=new_ids, updated=updated_ids, ignored=ignored)
    return jsonify(payload)


@api_bp.delete("/datasets/<dataset_id>")
def delete_dataset(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    workspace.remove(dataset_id)
    return jsonify(_workspace_payload(workspace))


@api_bp.post("/datasets/<dataset_id>/inspect")
def reinspect(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if dataset["status"] in _ACTIVE:
        abort(409, description="This dataset is busy.")
    jobs.clear_outputs(workspace, dataset_id)
    workspace.update(dataset_id, output=None)
    job = jobs.submit_inspection(workspace, dataset_id)
    return jsonify(ok=True, job=job.to_dict())


@api_bp.post("/datasets/<dataset_id>/convert")
def convert(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if dataset["status"] in _ACTIVE:
        abort(409, description="This dataset is already being processed.")
    if not dataset.get("info"):
        abort(400, description="The input could not be read - fix the upload first.")

    body = request.get_json(silent=True) or {}
    versions = current_app.config["DXF_VERSIONS"]
    dxf_version = body.get("dxf_version") or current_app.config["DEFAULT_DXF_VERSION"]
    if dxf_version not in versions:
        abort(400, description=f"Unsupported DXF version {dxf_version}. Choose one of: {', '.join(versions)}")
    params = {
        "elevation_field": (body.get("elevation_field") or "").strip() or current_app.config["DEFAULT_ELEVATION_FIELD"],
        "use_elevation": bool(body.get("use_elevation", True)),
        "dxf_version": dxf_version,
        "output_name": jobs.output_filename(dataset, body.get("output_name")),
    }
    job = jobs.submit_conversion(workspace, dataset_id, params)
    return jsonify(ok=True, job=job.to_dict())


@api_bp.get("/jobs/<job_id>")
def job_status(job_id):
    job = jobs.get_job(job_id)
    if job is None or job.workspace.id != _workspace().id:
        abort(404, description="Job not found.")
    since = max(0, request.args.get("since", 0, type=int))
    dataset = job.workspace.get(job.dataset_id)
    return jsonify(ok=True, job=job.to_dict(since), dataset=ws_service.public_dataset(dataset) if dataset else None)


@api_bp.get("/datasets/<dataset_id>/log")
def dataset_log(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    lines = dataset.get("log") or []
    if request.args.get("format") == "txt":
        text = "\n".join(
            f"[{datetime.datetime.fromtimestamp(l['t']).strftime('%Y-%m-%d %H:%M:%S')}] {l['level'].upper():7} {l['msg']}"
            for l in lines
        )
        return Response(
            text + "\n",
            mimetype="text/plain",
            headers={"Content-Disposition": f'attachment; filename="{dataset["name"]}_conversion_log.txt"'},
        )
    return jsonify(ok=True, logs=lines)


def _send_json_file(path):
    """Serve a gzip-stored preview; browsers decompress it transparently."""
    gz_path = path + ".gz"
    if not os.path.exists(gz_path):
        abort(404, description="Preview not available yet.")
    if "gzip" in request.headers.get("Accept-Encoding", ""):
        response = send_file(gz_path, mimetype="application/json", max_age=0)
        response.headers["Content-Encoding"] = "gzip"
        response.headers["Vary"] = "Accept-Encoding"
        return response
    with gzip.open(gz_path, "rb") as handle:
        return Response(handle.read(), mimetype="application/json")


@api_bp.get("/datasets/<dataset_id>/preview/input")
def preview_input(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    return _send_json_file(os.path.join(workspace.output_dir(dataset_id), "preview_input.json"))


@api_bp.get("/datasets/<dataset_id>/preview/output")
def preview_output(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    return _send_json_file(os.path.join(workspace.output_dir(dataset_id), "preview_output.json"))


_attribute_cache = {}


@api_bp.get("/datasets/<dataset_id>/feature/<int:layer_index>/<int:feature_index>")
def feature(dataset_id, layer_index, feature_index):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    path = os.path.join(workspace.output_dir(dataset_id), "attributes_input.json")
    if not os.path.exists(path):
        abort(404, description="Attributes not available.")
    key = (path, os.path.getmtime(path))
    layers = _attribute_cache.get(key)
    if layers is None:
        with open(path, encoding="utf-8") as handle:
            layers = json.load(handle)
        _attribute_cache.clear()
        _attribute_cache[key] = layers
    if not (0 <= layer_index < len(layers)) or not (0 <= feature_index < len(layers[layer_index]["rows"])):
        abort(404, description="Feature not found.")
    layer = layers[layer_index]
    row = layer["rows"][feature_index]
    return jsonify(
        ok=True,
        layer=layer["name"],
        index=feature_index,
        attributes=[{"field": f, "value": v} for f, v in zip(layer["fields"], row)],
    )


@api_bp.get("/datasets/<dataset_id>/entity/<handle>")
def entity(dataset_id, handle):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    output = dataset.get("output")
    if not output:
        abort(404, description="No DXF output yet.")
    path = os.path.join(workspace.output_dir(dataset_id), output["filename"])
    if not os.path.exists(path):
        abort(404, description="DXF file missing.")
    field_order = [f["name"] for f in ((dataset.get("info") or {}).get("fields") or [])]
    info = dxf_entity_info(path, handle, XDATA_APP_NAME, field_order)
    if info is None:
        abort(404, description=f"No entity with handle {handle}.")
    return jsonify(ok=True, handle=handle, **info)


@api_bp.get("/datasets/<dataset_id>/download")
def download(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    output = dataset.get("output")
    if not output:
        abort(404, description="Convert the dataset first.")
    path = os.path.join(workspace.output_dir(dataset_id), output["filename"])
    if not os.path.exists(path):
        abort(404, description="DXF file missing - convert again.")
    return send_file(path, mimetype="application/dxf", as_attachment=True, download_name=output["filename"], max_age=0)


# ==================================================================
# Editing, background maps and export
# ==================================================================

import time as _time

from ..services import cadexport
from ..services.georef import build_georef

_tools_cache = {"t": 0, "value": None}


def _tools():
    if _time.time() - _tools_cache["t"] > 60 or _tools_cache["value"] is None:
        _tools_cache["value"] = cadexport.tools_status(current_app.config)
        _tools_cache["t"] = _time.time()
    return _tools_cache["value"]


@api_bp.get("/capabilities")
def capabilities():
    tools = _tools()
    return jsonify(
        ok=True,
        app_name=current_app.config["APP_NAME"],
        basemaps=current_app.config["BASEMAPS"],
        formats=[{"id": k, "label": v["label"], "kind": v["kind"], "available": tools["formats"][k]} for k, v in cadexport.FORMATS.items()],
        versions=[{"id": k, "label": v, "native": k in cadexport.NATIVE_DXF} for k, v in cadexport.VERSION_LABELS.items()],
        oda=bool(tools["oda"]),
        ogr2ogr=bool(tools["ogr2ogr"]),
        hatch_patterns=cadexport.HATCH_PATTERNS,
    )


@api_bp.get("/datasets/<dataset_id>/georef")
def georef(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    info = dataset.get("info") or {}
    try:
        grid = build_georef(info.get("crs_wkt"), info.get("bounds") or [0, 0, 1, 1])
    except Exception as error:  # noqa: BLE001
        return jsonify(ok=False, error=str(error)), 422
    return jsonify(ok=True, **grid)


@api_bp.get("/datasets/<dataset_id>/edits")
def get_edits(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    payload = jobs.load_edits(workspace, dataset)
    return jsonify(ok=True, edits=payload)


@api_bp.post("/datasets/<dataset_id>/edits")
def put_edits(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if not dataset.get("output"):
        abort(400, description="Convert the dataset before editing.")
    body = request.get_json(silent=True) or {}
    payload = jobs.save_edits(workspace, dataset, body.get("diff") or {})
    return jsonify(ok=True, saved=payload["saved"])


@api_bp.get("/datasets/<dataset_id>/attribute-values")
def attribute_values(dataset_id):
    """{handle: value} of one XDATA field for every entity (for re-classification)."""
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    output = dataset.get("output")
    if not output:
        abort(404, description="No DXF output yet.")
    field = request.args.get("field", "")
    if not field:
        abort(400, description="field is required")
    from ..services.preview import _cached_doc, parse_xdata

    path = os.path.join(workspace.output_dir(dataset_id), output["filename"])
    doc = _cached_doc(path)
    order = [f["name"] for f in ((dataset.get("info") or {}).get("fields") or [])]
    values = {}
    for entity in doc.modelspace():
        try:
            if not entity.has_xdata(XDATA_APP_NAME):
                continue
            for row in parse_xdata(entity.get_xdata(XDATA_APP_NAME), order):
                if row["field"] == field:
                    values[entity.dxf.handle] = row["value"]
                    break
        except Exception:  # noqa: BLE001
            continue
    return jsonify(ok=True, field=field, values=values)


@api_bp.post("/datasets/<dataset_id>/export")
def export(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if not dataset.get("output"):
        abort(400, description="Convert the dataset before exporting.")
    body = request.get_json(silent=True) or {}
    fmt = (body.get("format") or "dxf").lower()
    if fmt not in cadexport.FORMATS:
        abort(400, description=f"Unknown format {fmt}")
    version = body.get("version") or "R2018"
    if fmt in ("dxf", "dwg") and version not in cadexport.VERSION_LABELS:
        abort(400, description=f"Unknown version {version}")
    tools = _tools()
    if fmt == "dwg" or (fmt == "dxf" and version not in cadexport.NATIVE_DXF):
        if not tools["oda"]:
            abort(400, description="This export needs the free ODA File Converter (opendesign.com). "
                                   "Install it, then restart the app.")
    base = (body.get("base_name") or "").strip() or (dataset["name"] + "_Output")
    base = "".join(c for c in base if c not in '<>:"/\\|?*').strip(" .")[:120] or "Output"
    if body.get("diff") is not None:
        jobs.save_edits(workspace, dataset, body["diff"])
    job = jobs.submit_export(workspace, dataset_id, {
        "format": fmt, "version": version, "base_name": base,
        "diff": body.get("diff") or {}, "options": body.get("options") or {},
    }, tools)
    return jsonify(ok=True, job=job.to_dict())


@api_bp.get("/datasets/<dataset_id>/exports/<path:name>")
def download_export(dataset_id, name):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    folder = os.path.join(workspace.output_dir(dataset_id), "exports")
    path = os.path.normpath(os.path.join(folder, name))
    if not path.startswith(os.path.normpath(folder) + os.sep) or not os.path.isfile(path):
        abort(404, description="Export not found.")
    return send_file(path, as_attachment=True, download_name=os.path.basename(path), max_age=0)
