"""
Application configuration for the GIS to CAD File Converter.

Every value can be overridden with an environment variable of the same name.
"""

import json
import os
import secrets

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
INSTANCE_DIR = os.path.join(BASE_DIR, "instance")

APP_NAME = "GIS to CAD File Converter"


def _secret_key():
    """Use SECRET_KEY from the environment, else a key persisted in instance/."""
    env_key = os.environ.get("SECRET_KEY")
    if env_key:
        return env_key
    os.makedirs(INSTANCE_DIR, exist_ok=True)
    key_file = os.path.join(INSTANCE_DIR, "secret.key")
    if not os.path.exists(key_file):
        with open(key_file, "w", encoding="utf-8") as handle:
            handle.write(secrets.token_hex(32))
    with open(key_file, encoding="utf-8") as handle:
        return handle.read().strip()


# Background maps. {z}/{x}/{y} are web-mercator tile indices, {s} a subdomain.
# Add your own (company WMTS / XYZ service) here or through BASEMAPS_EXTRA (JSON list).
BASEMAPS = [
    {"id": "esri_imagery", "name": "Esri World Imagery (satellite)",
     "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
     "maxZoom": 19, "attribution": "Imagery © Esri, Maxar, Earthstar Geographics, GIS User Community"},
    {"id": "esri_hybrid_labels", "name": "Esri Imagery + labels",
     "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
     "overlay": "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
     "maxZoom": 19, "attribution": "Imagery © Esri, Maxar, Earthstar Geographics · Labels © Esri"},
    {"id": "esri_streets", "name": "Esri World Street Map",
     "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
     "maxZoom": 19, "attribution": "Tiles © Esri, HERE, Garmin, OpenStreetMap contributors"},
    {"id": "esri_topo", "name": "Esri World Topographic",
     "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
     "maxZoom": 19, "attribution": "Tiles © Esri, HERE, Garmin, FAO, NOAA, USGS"},
    {"id": "osm", "name": "OpenStreetMap",
     "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
     "maxZoom": 19, "attribution": "© OpenStreetMap contributors"},
    {"id": "opentopo", "name": "OpenTopoMap",
     "url": "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", "subdomains": "abc",
     "maxZoom": 17, "attribution": "© OpenStreetMap contributors, SRTM · style © OpenTopoMap (CC-BY-SA)"},
    {"id": "carto_dark", "name": "CARTO Dark",
     "url": "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png", "subdomains": "abcd",
     "maxZoom": 20, "attribution": "© OpenStreetMap contributors © CARTO"},
    {"id": "carto_light", "name": "CARTO Light",
     "url": "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png", "subdomains": "abcd",
     "maxZoom": 20, "attribution": "© OpenStreetMap contributors © CARTO"},
]
try:
    BASEMAPS += json.loads(os.environ.get("BASEMAPS_EXTRA", "[]"))
except ValueError:
    pass


class Config:
    SECRET_KEY = _secret_key()
    APP_NAME = APP_NAME

    # Where uploaded GIS data and generated files are kept (one folder per workspace).
    WORKSPACE_ROOT = os.environ.get("WORKSPACE_ROOT", os.path.join(INSTANCE_DIR, "workspaces"))

    # Maximum size of one upload request (default 1 GB).
    MAX_CONTENT_LENGTH = int(os.environ.get("MAX_UPLOAD_MB", "1024")) * 1024 * 1024

    # Limits for uploaded ZIP archives.
    MAX_ZIP_UNCOMPRESSED_MB = int(os.environ.get("MAX_ZIP_UNCOMPRESSED_MB", "4096"))
    MAX_ZIP_MEMBERS = int(os.environ.get("MAX_ZIP_MEMBERS", "5000"))

    # Workspaces untouched for longer than this are deleted at start-up.
    WORKSPACE_TTL_HOURS = int(os.environ.get("WORKSPACE_TTL_HOURS", "72"))

    # Number of conversions that may run at the same time.
    CONVERSION_WORKERS = int(os.environ.get("CONVERSION_WORKERS", "2"))

    # DXF versions used by the converter itself (must be accepted by ezdxf.new()).
    DXF_VERSIONS = ["R2000", "R2004", "R2007", "R2010", "R2013", "R2018"]
    DEFAULT_DXF_VERSION = "R2018"
    DEFAULT_ELEVATION_FIELD = "Elevation"

    # Optional external tools for export. Leave empty to auto-detect.
    #   ODA File Converter (free, opendesign.com) -> DWG export, DXF R12/R14
    #   ogr2ogr (QGIS / OSGeo4W / conda GDAL)    -> DGN export with levels
    ODA_FILE_CONVERTER = os.environ.get("ODA_FILE_CONVERTER", "")
    OGR2OGR = os.environ.get("OGR2OGR", "")

    BASEMAPS = BASEMAPS

    JSON_SORT_KEYS = False
