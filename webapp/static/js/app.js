/* =====================================================================
   GIS to CAD File Converter – UI controller
   ===================================================================== */
(function () {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
  const BUSY = ["inspecting", "queued", "converting"];

  /* ------------------------------------------------------------- utils */
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtBytes = b => {
    if (b == null) return "—";
    const u = ["B", "KB", "MB", "GB"]; let i = 0; let v = b;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i ? (v < 10 ? 2 : 1) : 0)} ${u[i]}`;
  };
  const fmtNum = (n, d) => n == null || !isFinite(n) ? "—" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d == null ? 3 : d, minimumFractionDigits: d && d > 0 ? Math.min(d, 2) : 0 });
  const fmtTime = t => new Date(t * 1000).toLocaleTimeString([], { hour12: false });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // same rules as converter.clean_layer_name()
  const cleanLayerName = n => { let s = String(n).trim(); for (const ch of '<>/\\":;?*|=\',') s = s.split(ch).join("_"); return s || "GIS_DATA"; };

  async function api(url, opts) {
    const o = Object.assign({ headers: {} }, opts || {});
    if (o.json !== undefined) { o.body = JSON.stringify(o.json); o.headers["Content-Type"] = "application/json"; delete o.json; }
    let res;
    try { res = await fetch(url, o); }
    catch (e) { throw new Error("Server not reachable – is run.py still running?"); }
    let data = null;
    try { data = await res.json(); } catch (_) { /* not json */ }
    if (!res.ok || (data && data.ok === false)) throw new Error((data && data.error) || `${res.status} ${res.statusText}`);
    return data;
  }

  /* ------------------------------------------------------------- state */
  const S = {
    datasets: [],
    activeId: null,
    view: "input",
    previews: {},          // id -> {input, inputKey, output, outputKey}
    settings: {},          // id -> {elevation_field, use_elevation, dxf_version, output_name}
    jobs: {},              // jobId -> {since, datasetId, kind, last}
    jobByDataset: {},      // datasetId -> job snapshot
    toggles: { grid: true, fill: false, colors: false },
    focus: "input",
    selection: null,
    logs: [],
    counts: { all: 0, warn: 0, error: 0 },
    history: [],
    histPos: -1,
    lastCommand: null,
    versions: {},
    theme: "dark",
    basemap: { id: "none", opacity: 1 },
    caps: null,
    georef: {},
    editsSaved: false,
  };
  S.toggles.snap = true;
  S.toggles.ortho = false;

  /* ----------------------------------------------------------- viewers */
  let syncing = false;
  const viewers = {};
  function makeViewer(kind, el) {
    return new CadViewer(el, {
      kind,
      onCursor: (x, y, v) => updateCoords(x, y, v),
      onSelect: (items, v) => onViewerSelect(items, v),
      onContext: () => HIDDEN.deselect(),
      onViewChange: (view, v) => {
        updateZoom();
        if (S.view === "split" && !syncing) {
          syncing = true;
          const other = v === viewers.input ? viewers.output : viewers.input;
          if (other.data) other.setView(view, true);
          syncing = false;
        }
      },
      onModeDone: () => setMode("select"),
      onFocus: v => setFocus(v === viewers.input ? "input" : "output"),
    });
  }

  /* ----------------------------------------------------------- console */
  const logEl = $("#cmdLog");
  function log(msg, level, src, t) {
    level = level || "info";
    const entry = { t: t || Date.now() / 1000, level, msg: String(msg), src: src || "" };
    S.logs.push(entry);
    if (level !== "debug") S.counts.all++;
    if (level === "warn") S.counts.warn++;
    if (level === "error") S.counts.error++;
    const div = document.createElement("div");
    div.className = `ll ${level}`;
    div.innerHTML = `<span class="t">${fmtTime(entry.t)}</span>${src ? `<span class="src">${esc(src)}</span>` : ""}<span class="m">${esc(entry.msg)}</span>`;
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.appendChild(div);
    while (logEl.childElementCount > 6000) logEl.firstElementChild.remove();
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
    $("#cntAll").textContent = S.counts.all;
    $("#cntWarn").textContent = S.counts.warn;
    $("#cntErr").textContent = S.counts.error;
  }
  const status = msg => { $("#sbMsg").textContent = msg; };

  function toast(title, text, level) {
    const el = document.createElement("div");
    el.className = `toast ${level || "info"}`;
    el.innerHTML = `<b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ""}`;
    $("#toasts").appendChild(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, level === "error" ? 7000 : 4200);
    el.addEventListener("click", () => el.remove());
  }

  function modal({ title, html, ok = "OK", cancel = "Cancel", danger = false, onOpen = null }) {
    return new Promise(resolve => {
      const m = $("#modal");
      $("#modalTitle").textContent = title;
      $("#modalBody").innerHTML = html;
      const okBtn = $("#modalOk"), cancelBtn = $("#modalCancel");
      okBtn.textContent = ok;
      okBtn.className = "btn" + (danger ? " danger" : "");
      cancelBtn.hidden = !cancel;
      cancelBtn.textContent = cancel || "";
      m.hidden = false;
      if (onOpen) onOpen($("#modalBody"));
      const firstInput = $("#modalBody").querySelector("input[type=text], input[type=number], select");
      (firstInput || okBtn).focus();
      const done = v => { m.hidden = true; okBtn.onclick = cancelBtn.onclick = m.onclick = null; document.removeEventListener("keydown", key, true); resolve(v); };
      const key = e => { if (e.key === "Escape") { e.stopPropagation(); done(false); } if (e.key === "Enter") { e.stopPropagation(); e.preventDefault(); done(true); } };
      okBtn.onclick = () => done(true);
      cancelBtn.onclick = () => done(false);
      m.onclick = e => { if (e.target === m) done(false); };
      document.addEventListener("keydown", key, true);
    });
  }

  /* ---------------------------------------------------------- datasets */
  const active = () => S.datasets.find(d => d.id === S.activeId) || null;

  function defaultSettings(ds) {
    const info = ds.info || {};
    const saved = ds.settings || {};
    const fields = (info.fields || []).map(f => f.name);
    const suggestion = info.elevation_field;
    return {
      elevation_field: saved.elevation_field && (fields.includes(saved.elevation_field) || !fields.length) ? saved.elevation_field : (suggestion || fields[0] || CFG.defaultElevationField),
      use_elevation: saved.use_elevation !== undefined ? saved.use_elevation : !!suggestion,
      dxf_version: saved.dxf_version || CFG.defaultDxfVersion,
      output_name: saved.output_name || `${ds.name}_Output.dxf`,
    };
  }
  function settingsFor(ds) {
    if (!S.settings[ds.id] || S.settings[ds.id]._fromInfo !== !!ds.info) {
      S.settings[ds.id] = Object.assign(defaultSettings(ds), { _fromInfo: !!ds.info });
    }
    return S.settings[ds.id];
  }

  function mergeDatasets(list) {
    const prev = new Map(S.datasets.map(d => [d.id, d]));
    S.datasets = list;
    for (const ds of list) {
      const old = prev.get(ds.id);
      if (ds.job_id && BUSY.includes(ds.status) && !S.jobs[ds.job_id]) watchJob(ds.job_id, ds.id);
      if (old && old.status !== ds.status) onStatusChange(ds, old.status);
    }
    if (S.activeId && !list.some(d => d.id === S.activeId)) S.activeId = null;
    if (!S.activeId && list.length) setActive(list[list.length - 1].id);
    renderDatasets();
    refreshActive();
  }

  function upsertDataset(ds) {
    if (!ds) return;
    const i = S.datasets.findIndex(d => d.id === ds.id);
    if (i < 0) return;
    const old = S.datasets[i];
    S.datasets[i] = ds;
    if (old.status !== ds.status) onStatusChange(ds, old.status);
    renderDatasets();
    if (ds.id === S.activeId) refreshActive();
  }

  function onStatusChange(ds, oldStatus) {
    if (ds.status === "ready" && oldStatus === "inspecting") {
      log(`${ds.kind} ready – ${fmtNum(ds.info && ds.info.features, 0)} feature(s) in ${ds.info ? ds.info.layer_count : 0} layer(s)`, "success", ds.name);
      if (S.settings[ds.id]) delete S.settings[ds.id];
      if (ds.id === S.activeId) loadPreviews(ds, true);
    }
    if (ds.status === "invalid") {
      log(`Cannot read input: ${ds.message}`, "error", ds.name);
      toast(`Cannot read ${ds.name}`, ds.message, "error");
    }
    if (ds.status === "converted") {
      const o = ds.output || {};
      log(`DXF ready: ${o.filename} (${fmtBytes(o.size)}, ${fmtNum(o.stats && o.stats.entities, 0)} entities)`, "success", ds.name);
      toast("Conversion complete", `${o.filename} · ${fmtBytes(o.size)}`, "success");
      status(`${ds.name}: DXF ready – ${o.filename}`);
      if (ds.id === S.activeId) {
        loadPreviews(ds, true).then(() => { if (S.view === "input") setView("output"); });
        const b = $("#btnDownload"); b.classList.remove("ready"); void b.offsetWidth; b.classList.add("ready");
      }
    }
    if (ds.status === "failed") {
      toast(`Conversion failed – ${ds.name}`, ds.message, "error");
      status(`${ds.name}: conversion failed`);
    }
  }

  function setActive(id) {
    if (S.activeId === id) return;
    S.activeId = id;
    S.selection = null;
    renderDatasets();
    const ds = active();
    if (editor) editor.detach();
    viewers.input.setData(null); viewers.output.setData(null);
    if (ds) loadPreviews(ds, false);
    refreshActive();
  }

  async function loadPreviews(ds, force) {
    const p = S.previews[ds.id] || (S.previews[ds.id] = {});
    const inKey = ds.info ? `${ds.size}:${ds.info.features}:${ds.info.vertices}` : null;
    const outKey = ds.output ? String(ds.output.created) : null;
    const jobs = [];
    if (inKey && (force || p.inputKey !== inKey || !p.input)) {
      jobs.push(api(`/api/datasets/${ds.id}/preview/input`).then(d => { p.input = d; p.inputKey = inKey; }).catch(e => log(`Input preview: ${e.message}`, "warn", ds.name)));
    }
    if (!inKey) { p.input = null; p.inputKey = null; }
    if (outKey && (force || p.outputKey !== outKey || !p.output)) {
      jobs.push(api(`/api/datasets/${ds.id}/preview/output`).then(d => { p.output = d; p.outputKey = outKey; }).catch(e => log(`DXF preview: ${e.message}`, "warn", ds.name)));
    }
    if (!outKey) { p.output = null; p.outputKey = null; }
    if (jobs.length) status(`Loading drawing ${ds.name}…`);
    await Promise.all(jobs);
    if (ds.id !== S.activeId) return;
    if (viewers.input.data !== p.input) viewers.input.setData(p.input || null);
    if (viewers.output.data !== p.output) {
      viewers.output.setData(p.output || null);
      if (p.output && viewers.input.data && S.view === "split") viewers.output.setView(viewers.input.view, true);
      await attachEditor(ds);
    }
    applyToggles();
    updateBasemap();
    renderLayers(); renderProps(); updateStatusBar();
    if (jobs.length) status(`${ds.name} loaded`);
  }

  async function removeDataset(ds) {
    if (!ds) return;
    if (BUSY.includes(ds.status)) { toast("Dataset busy", "Wait until it finishes.", "warn"); return; }
    const data = await api(`/api/datasets/${ds.id}`, { method: "DELETE" });
    delete S.previews[ds.id]; delete S.settings[ds.id];
    if (S.activeId === ds.id) { S.activeId = null; viewers.input.setData(null); viewers.output.setData(null); }
    log(`Removed dataset ${ds.name}`, "sys");
    mergeDatasets(data.datasets);
    if (!S.datasets.length) refreshActive();
  }

  /* --------------------------------------------------------- rendering */
  const KIND_ICON = { Shapefile: "i-layers", GeoPackage: "i-db", GeoJSON: "i-globe" };

  function renderDatasets() {
    const list = $("#dsList");
    $("#dsCount").textContent = S.datasets.length;
    if (!S.datasets.length) { list.innerHTML = `<div class="ds-empty">No datasets yet.</div>`; return; }
    list.innerHTML = S.datasets.map(ds => {
      const job = S.jobByDataset[ds.id];
      const busy = BUSY.includes(ds.status);
      const exts = new Set(ds.files.map(f => f.ext));
      let parts = "";
      if (ds.kind === "Shapefile") {
        const want = [".shp", ".shx", ".dbf", ".prj"].concat(exts.has(".cpg") ? [".cpg"] : []);
        parts = want.map(e => `<span class="part ${exts.has(e) ? "ok" : "miss"}" title="${exts.has(e) ? "present" : "missing"}">${e}</span>`).join("")
          + [...exts].filter(e => !want.includes(e)).map(e => `<span class="part">${e}</span>`).join("");
      } else {
        parts = [...exts].map(e => `<span class="part ok">${e}</span>`).join("");
      }
      const pct = busy && job ? job.progress : null;
      return `<div class="ds ${ds.id === S.activeId ? "active" : ""}" data-id="${ds.id}" title="${esc(ds.main_file)}">
        <div class="ds-top"><div class="ds-ico"><svg><use href="#${KIND_ICON[ds.kind] || "i-file"}"/></svg></div>
          <div class="ds-name">${esc(ds.name)}</div>
          <button class="ds-x" data-remove="${ds.id}" title="Remove dataset"><svg><use href="#i-x"/></svg></button></div>
        <div class="ds-meta"><span class="tag kind">${esc(ds.kind)}</span><span>${fmtBytes(ds.size)}</span><span>· ${ds.files.length} file${ds.files.length === 1 ? "" : "s"}</span>${ds.info ? `<span>· ${fmtNum(ds.info.features, 0)} feat.</span>` : ""}</div>
        <div class="ds-parts">${parts}</div>
        <div class="ds-status"><span class="pill ${ds.status}">${ds.status}</span><span class="msg">${esc(busy && job ? job.stage : ds.message)}</span></div>
        ${busy ? `<div class="bar ${pct ? "" : "indeterminate"}"><i style="width:${pct || 0}%"></i></div>` : ""}
      </div>`;
    }).join("");
  }

  function refreshActive() {
    const ds = active();
    // title
    $("#titleDoc").innerHTML = ds ? `<b>${esc(ds.main_file)}</b>${ds.output ? `  →  <b>${esc(ds.output.filename)}</b>` : ""}` : "No dataset";
    document.title = ds ? `${ds.name} – ${CFG.appName}` : CFG.appName;
    renderSettings();
    renderBusy();
    renderProps();
    renderLayers();
    updateButtons();
    updateStatusBar();
    updateEditUI();
  }

  function renderSettings() {
    const ds = active();
    const sel = $("#setElevField"), use = $("#setUseElev"), ver = $("#setDxfVersion"), out = $("#setOutName");
    const disabled = !ds || !ds.info || BUSY.includes(ds.status);
    [sel, use, ver, out].forEach(el => { el.disabled = disabled; });
    if (!ds) { sel.innerHTML = ""; out.value = ""; $("#crsValue").textContent = "—"; return; }
    const st = settingsFor(ds);
    const fields = ds.info ? ds.info.fields : [];
    const names = fields.map(f => f.name);
    const opts = fields.map(f => `<option value="${esc(f.name)}">${esc(f.name)}  ·  ${esc(f.dtype)}</option>`);
    if (!names.includes(st.elevation_field)) opts.unshift(`<option value="${esc(st.elevation_field)}">${esc(st.elevation_field)}  ·  not in data → 0</option>`);
    sel.innerHTML = opts.join("");
    sel.value = st.elevation_field;
    use.checked = !!st.use_elevation;
    sel.disabled = disabled || !st.use_elevation;
    ver.value = st.dxf_version;
    out.value = st.output_name;
    const crs = ds.info && ds.info.crs;
    $("#crsValue").textContent = crs ? `${crs.epsg ? "EPSG:" + crs.epsg + " · " : ""}${crs.name}` : (ds.info ? "Not defined" : "—");
  }

  function renderBusy() {
    const ds = active();
    const busy = ds && BUSY.includes(ds.status);
    $("#busy").hidden = !busy;
    if (!busy) return;
    const job = S.jobByDataset[ds.id];
    const title = ds.status === "inspecting" ? "Inspecting input" : ds.status === "queued" ? "Queued" : "Converting to DXF";
    $("#busyTitle").textContent = `${title} · ${ds.name}`;
    $("#busyStage").textContent = job ? job.stage : ds.message;
    const pct = job ? job.progress : 0;
    $("#busyBar").style.width = `${pct}%`;
    $("#busyBar").parentElement.classList.toggle("indeterminate", !pct);
    $("#busyPct").textContent = `${Math.round(pct)}%`;
    $("#busyTime").textContent = job ? `${job.elapsed.toFixed(1)} s` : "";
  }

  /* properties --------------------------------------------------------- */
  function rowsHtml(rows) {
    return `<table class="ptable">${rows.map(([k, v, cls]) => `<tr><td title="${esc(k)}">${esc(k)}</td><td class="${cls || ""}">${v == null || v === "" ? '<span class="null">—</span>' : v}</td></tr>`).join("")}</table>`;
  }
  function section(title, body, badge, extraCls) {
    return `<div class="psec"><div class="psec-h ${extraCls || ""}">${esc(title)}${badge != null ? `<span class="badge">${esc(badge)}</span>` : ""}</div>${body}</div>`;
  }

  function renderProps() {
    const el = $("#rtabProps");
    const ds = active();
    if (!ds) {
      el.innerHTML = `<div class="props-empty"><div class="em"><svg><use href="#i-file"/></svg></div>Upload a GIS dataset to see file information,<br>CRS, fields and DXF output details here.</div>`;
      return;
    }
    if (S.selection) { renderSelection(el); return; }
    const info = ds.info;
    let html = "";
    for (const w of ds.warnings || []) html += `<div class="warnbox">${esc(w)}</div>`;
    if (ds.status === "invalid" || ds.status === "failed") html += `<div class="warnbox err">${esc(ds.message)}</div>`;

    html += section("Input file", rowsHtml([
      ["Name", esc(ds.main_file)],
      ["Type", esc(ds.kind)],
      ["Size", fmtBytes(ds.size)],
      ["Components", ds.files.map(f => `${esc(f.ext)} <span class="ty">${fmtBytes(f.size)}</span>`).join("<br>")],
      ["Status", `<span class="hl">${esc(ds.status)}</span>`],
    ]));
    if (info) {
      html += section("GIS layers", info.layers.map(l => rowsHtml([
        ["Layer", `<span class="hl">${esc(l.name)}</span>`],
        ["Features", fmtNum(l.features, 0) + (l.empty_geometries ? ` <span class="ty">${l.empty_geometries} empty</span>` : "")],
        ["Geometry", Object.entries(l.geometry_types).map(([k, v]) => `${esc(k)} <span class="ty">${fmtNum(v, 0)}</span>`).join("<br>")],
      ])).join(""), info.layer_count);
      html += section("Attribute fields", `<div class="psec-body"><div class="chips">${info.fields.map(f => `<span class="chip">${esc(f.name)}<b>${esc(f.dtype)}</b></span>`).join("") || '<span class="null">No attribute fields</span>'}</div></div>`, info.fields.length);
      const crs = info.crs;
      html += section("Coordinate system", rowsHtml([
        ["Name", crs ? esc(crs.name) : '<span class="null">not defined</span>'],
        ["EPSG", crs && crs.epsg ? `<span class="hl">${crs.epsg}</span>` : null],
        ["Type", crs ? (crs.geographic ? "Geographic (degrees)" : "Projected") : null],
        ["Units", crs && crs.units ? esc(crs.units) : null],
        ["Reprojection", "None – coordinates preserved"],
      ]));
      const b = info.bounds;
      html += section("Extents", rowsHtml([
        ["Min X", fmtNum(b[0], 4)], ["Min Y", fmtNum(b[1], 4)], ["Max X", fmtNum(b[2], 4)], ["Max Y", fmtNum(b[3], 4)],
        ["Width", fmtNum(b[2] - b[0], 4)], ["Height", fmtNum(b[3] - b[1], 4)], ["Vertices", fmtNum(info.vertices, 0)],
      ]));
    }
    if (ds.output) {
      const o = ds.output, st = o.stats || {};
      html += section("DXF output", rowsHtml([
        ["File", `<span class="hl">${esc(o.filename)}</span>`],
        ["Size", fmtBytes(o.size)],
        ["DXF version", `${esc(o.dxf_version)} <span class="ty">${esc(st.dxf_version || "")} · ${esc(st.acad_release || "")}</span>`],
        ["Entities", fmtNum(st.entities, 0)],
        ["Entity types", Object.entries(st.types || {}).map(([k, v]) => `${esc(k)} <span class="ty">${fmtNum(v, 0)}</span>`).join("<br>")],
        ["Layers", fmtNum(st.layers, 0)],
        ["With XDATA", `${fmtNum(st.with_xdata, 0)} <span class="ty">${esc((st.xdata_apps || []).filter(a => a !== "ACAD").join(", "))}</span>`],
        ["Elevation", st.elevation_min == null ? null : (st.elevation_min === st.elevation_max ? fmtNum(st.elevation_min) : `${fmtNum(st.elevation_min)} … ${fmtNum(st.elevation_max)} <span class="ty">${st.elevation_levels} levels</span>`)],
        ["Vertices", fmtNum(st.vertices, 0)],
        ["Settings", ds.settings ? `${ds.settings.use_elevation ? "elev: " + esc(ds.settings.elevation_field) : "elev: off"}` : null],
        ["Time", o.seconds != null ? `${o.seconds} s` : null],
        ["Unsupported", Object.keys(st.unsupported || {}).length ? esc(JSON.stringify(st.unsupported)) : null],
      ]), null, "sel");
    }
    html += `<p class="note pad">Click any entity in the drawing to see its attributes.</p>`;
    el.innerHTML = html;
  }

  async function renderSelection(el) {
    const sel = S.selection;
    const ds = active();
    const token = (renderSelection.token = (renderSelection.token || 0) + 1);
    const items = sel.items.filter(i => !i.deleted);
    if (!items.length) { S.selection = null; renderProps(); return; }
    const it = items[0];
    const editable = sel.kind === "output" && editor && editor.active;
    const actions = `<div class="sel-actions"><button data-cmd="zoomsel">Zoom to</button><button data-cmd="deselect">Clear</button></div>`;
    if (items.length > 1) {
      const byLayer = {};
      let len = 0, area = 0, verts = 0;
      for (const x of items) {
        byLayer[x.layer.name] = (byLayer[x.layer.name] || 0) + 1;
        if (x.type === "path") { len += Editor.pathLength(x.p, x.closed); if (x.closed) area += Editor.ringArea(x.p); verts += x.p.length / 2; }
      }
      el.innerHTML = section("Selection", rowsHtml([
        ["View", sel.kind === "input" ? "Input · GIS" : "Output · DXF"],
        ["Objects", fmtNum(items.length, 0)],
        ["Layers", Object.entries(byLayer).map(([k, v]) => `${esc(k)} <span class="ty">${fmtNum(v, 0)}</span>`).join("<br>")],
        ["Total length", fmtNum(len, 3)],
        ["Total area", area ? fmtNum(area, 3) : null],
        ["Vertices", fmtNum(verts, 0)],
      ]), `${items.length} objects`, "sel") + (editable ? section("Edit selection", editPanelHtml(items)) : "") + actions;
      return;
    }
    const kindName = it.type === "path" ? (it.closed ? "Closed polyline" : "Polyline") : it.type === "point" ? "Point" : it.type === "hatch" ? `Hatch ${esc(it.hatch.pattern)}` : "Text";
    const state = it.created ? '<span class="mod-badge">new</span>' : it.dirty ? '<span class="mod-badge">modified</span>' : "";
    const geomRows = it.type === "path" ? [["Length", fmtNum(Editor.pathLength(it.p, it.closed), 3)], ["Area", it.closed ? fmtNum(Editor.ringArea(it.p), 3) : null]] : [];
    const head = rowsHtml([
      ["View", sel.kind === "input" ? "Input · GIS" : "Output · DXF"],
      ["Layer", `<span class="hl">${esc(it.layer.name)}</span>`],
      ["Geometry", kindName + state],
      ["Vertices", it.type === "path" ? fmtNum(it.p.length / 2, 0) : it.type === "hatch" ? `${it.rings.length} boundary` : "1"],
      ...geomRows,
      ...(sel.kind === "output" && (it.type === "path" || it.type === "point") ? [["Elevation", fmtNum(it.z || 0, 4)]] : []),
      [sel.kind === "input" ? "Feature #" : "Handle", it.created ? `<span class="ty">new – not yet exported</span>` : esc(it.ref)],
    ]);
    el.innerHTML = section("Selection", head, "1 object", "sel") + (editable ? section("Edit", editPanelHtml(items)) : "") + actions
      + `<div id="selDetail"><div class="props-empty">Loading attributes…</div></div>`;
    let gisItem = null, dxfItem = null;
    if (sel.kind === "input") { gisItem = it; dxfItem = sel.counterpart; } else { dxfItem = it; gisItem = sel.counterpart; }
    const parts = [];
    try {
      const reqs = [];
      const dxfRef = dxfItem ? (dxfItem.created ? dxfItem.copyFrom : dxfItem.ref) : null;
      if (dxfRef && ds.output) reqs.push(api(`/api/datasets/${ds.id}/entity/${encodeURIComponent(dxfRef)}`).then(d => ({ dxf: d })));
      if (gisItem && ds.info) reqs.push(api(`/api/datasets/${ds.id}/feature/${gisItem.layer.index}/${gisItem.ref}`).then(d => ({ gis: d })));
      const res = await Promise.all(reqs);
      if (token !== renderSelection.token) return;
      const dxf = (res.find(r => r.dxf) || {}).dxf;
      const gis = (res.find(r => r.gis) || {}).gis;
      if (dxf) {
        if (!dxfItem.created) parts.push(section("DXF entity (as converted)", rowsHtml(dxf.properties.map(p => [p.name, typeof p.value === "number" ? (Number.isInteger(p.value) && p.name !== "Elevation" ? fmtNum(p.value, 0) : fmtNum(p.value, 4)) : esc(p.value)]))));
        const edited = dxfItem.attrs || {};
        const rows = dxf.attributes.map(a => [a.field, a.field in edited
          ? `<span class="hl">${esc(edited[a.field])}</span><span class="ty">edited</span>`
          : `${a.value === "" || a.value == null ? '<span class="null">null</span>' : esc(a.value)}<span class="ty">${esc(a.type)}</span>`]);
        for (const [k, v] of Object.entries(edited)) if (!dxf.attributes.some(a => a.field === k)) rows.push([k, `<span class="hl">${esc(v)}</span><span class="ty">new field</span>`]);
        parts.push(section(`XDATA · ${dxf.xdata_app}${dxfItem.created ? " (copied)" : ""}`, rows.length ? rowsHtml(rows) : `<div class="psec-body note">No XDATA attached.</div>`, rows.length));
      } else if (dxfItem && dxfItem.attrs) {
        parts.push(section("Attributes", rowsHtml(Object.entries(dxfItem.attrs).map(([k, v]) => [k, `<span class="hl">${esc(v)}</span>`]))));
      }
      if (gis) {
        parts.push(section(`GIS attributes · feature ${gis.index}`, gis.attributes.length
          ? rowsHtml(gis.attributes.map(a => [a.field, a.value == null ? '<span class="null">null</span>' : esc(a.value)]))
          : `<div class="psec-body note">No attribute fields.</div>`, gis.attributes.length));
      }
      if (!dxf && sel.kind === "input" && ds.output) parts.push(`<p class="note pad">No matching DXF entity (it was edited, moved or erased).</p>`);
      if (!ds.output && sel.kind === "input") parts.push(`<p class="note pad">Convert to see the matching DXF entity and its XDATA.</p>`);
      if (dxfItem && dxfItem.created && !dxfItem.copyFrom && !dxfItem.attrs) parts.push(`<p class="note pad">New object drawn by hand – no attributes yet. Use Attribute to add some.</p>`);
    } catch (e) {
      parts.push(`<div class="warnbox err">${esc(e.message)}</div>`);
    }
    const target = $("#selDetail");
    if (target && token === renderSelection.token) target.innerHTML = parts.join("");
  }

  function editPanelHtml(items) {
    const ds = active();
    const fields = ((ds && ds.info && ds.info.fields) || []).map(f => f.name);
    const layers = viewers.output.layers.filter(l => l.entities || l.meta.created).map(l => l.name);
    const cur = new Set(items.map(i => i.layer.name));
    const zs = [...new Set(items.filter(i => i.type === "path" || i.type === "point").map(i => i.z || 0))];
    return `<div class="edit-panel">
      <div class="ep-row"><span>Layer</span><input id="epLayer" list="epLayers" value="${cur.size === 1 ? esc([...cur][0]) : ""}" placeholder="${cur.size > 1 ? "several – type a layer" : "layer name"}"><datalist id="epLayers">${layers.map(l => `<option value="${esc(l)}">`).join("")}</datalist><button data-edit="layer">Apply</button></div>
      <div class="ep-row"><span>Elevation</span><input id="epZ" type="number" step="any" value="${zs.length === 1 ? zs[0] : ""}" placeholder="${zs.length > 1 ? "varies" : ""}"><button data-edit="z">Apply</button></div>
      <div class="ep-row"><span>Attribute</span><input id="epField" list="epFields" value="${esc(fields[0] || "")}" placeholder="field name"><datalist id="epFields">${fields.map(f => `<option value="${esc(f)}">`).join("")}</datalist><span></span></div>
      <div class="ep-row"><span>Value</span><input id="epValue" placeholder="new value"><button data-edit="attr">Apply</button></div>
      <div class="ep-actions">
        <button data-edit="move">Move</button><button data-edit="copy">Copy</button><button data-edit="join">Join</button>
        <button data-edit="closeopen">Close/Open</button><button data-edit="reverse">Reverse</button><button data-edit="hatch">Hatch…</button>
        <button data-edit="sellayer">Same layer</button><button data-edit="erase" class="danger">Erase</button>
      </div>
    </div>`;
  }

  function counterpartOf(item, fromKind) {
    if (item.ord == null || item.ord < 0 || !item.origLayer) return null;
    const other = fromKind === "input" ? viewers.output : viewers.input;
    if (!other.data) return null;
    const want = cleanLayerName(item.origLayer);
    for (const l of other.layers) for (const x of l.items) {
      if (x.type === item.type && x.ord === item.ord && x.origLayer && cleanLayerName(x.origLayer) === want) return x.deleted ? null : x;
    }
    return null;
  }

  function onViewerSelect(items, viewer) {
    const kind = viewer === viewers.input ? "input" : "output";
    const other = kind === "input" ? viewers.output : viewers.input;
    items = (items || []).filter(Boolean);
    if (!items.length) { S.selection = null; other.select([], { silent: true }); renderProps(); updateStatusBar(); return; }
    const counterpart = items.length === 1 ? counterpartOf(items[0], kind) : null;
    other.select(counterpart ? [counterpart] : [], { silent: true });
    S.selection = { kind, items, item: items[0], counterpart };
    showRightTab("props");
    renderProps();
    updateStatusBar();
  }

  /* layers -------------------------------------------------------------- */
  function layerViewer() {
    if (S.view === "split") return viewers[S.focus];
    return viewers[S.view];
  }

  function renderLayers() {
    const v = layerViewer();
    const filter = ($("#layerFilter").value || "").toLowerCase();
    const layers = v.getLayers();
    $("#layerCount").textContent = layers.length;
    $("#layerSrc").innerHTML = `Showing <b>${v.kind === "input" ? "INPUT · GIS" : "OUTPUT · DXF"}</b> layers`;
    const list = $("#layerList");
    if (!layers.length) { list.innerHTML = `<div class="layer-empty">${v.kind === "output" ? "No DXF loaded – convert first." : "No input drawing loaded."}</div>`; return; }
    list.innerHTML = layers.filter(l => !filter || l.name.toLowerCase().includes(filter)).map(l => {
      const c = l.counts;
      const n = v.kind === "output" ? `${fmtNum(l.entities, 0)} ent.` : `${fmtNum(l.entities, 0)} feat.`;
      const tip = `${l.name}\npaths ${c.paths} · points ${c.points} · texts ${c.texts}` + (l.meta && l.meta.aci ? `\nACI ${l.meta.aci} · ${l.meta.linetype}` : "");
      const editing = v.kind === "output" && editor && editor.active;
      const curBtn = editing ? `<button class="cur ${editor.currentLayer === l.name ? "on" : ""}" data-current="${esc(l.name)}" title="Make current layer for new objects">◎</button>` : "<span></span>";
      return `<div class="lrow ${l.visible ? "" : "off"}" data-layer="${esc(l.name)}" title="${esc(tip)}">
        <button class="eye" data-eye="${esc(l.name)}"><svg><use href="#${l.visible ? "i-eye" : "i-eye-off"}"/></svg></button>
        <span class="sw" style="background:${esc(l.color)}" ${editing ? `data-aci="${esc(l.name)}" title="DXF colour – click to change"` : ""}></span>
        <span class="ln" data-zoomlayer="${esc(l.name)}">${esc(l.name)}</span>
        <span class="lc">${n}</span>${curBtn}</div>`;
    }).join("");
  }

  function setLayer(name, visible) {
    const v = layerViewer();
    v.setLayerVisible(name, visible);
    // keep split views consistent
    if (S.view === "split") {
      const o = v === viewers.input ? viewers.output : viewers.input;
      const match = o.layers.find(l => cleanLayerName(l.name) === cleanLayerName(name));
      if (match) o.setLayerVisible(match.name, visible);
    }
    renderLayers();
  }

  function setAllLayers(fn) {
    const targets = S.view === "split" ? [viewers.input, viewers.output] : [layerViewer()];
    targets.forEach(v => v.setAllLayers(fn));
    renderLayers();
  }

  /* status bar --------------------------------------------------------- */
  function updateCoords(x, y, v) {
    if (x == null) { $("#sbX").textContent = "—"; $("#sbY").textContent = "—"; return; }
    const d = Math.max(0, Math.min(9, Math.ceil(Math.log10(Math.max(v.view.s, 1e-12))) + 1));
    $("#sbX").textContent = x.toFixed(d);
    $("#sbY").textContent = y.toFixed(d);
  }

  function updateZoom() {
    const v = layerViewer();
    $("#sbZoom").textContent = v.data ? `Zoom ${fmtNum(v.zoomPercent(), 0)}%` : "Zoom —";
  }

  function updateStatusBar() {
    const ds = active();
    const v = layerViewer();
    const crs = ds && ds.info && ds.info.crs;
    $("#sbCrs").textContent = crs ? (crs.epsg ? `EPSG:${crs.epsg}` : crs.name) : "CRS —";
    $("#sbCrs").title = crs ? crs.name : "";
    if (v.data) {
      const n = v.layers.reduce((a, l) => a + l.entities, 0);
      $("#sbEnt").textContent = v.kind === "output" ? `${fmtNum(n, 0)} entities` : `${fmtNum(n, 0)} features`;
    } else $("#sbEnt").textContent = "0 entities";
    $("#sbSel").textContent = S.selection ? (S.selection.items.length === 1 ? `1 selected · ${S.selection.item.layer.name}` : `${S.selection.items.length} selected`) : "No selection";
    const info = $("#vtabInfo");
    const d = v.data;
    info.textContent = d ? `Model · ${v.layers.length} layer(s) · ${fmtNum(v.vertexCount, 0)} vertices${crs ? " · " + crs.name : ""}` : "Model";
    updateZoom();
  }

  function updateButtons() {
    const ds = active();
    const busy = ds && BUSY.includes(ds.status);
    const can = {
      convert: !!(ds && ds.info && !busy),
      convertall: S.datasets.some(d => d.info && !BUSY.includes(d.status)),
      download: !!(ds && ds.output && !busy),
      inspect: !!(ds && !busy),
      remove: !!(ds && !busy),
      exportdlg: !!(ds && ds.output && !busy),
    };
    $$('[data-cmd^="exportdlg "]').forEach(b => { b.disabled = !can.exportdlg; });
    $$("[data-cmd]").forEach(b => {
      const c = b.dataset.cmd;
      if (c in can) b.disabled = !can[c];
    });
  }

  /* ---------------------------------------------------------- toggles */
  function applyToggles() {
    const t = S.toggles;
    [viewers.input, viewers.output].forEach(v => { v.snapOn = !!t.snap; v.orthoOn = !!t.ortho; v.setOptions({ grid: t.grid, fill: t.fill, tint: t.colors }); });
    $$("[data-toggle]").forEach(b => b.classList.toggle("on", !!t[b.dataset.toggle]));
    try { localStorage.setItem("gis2cad.toggles", JSON.stringify(t)); } catch (_) {}
  }

  function setView(view) {
    S.view = view;
    $("#viewports").dataset.view = view;
    $$("#viewSeg button, .vtab").forEach(b => b.classList.toggle("on", b.dataset.view === view));
    if (view !== "split") S.focus = view;
    if (view === "split" && viewers.input.data && viewers.output.data) {
      // wait for the viewports to be laid out side by side, then sync the cameras
      setTimeout(() => { syncing = true; viewers.input.fit(); viewers.output.setView(viewers.input.view, true); syncing = false; }, 60);
    }
    $$(".viewport").forEach(el => el.classList.toggle("focus", view === "split" && el.dataset.kind === S.focus));
    renderLayers(); updateStatusBar();
  }

  function setFocus(kind) {
    if (S.focus === kind) return;
    S.focus = kind;
    $$(".viewport").forEach(el => el.classList.toggle("focus", S.view === "split" && el.dataset.kind === kind));
    renderLayers(); updateStatusBar();
  }

  function setMode(mode) {
    if (editor && editor.tool && mode !== "pan") editor.cancelTool(true);
    [viewers.input, viewers.output].forEach(v => v.setMode(mode));
    $$("[data-mode]").forEach(b => b.classList.toggle("on", b.dataset.mode === mode && mode !== "select"));
    $("#cmdPrompt").textContent = mode === "window" ? "Specify window:" : mode === "pan" ? "Pan (Esc to exit):" : "Command:";
  }

  const visibleViewers = () => (S.view === "split" ? [viewers.input, viewers.output] : [viewers[S.view]]);

  /* ------------------------------------------------------------- jobs */
  function watchJob(jobId, datasetId) {
    if (!jobId || S.jobs[jobId]) return;
    S.jobs[jobId] = { since: 0, datasetId };
    pollLoop();
  }

  let polling = false;
  async function pollLoop() {
    if (polling) return;
    polling = true;
    try {
      while (Object.keys(S.jobs).length) {
        for (const [jobId, w] of Object.entries(S.jobs)) {
          let data;
          try { data = await api(`/api/jobs/${jobId}?since=${w.since}`); }
          catch (e) {
            delete S.jobs[jobId];
            log(`Lost track of job ${jobId}: ${e.message}`, "warn");
            continue;
          }
          const job = data.job;
          const dsName = (data.dataset && data.dataset.name) || "";
          for (const l of job.logs) log(l.msg, l.level, dsName, l.t);
          w.since = job.log_total;
          S.jobByDataset[job.dataset_id] = job;
          if (data.dataset) upsertDataset(data.dataset);
          renderBusy();
          if (job.status === "done" || job.status === "error") {
            delete S.jobs[jobId];
            delete S.jobByDataset[job.dataset_id];
            if (job.kind === "export") onExportDone(job, data.dataset);
            renderDatasets(); renderBusy(); updateButtons();
          }
        }
        await sleep(350);
      }
    } finally { polling = false; }
  }

  async function refreshWorkspace() {
    const data = await api("/api/workspace");
    mergeDatasets(data.datasets);
    return data;
  }

  /* ------------------------------------------------------------ upload */
  function uploadFiles(files) {
    files = [...files].filter(f => f && f.size >= 0);
    if (!files.length) return;
    const total = files.reduce((a, f) => a + f.size, 0);
    if (total > CFG.maxUploadMb * 1024 * 1024) {
      toast("Upload too large", `Limit is ${CFG.maxUploadMb} MB per upload.`, "error");
      return;
    }
    const fd = new FormData();
    for (const f of files) fd.append("files", f, f.relPath || f.webkitRelativePath || f.name);
    log(`Uploading ${files.length} file(s), ${fmtBytes(total)}…`, "sys");
    status("Uploading…");
    const box = $("#uploadProgress");
    box.hidden = false;
    $("#upLabel").textContent = `Uploading ${files.length} file(s)`;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      const p = (e.loaded / e.total) * 100;
      $("#upBar").style.width = `${p}%`;
      $("#upPct").textContent = `${Math.round(p)}%`;
      if (p >= 100) $("#upLabel").textContent = "Processing on server…";
    };
    xhr.onerror = () => { box.hidden = true; log("Upload failed – server not reachable.", "error"); toast("Upload failed", "Server not reachable.", "error"); };
    xhr.onload = () => {
      box.hidden = true; $("#upBar").style.width = "0";
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status >= 400 || !data || data.ok === false) {
        const msg = (data && data.error) || `Upload failed (${xhr.status})`;
        log(msg, "error"); toast("Upload failed", msg, "error"); status("Upload failed");
        return;
      }
      for (const ig of data.ignored || []) log(`Skipped ${ig.name}: ${ig.reason}`, "warn");
      const added = data.datasets.filter(d => data.new.includes(d.id));
      for (const d of added) log(`Added ${d.kind}: ${d.main_file} (${d.files.length} file(s), ${fmtBytes(d.size)})` + (d.missing && d.missing.length ? ` – missing ${d.missing.join(", ")}` : ""), d.missing && d.missing.length ? "warn" : "info", d.name);
      for (const id of data.updated || []) { const d = data.datasets.find(x => x.id === id); if (d) log(`Sidecar file(s) attached – re-inspecting`, "info", d.name); }
      if (!added.length && !(data.updated || []).length) toast("Nothing to convert", "No SHP, GPKG, GeoJSON or ZIP with GIS data found.", "warn");
      else toast("Upload complete", `${added.length} dataset(s) added`, "success");
      mergeDatasets(data.datasets);
      const target = added[added.length - 1] || data.datasets.find(d => (data.updated || []).includes(d.id));
      if (target) setActive(target.id);
      status("Upload complete – inspecting…");
    };
    xhr.send(fd);
  }

  // collect files from dropped folders (Chrome / Edge / Firefox)
  async function filesFromDataTransfer(dt) {
    const items = dt.items ? [...dt.items] : [];
    const entries = items.map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length || !entries.some(e => e.isDirectory)) return [...dt.files];
    const out = [];
    const readAll = reader => new Promise(res => { const acc = []; const next = () => reader.readEntries(b => { if (!b.length) res(acc); else { acc.push(...b); next(); } }, () => res(acc)); next(); });
    async function walk(entry, path) {
      if (entry.isFile) {
        const f = await new Promise(res => entry.file(res, () => res(null)));
        if (f) { f.relPath = path + f.name; out.push(f); }
      } else if (entry.isDirectory) {
        for (const child of await readAll(entry.createReader())) await walk(child, path + entry.name + "/");
      }
    }
    for (const e of entries) await walk(e, "");
    return out;
  }

  /* ---------------------------------------------------------- actions */
  async function convert(ds, quiet) {
    if (!ds) { toast("No dataset", "Upload a GIS file first.", "warn"); return; }
    if (!ds.info) { toast("Cannot convert", ds.message || "Input could not be read.", "error"); return; }
    if (BUSY.includes(ds.status)) return;
    if (!quiet && ds.id === S.activeId && editor && editor.active && editor.changeCount) {
      const ok = await modal({ title: "Convert again?", html: `This dataset has <b>${editor.changeCount}</b> manual edit(s). Converting again creates a new DXF and <b>discards those edits</b>.<br><br>Export the edited drawing first if you need it.`, ok: "Convert and discard edits", danger: true });
      if (!ok) return;
      editor.detach();
    }
    const st = settingsFor(ds);
    const body = { elevation_field: st.elevation_field, use_elevation: st.use_elevation, dxf_version: st.dxf_version, output_name: st.output_name };
    try {
      const data = await api(`/api/datasets/${ds.id}/convert`, { method: "POST", json: body });
      S.jobByDataset[ds.id] = data.job;
      ds.status = "queued";
      renderDatasets(); refreshActive();
      watchJob(data.job.id, ds.id);
      if (!quiet) status(`Converting ${ds.name}…`);
    } catch (e) {
      log(`Convert failed to start: ${e.message}`, "error", ds.name);
      toast("Convert failed", e.message, "error");
    }
  }

  async function convertAll() {
    const list = S.datasets.filter(d => d.info && !BUSY.includes(d.status));
    if (!list.length) { toast("Nothing to convert", "No readable datasets.", "warn"); return; }
    log(`Converting ${list.length} dataset(s)…`, "sys");
    for (const d of list) await convert(d, true);
    status(`Converting ${list.length} dataset(s)…`);
  }

  async function reinspect(ds) {
    if (!ds) return;
    try {
      const data = await api(`/api/datasets/${ds.id}/inspect`, { method: "POST" });
      delete S.previews[ds.id]; delete S.settings[ds.id];
      viewers.input.setData(null); viewers.output.setData(null);
      watchJob(data.job.id, ds.id);
      await refreshWorkspace();
    } catch (e) { toast("Re-inspect failed", e.message, "error"); }
  }

  function download(ds) {
    if (!ds || !ds.output) { toast("No DXF yet", "Convert the dataset first.", "warn"); return; }
    if (editor && editor.active && editor.changeCount) {
      const st = settingsFor(ds);
      startExport({ format: "dxf", version: st.dxf_version || "R2018", base_name: ds.output.filename.replace(/\.dxf$/i, "") + "_edited", options: {} });
      return;
    }
    const a = document.createElement("a");
    a.href = `/api/datasets/${ds.id}/download`;
    a.download = ds.output.filename;
    document.body.appendChild(a); a.click(); a.remove();
    log(`Downloading ${ds.output.filename} (${fmtBytes(ds.output.size)})`, "sys", ds.name);
  }

  function logText() {
    return S.logs.map(l => `[${new Date(l.t * 1000).toISOString().replace("T", " ").slice(0, 19)}] ${l.level.toUpperCase().padEnd(7)} ${l.src ? "[" + l.src + "] " : ""}${l.msg}`).join("\n") + "\n";
  }
  function downloadLog() {
    const blob = new Blob([logText()], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `gis2cad_log_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function clearConsole() {
    S.logs = []; S.counts = { all: 0, warn: 0, error: 0 };
    logEl.innerHTML = "";
    ["#cntAll", "#cntWarn", "#cntErr"].forEach(s => { $(s).textContent = "0"; });
  }

  async function resetWorkspace() {
    const ok = await modal({
      title: "Reset workspace?",
      html: `All ${S.datasets.length} uploaded dataset(s) and every generated DXF will be <b>deleted from the server</b>, and the drawing, log and settings are cleared. This cannot be undone.`,
      ok: "Reset workspace", danger: true,
    });
    if (!ok) return;
    try {
      const data = await api("/api/workspace", { method: "DELETE" });
      S.jobs = {}; S.jobByDataset = {}; S.previews = {}; S.settings = {}; S.selection = null; S.activeId = null; S.georef = {};
      if (editor) editor.detach();
      S.datasets = [];
      viewers.input.setData(null); viewers.output.setData(null);
      clearConsole();
      banner();
      log("Workspace reset – all files removed.", "success");
      mergeDatasets(data.datasets);
      setView("input"); setMode("select");
      refreshActive();
      toast("Workspace cleared", "Ready for new files.", "success");
      status("Workspace reset");
    } catch (e) { toast("Reset failed", e.message, "error"); }
  }

  function updateSetting(key, value) {
    const ds = active();
    if (!ds) return;
    settingsFor(ds)[key] = value;
    renderSettings();
  }

  /* ---------------------------------------------------------- commands */
  const COMMANDS = [
    { name: "HELP", alias: ["?"], desc: "List all commands", run: () => showHelp() },
    { name: "UPLOAD", alias: ["OPEN", "IMPORT"], desc: "Choose GIS files to upload", run: () => $("#fileInput").click() },
    { name: "CONVERT", alias: ["RUN", "DXFOUT"], desc: "Convert the active dataset", run: () => convert(active()) },
    { name: "CONVERTALL", alias: ["BATCH"], desc: "Convert every dataset", run: () => convertAll() },
    { name: "DOWNLOAD", alias: ["SAVE"], desc: "Download the DXF (with your edits)", run: () => download(active()) },
    { name: "EXPORT", alias: ["EXP", "SAVEAS", "DWGOUT"], desc: "EXPORT [dxf|dwg|dgn|gpkg|shp|geojson|kml] – export dialog", run: a => exportDialog((a[0] || "").toLowerCase() || null) },
    { name: "DOWNLOADLOG", alias: ["SAVELOG"], desc: "Save the console log as .txt", run: () => downloadLog() },
    { name: "INSPECT", alias: ["REINSPECT"], desc: "Re-read the active input", run: () => reinspect(active()) },
    { name: "REMOVE", alias: ["RMDATA"], desc: "Remove the active dataset", run: () => removeDataset(active()) },
    { name: "RESET", alias: ["NEW", "CLEARALL"], desc: "Delete all files, clear the workspace", run: () => resetWorkspace() },
    { name: "LIST", alias: ["LS"], desc: "List datasets", run: () => S.datasets.forEach((d, i) => log(`${i + 1}. ${d.name}  [${d.kind}]  ${d.status}  ${fmtBytes(d.size)}${d.output ? "  → " + d.output.filename : ""}`, "info")) },
    { name: "USE", alias: ["SET"], desc: "USE <n|name> – activate a dataset", run: a => {
      const q = a.join(" ");
      const d = S.datasets[Number(q) - 1] || S.datasets.find(x => x.name.toLowerCase() === q.toLowerCase()) || S.datasets.find(x => x.name.toLowerCase().includes(q.toLowerCase()));
      if (d) { setActive(d.id); log(`Active dataset: ${d.name}`, "sys"); } else log(`No dataset "${q}"`, "warn");
    } },
    { name: "ZOOM", alias: ["Z"], desc: "ZOOM [E|IN|OUT|W|<factor>]", run: a => zoomCmd(a) },
    { name: "ZE", alias: ["FIT", "EXTENTS"], desc: "Zoom extents", run: () => zoomCmd(["E"]) },
    { name: "PAN", alias: ["P"], desc: "Pan mode (Esc to exit)", run: () => setMode("pan") },
    { name: "SELECT", alias: ["SEL"], desc: "Back to select mode", run: () => setMode("select") },
    { name: "INPUT", alias: ["GIS"], desc: "Show the input GIS drawing", run: () => setView("input") },
    { name: "OUTPUT", alias: ["DXF"], desc: "Show the DXF drawing", run: () => setView("output") },
    { name: "SPLIT", alias: ["COMPARE"], desc: "Input and DXF side by side", run: () => setView("split") },
    { name: "VIEW", alias: [], desc: "VIEW INPUT|OUTPUT|SPLIT", run: a => { const v = (a[0] || "").toLowerCase(); if (["input", "output", "split"].includes(v)) setView(v); else log("VIEW INPUT|OUTPUT|SPLIT", "warn"); } },
    { name: "GRID", alias: ["G"], desc: "GRID [ON|OFF]", run: a => toggle("grid", a[0]) },
    { name: "FILL", alias: [], desc: "FILL [ON|OFF] – fill closed polylines", run: a => toggle("fill", a[0]) },
    { name: "COLORS", alias: ["TINT", "COLOURS"], desc: "COLORS [ON|OFF] – tint DXF layers", run: a => toggle("colors", a[0]) },
    { name: "LAYERS", alias: ["LA", "LAYER"], desc: "Open the layer manager", run: () => showRightTab("layers") },
    { name: "LAYON", alias: [], desc: "LAYON [name|*] – turn layer(s) on", run: a => layerCmd(a, true) },
    { name: "LAYOFF", alias: [], desc: "LAYOFF <name|*> – turn layer(s) off", run: a => layerCmd(a, false) },
    { name: "LAYISO", alias: [], desc: "LAYISO <name> – isolate a layer", run: a => { const n = a.join(" "); setAllLayers(l => l.name.toLowerCase() === n.toLowerCase()); } },
    { name: "ELEV", alias: ["ELEVATION"], desc: "ELEV <field>|OFF – elevation field", run: a => {
      if (!a.length) { log(`Elevation: ${active() ? JSON.stringify(settingsFor(active()).use_elevation ? settingsFor(active()).elevation_field : "off") : "—"}`); return; }
      if (a[0].toUpperCase() === "OFF") updateSetting("use_elevation", false);
      else { updateSetting("elevation_field", a.join(" ")); updateSetting("use_elevation", true); }
      log(`Elevation set`, "sys");
    } },
    { name: "DXFVER", alias: ["VERSION"], desc: `DXFVER <${(CFG.dxfVersions || []).join("|")}>`, run: a => {
      const v = (a[0] || "").toUpperCase();
      if ((CFG.dxfVersions || []).includes(v)) { updateSetting("dxf_version", v); log(`DXF version ${v}`, "sys"); } else log(`Choose one of: ${(CFG.dxfVersions || []).join(", ")}`, "warn");
    } },
    { name: "OUTNAME", alias: [], desc: "OUTNAME <file.dxf>", run: a => { if (a.length) { updateSetting("output_name", a.join(" ")); log(`Output name ${a.join(" ")}`, "sys"); } } },
    { name: "REGEN", alias: ["RE"], desc: "Redraw the drawing", run: () => visibleViewers().forEach(v => v.render(true)) },
    { name: "CLEAR", alias: ["CLS"], desc: "Clear the console", run: () => clearConsole() },
    { name: "COPYLOG", alias: [], desc: "Copy the console to the clipboard", run: () => copyLog() },
    { name: "DEBUG", alias: [], desc: "Show/hide Python tracebacks in the log", run: () => { logEl.classList.toggle("show-debug"); log(`Tracebacks ${logEl.classList.contains("show-debug") ? "shown" : "hidden"}`, "sys"); } },
    { name: "SHORTCUTS", alias: ["KEYS"], desc: "Keyboard & mouse reference", run: () => showShortcuts() },
    // ---- editing (AutoCAD-style aliases)
    { name: "UNDO", alias: ["U"], desc: "Undo the last edit (Ctrl+Z)", run: () => editor && editor.undo() },
    { name: "REDO", alias: ["MREDO"], desc: "Redo (Ctrl+Y)", run: () => editor && editor.redo() },
    { name: "ERASE", alias: ["E", "DEL", "DELETE"], desc: "Erase the selection (Delete key)", run: () => needEditor() && editor.erase() },
    { name: "MOVE", alias: ["M"], desc: "Move the selection: base point, second point (or @dx,dy)", run: () => tool("move") },
    { name: "COPY", alias: ["CO", "CP"], desc: "Copy the selection (repeat clicks, Esc to end)", run: () => tool("copy") },
    { name: "JOIN", alias: ["J"], desc: "JOIN [fuzz] – join open polylines into one", run: a => needEditor() && editor.join(undefined, a[0] ? parseFloat(a[0]) : undefined) },
    { name: "BREAK", alias: ["BR"], desc: "Break a polyline where you click", run: () => tool("break") },
    { name: "CLOSEOPEN", alias: ["PCLOSE"], desc: "Toggle closed / open for selected polylines", run: () => needEditor() && editor.setClosed() },
    { name: "REVERSE", alias: ["REV"], desc: "Reverse polyline direction", run: () => needEditor() && editor.reverse() },
    { name: "SIMPLIFY", alias: ["SIMP", "WEED"], desc: "SIMPLIFY [tolerance] – remove redundant vertices", run: a => simplifyDialog(a[0]) },
    { name: "VADD", alias: ["ADDVERTEX"], desc: "Add vertex: click on a segment", run: () => tool("vadd") },
    { name: "VDEL", alias: ["DELVERTEX"], desc: "Delete vertex: click a vertex", run: () => tool("vdel") },
    { name: "PLINE", alias: ["PL", "LINE", "L"], desc: "Draw a polyline (Enter = finish, C = close)", run: () => tool("pline") },
    { name: "POINT", alias: ["PO"], desc: "Place points", run: () => tool("point") },
    { name: "HATCH", alias: ["H", "BH"], desc: "Hatch the selected closed polylines", run: () => hatchDialog() },
    { name: "MEASURE", alias: ["DI", "DIST", "AREA", "MEA"], desc: "Measure distance / area", run: () => tool("measure") },
    { name: "CHLAYER", alias: ["LAYMCH", "CL"], desc: "CHLAYER [name] – move the selection to a layer", run: a => a.length ? needEditor() && editor.setLayer(editor.sel(), a.join(" ")) : chlayerDialog() },
    { name: "CLAYER", alias: ["CURLAYER"], desc: "CLAYER <name> – current layer for new objects", run: a => { if (a.length && editor) { editor.currentLayer = Editor.cleanLayer(a.join(" ")); viewers.output.ensureLayer(editor.currentLayer).meta.created = true; updateEditUI(); renderLayers(); log(`Current layer: ${editor.currentLayer}`, "sys"); } } },
    { name: "SETZ", alias: ["CHZ", "ZSET"], desc: "SETZ <z> – elevation of the selection", run: a => a.length ? needEditor() && editor.setElevation(editor.sel(), parseFloat(a[0])) : setzDialog() },
    { name: "ATTR", alias: ["SETATTR"], desc: "ATTR field=value – set an attribute on the selection", run: a => { const m = a.join(" ").match(/^([^=]+)=(.*)$/); if (m && needEditor()) editor.setAttribute(editor.sel(), m[1].trim(), m[2].trim()); else attrDialog(); } },
    { name: "CLASSIFY", alias: ["RECLASS", "CLS2"], desc: "Re-classify objects to layers by attribute or contour interval", run: () => classifyDialog() },
    { name: "SELECTALL", alias: ["ALL", "AI_SELALL"], desc: "Select everything in the DXF (Ctrl+A)", run: () => selectAll() },
    { name: "SELLAYER", alias: ["SELECTSIMILAR"], desc: "Select all objects on the selected objects' layers", run: () => selectSameLayer() },
    { name: "THEME", alias: ["DARK", "LIGHT"], desc: "THEME [dark|light] – interface colours", run: a => applyTheme((a[0] || (S.theme === "dark" ? "light" : "dark")).toLowerCase()) },
    { name: "BASEMAP", alias: ["BM", "MAP"], desc: "BASEMAP [id|off] – background map", run: a => setBasemap(a[0] ? (a[0].toLowerCase() === "off" ? "none" : a[0]) : (S.basemap.id === "none" ? "esri_imagery" : "none")) },
    { name: "SNAP", alias: ["OSNAP", "OS"], desc: "Object snap on/off (F3)", run: a => toggle("snap", a[0]) },
    { name: "ORTHO", alias: [], desc: "Ortho on/off (F8)", run: a => toggle("ortho", a[0]) },
    { name: "HISTORY", alias: ["HIST"], desc: "Show the undo history", run: () => showRightTab("history") },
    { name: "ABOUT", alias: [], desc: "Engine & library versions", run: () => showAbout() },
  ];
  const HIDDEN = {
    "zoom in": () => zoomCmd(["IN"]), "zoom out": () => zoomCmd(["OUT"]), "zoom e": () => zoomCmd(["E"]), "zoom w": () => zoomCmd(["W"]),
    "view input": () => setView("input"), "view output": () => setView("output"), "view split": () => setView("split"),
    grid: () => toggle("grid"), fill: () => toggle("fill"), colors: () => toggle("colors"),
    togglecmd: () => $(".center").classList.toggle("cmd-collapsed"),
    zoomsel: () => { if (S.selection) { const v = viewers[S.selection.kind]; v.zoomToItems(S.selection.items); } },
    deselect: () => { viewers.input.select([], { silent: true }); viewers.output.select([], { silent: true }); S.selection = null; renderProps(); updateStatusBar(); },
    layers: () => showRightTab("layers"), copylog: () => copyLog(), clear: () => clearConsole(),
    select: () => { setMode("select"); if (editor) editor.cancelTool(true); updateEditUI(); },
    pan: () => setMode(viewers.input.mode === "pan" ? "select" : "pan"),
    undo: () => editor && editor.undo(), redo: () => editor && editor.redo(),
    theme: () => applyTheme(S.theme === "dark" ? "light" : "dark"), "theme dark": () => applyTheme("dark"), "theme light": () => applyTheme("light"),
    snap: () => toggle("snap"), ortho: () => toggle("ortho"), history: () => showRightTab("history"),
    exportdlg: () => exportDialog(null),
    "exportdlg dxf": () => exportDialog("dxf"), "exportdlg dwg": () => exportDialog("dwg"), "exportdlg dgn": () => exportDialog("dgn"),
    "exportdlg gpkg": () => exportDialog("gpkg"), "exportdlg shp": () => exportDialog("shp"), "exportdlg geojson": () => exportDialog("geojson"), "exportdlg kml": () => exportDialog("kml"),
    closeopen: () => needEditor() && editor.setClosed(),
  };

  function findCommand(word) {
    const w = word.toUpperCase();
    return COMMANDS.find(c => c.name === w || c.alias.includes(w));
  }

  function runCommand(text, fromUi) {
    const raw = String(text || "").trim();
    if (!raw) return;
    const key = raw.toLowerCase();
    if (!fromUi && editor && editor.tool) {
      if (editor.feedPoint(raw)) { log(raw, "cmdecho"); return; }
      if (editor.tool.key && editor.tool.key(key, viewers.output)) { log(raw, "cmdecho"); return; }
    }
    if (fromUi && HIDDEN[key]) { HIDDEN[key](); return; }
    const [word, ...args] = raw.split(/\s+/);
    const cmd = findCommand(word);
    if (!cmd) { if (HIDDEN[key]) { HIDDEN[key](); return; } log(`Unknown command "${word.toUpperCase()}".  Press F1 or type HELP.`, "warn"); return; }
    log(`${cmd.name}${args.length ? " " + args.join(" ") : ""}`, "cmdecho");
    S.lastCommand = raw;
    try {
      const r = cmd.run(args);
      if (r && r.catch) r.catch(e => log(e.message, "error"));
    } catch (e) { log(e.message, "error"); }
  }

  function zoomCmd(a) {
    const opt = (a[0] || "E").toUpperCase();
    const vs = visibleViewers();
    const main = S.view === "split" ? viewers[S.focus] : vs[0];
    if (opt === "E" || opt === "EXTENTS" || opt === "A" || opt === "ALL") { main.fit(); }
    else if (opt === "IN" || opt === "+") main.zoomBy(1.6);
    else if (opt === "OUT" || opt === "-") main.zoomBy(1 / 1.6);
    else if (opt === "W" || opt === "WINDOW") { setMode("window"); log("Drag a rectangle in the drawing (Esc to cancel).", "sys"); }
    else if (isFinite(parseFloat(opt))) main.zoomBy(parseFloat(opt.replace(/x$/i, "")));
    else log("ZOOM [E|IN|OUT|W|<factor>]", "warn");
  }

  function toggle(name, arg) {
    const v = arg ? arg.toUpperCase() === "ON" : !S.toggles[name];
    S.toggles[name] = v;
    applyToggles();
    renderLayers();
    status(`${name.toUpperCase()} ${v ? "ON" : "OFF"}`);
  }

  function layerCmd(a, on) {
    const n = a.join(" ");
    if (!n || n === "*") { setAllLayers(() => on); return; }
    const l = layerViewer().layers.find(x => x.name.toLowerCase() === n.toLowerCase());
    if (!l) { log(`No layer "${n}"`, "warn"); return; }
    setLayer(l.name, on);
  }

  async function copyLog() {
    try { await navigator.clipboard.writeText(logText()); toast("Log copied", `${S.logs.length} lines`, "success"); }
    catch (_) { toast("Copy failed", "Clipboard not available – use Save log.", "warn"); }
  }

  function showHelp() {
    modal({
      title: "Command reference",
      html: `<p>Type into the command line at the bottom, or just start typing anywhere. <b>Enter</b> or <b>Space</b> on an empty line repeats the last command. <b>Tab</b> completes.</p>
        <table>${COMMANDS.map(c => `<tr><td>${c.name}${c.alias.length ? `<span style="color:var(--text-3)"> · ${c.alias.join(" · ")}</span>` : ""}</td><td>${esc(c.desc)}</td></tr>`).join("")}</table>`,
      ok: "Close", cancel: null,
    });
  }
  function showShortcuts() {
    const rows = [
      ["Wheel", "Zoom at the cursor"], ["Middle-drag / right-drag", "Pan"], ["Double middle-click", "Zoom extents"],
      ["Click · Shift+click", "Select · add/remove from selection"], ["Drag left → right", "Window selection (objects fully inside)"], ["Drag right → left", "Crossing selection (objects touching)"],
      ["Drag a grip", "Move that vertex"], ["Right-click / Esc", "Finish tool · clear selection"],
      ["Ctrl+Z · Ctrl+Y", "Undo · Redo"], ["Delete", "Erase selection"], ["Ctrl+A", "Select all (DXF)"], ["F3 · F8", "Snap · Ortho"], ["Ctrl+Shift+S", "Export dialog"],
      ["Typing x,y or @dx,dy", "Enter a point while a tool runs"],
      ["Pinch (touch)", "Zoom"], ["1 · 2 · 3", "Input · DXF · Split view"], ["+ / −", "Zoom in / out"],
      ["F1", "Command reference"], ["F7", "Grid on/off"], ["Ctrl+O", "Upload"], ["Ctrl+S", "Download DXF"], ["Ctrl+Enter", "Convert"], ["Ctrl+9", "Command line on/off"],
      ["Any letter", "Starts typing a command"],
    ];
    modal({ title: "Keyboard & mouse", html: `<table>${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join("")}</table>`, ok: "Close", cancel: null });
  }
  function showAbout() {
    const v = S.versions;
    modal({
      title: `About – ${CFG.appName || "GIS to CAD File Converter"}`,
      html: `<p>Conversions run your <code>converter.py</code> (GIS TO DXF CONVERTER ENGINE) unchanged: <code>convert_gis_to_dxf()</code> reads SHP / GPKG / GeoJSON with geopandas, keeps the original coordinates (no reprojection), writes LWPOLYLINE / POINT entities per layer with elevation, and stores every attribute as XDATA <code>GIS_ATTRIBUTES</code>.</p>
        <p>The DXF view is drawn by reading the generated file back with ezdxf, so it shows what AutoCAD will open.</p>
        <table>${Object.entries(v).map(([k, x]) => `<tr><td>${esc(k)}</td><td>${x ? esc(x) : '<span style="color:var(--err)">not found</span>'}</td></tr>`).join("")}</table>`,
      ok: "Close", cancel: null,
    });
  }

  /* -------------------------------------------------------- right tabs */
  function showRightTab(name) {
    $$(".rtabs button").forEach(b => b.classList.toggle("on", b.dataset.rtab === name));
    $("#rtabProps").hidden = name !== "props";
    $("#rtabLayers").hidden = name !== "layers";
    $("#rtabHistory").hidden = name !== "history";
    if (name === "layers") renderLayers();
    if (name === "history") renderHistory();
  }

  function banner() {
    log(`${CFG.appName || "GIS to CAD File Converter"} – conversion engine: converter.py (convert_gis_to_dxf)`, "sys");
    log("Drop GIS files on the Project Browser, or type UPLOAD.  HELP lists every command.", "sys");
  }

  /* ========================================================== editing */
  let editor = null;
  const basemaps = {};

  function editHooks() {
    return {
      viewer: viewers.output,
      log: (m, lvl) => log(m, lvl || "edit"),
      status, toast,
      prompt: text => { $("#cmdPrompt").textContent = text || "Command:"; },
      onChange: (ed, toolOnly) => onEditChange(ed, toolOnly),
      saveEdits: diff => saveEdits(diff),
    };
  }

  async function attachEditor(ds) {
    if (!viewers.output.data) { editor.detach(); updateEditUI(); return; }
    let saved = null;
    try { saved = (await api(`/api/datasets/${ds.id}/edits`)).edits; } catch (_) {}
    const n = editor.attach(saved && saved.diff);
    S.editsSaved = !!n;
    if (n) { log(`Restored ${n} saved edit(s) on the DXF.`, "edit", ds.name); toast("Edits restored", `${n} manual edit(s) from your last session.`, "info"); }
    updateEditUI(); renderHistory();
  }

  async function saveEdits(diff) {
    const ds = active();
    if (!ds || !ds.output || !editor.active) return;
    try { await api(`/api/datasets/${ds.id}/edits`, { method: "POST", json: { diff } }); S.editsSaved = true; updateEditUI(); }
    catch (e) { log(`Could not save edits: ${e.message}`, "warn"); }
  }

  function onEditChange(ed, toolOnly) {
    if (!toolOnly) S.editsSaved = false;
    if (S.selection && S.selection.kind === "output") {
      S.selection.items = [...viewers.output.selection];
      if (!S.selection.items.length) S.selection = null;
      else S.selection.item = S.selection.items[0];
    }
    updateEditUI();
    if (!toolOnly) { renderHistory(); renderLayers(); renderProps(); updateStatusBar(); }
  }

  function updateEditUI() {
    const ed = editor, on = !!(ed && ed.active);
    $("#qatUndo").disabled = !(ed && ed.canUndo);
    $("#qatRedo").disabled = !(ed && ed.canRedo);
    $$('[data-edit-need="undo"]').forEach(b => { b.disabled = !(ed && ed.canUndo); });
    $$('[data-edit-need="redo"]').forEach(b => { b.disabled = !(ed && ed.canRedo); });
    const n = on ? ed.changeCount : 0;
    const sb = $("#sbEdits");
    sb.textContent = on ? (n ? `${n} edit${n === 1 ? "" : "s"}${S.editsSaved ? " · saved" : " · saving…"}` : "No edits") : "Editing off";
    sb.classList.toggle("saved", !!S.editsSaved || !n);
    $("#vpEditBadge").textContent = n ? `✎ ${n} EDITED` : "";
    const ds = active();
    $("#editHint").textContent = on ? (ed.tool ? "" : "") : (ds && ds.output ? "" : "Edit tools work on the DXF after Convert");
    $$("[data-edit-tool]").forEach(b => b.classList.toggle("active-tool", !!(ed && (ed.toolName === b.dataset.editTool || (!ed.tool && b.dataset.editTool === "select" && on)))));
    $("#vpOutput").classList.toggle("tool-on", !!(ed && ed.tool));
    $("#histCount").textContent = ed && on ? ed.index : 0;
    fillCurLayer();
  }

  function fillCurLayer() {
    const sel = $("#curLayer");
    if (!sel) return;
    const on = editor && editor.active;
    sel.disabled = !on;
    if (!on) { sel.innerHTML = "<option>—</option>"; return; }
    const names = viewers.output.layers.filter(l => l.entities || l.meta.created).map(l => l.name);
    if (!names.includes(editor.currentLayer)) names.push(editor.currentLayer);
    sel.innerHTML = names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join("") + `<option value="__new">＋ New layer…</option>`;
    sel.value = editor.currentLayer;
  }

  function renderHistory() {
    const el = $("#histList");
    if (!el) return;
    const ed = editor;
    if (!ed || !ed.active) { el.innerHTML = `<div class="hist-empty">Convert a dataset, then edit the DXF – every step appears here and can be undone.</div>`; return; }
    if (!ed.history.length) { el.innerHTML = `<div class="hist-empty">No edits in this session yet.</div>`; return; }
    el.innerHTML = `<div class="hrow ${ed.index === 0 ? "cur" : ""}" data-hist="0"><span class="n">0</span><span class="l">Start of session</span><span class="c"></span></div>`
      + ed.history.map((h, i) => `<div class="hrow ${i + 1 === ed.index ? "cur" : ""} ${i + 1 > ed.index ? "undone" : ""}" data-hist="${i + 1}"><span class="n">${i + 1}</span><span class="l">${esc(h.label)}</span><span class="c">${h.count}</span></div>`).join("");
  }

  function needEditor() {
    if (!editor || !editor.active) { toast("Convert first", "Editing works on the converted DXF drawing.", "warn"); return false; }
    if (S.view === "input") setView("output");
    else if (S.view === "split") setFocus("output");
    return true;
  }
  function tool(name) { if (!needEditor()) return; editor.startTool(name); updateEditUI(); }

  function selectAll() {
    if (!needEditor()) return;
    viewers.output.select(viewers.output.allItems(it => it.layer.visible), {});
    status(`${viewers.output.selection.size} objects selected`);
  }
  function selectSameLayer() {
    if (!needEditor()) return;
    const layers = new Set(editor.sel().map(i => i.layer));
    if (!layers.size) { toast("Select an object first", "Then Same layer selects everything on its layer.", "warn"); return; }
    viewers.output.select(viewers.output.allItems(it => layers.has(it.layer)), {});
  }

  /* form dialogs -------------------------------------------------------- */
  function fieldHtml(f) {
    const id = `mf_${f.name}`;
    const wrap = html => (f.show ? `<div class="mf-wrap" data-show="${f.show}">${html}</div>` : html);
    if (f.type === "note") return wrap(`<div class="mf-note ${f.warn ? "warn" : ""}">${f.html}</div>`);
    if (f.type === "section") return wrap(`<div class="mf-section">${esc(f.label)}</div>`);
    if (f.type === "grid") return wrap(`<div class="mf-grid">${f.fields.map(fieldHtml).join("")}</div>`);
    if (f.type === "checkbox") return wrap(`<label class="mf chk"><input type="checkbox" id="${id}" ${f.value ? "checked" : ""}><span>${esc(f.label)}</span></label>`);
    if (f.type === "select") return wrap(`<label class="mf"><span>${esc(f.label)}</span><select id="${id}">${f.options.map(o => { const [v, l, dis] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${String(v) === String(f.value) ? "selected" : ""} ${dis ? "disabled" : ""}>${esc(l)}</option>`; }).join("")}</select>${f.hint ? `<span class="hint">${f.hint}</span>` : ""}</label>`);
    if (f.type === "multi") return wrap(`<div class="mf"><span>${esc(f.label)}</span><div class="mf-multi" id="${id}">${f.options.map(o => `<label><input type="checkbox" value="${esc(o)}" ${(f.value || []).includes(o) ? "checked" : ""}>${esc(o)}</label>`).join("") || '<span class="hint">none</span>'}</div></div>`);
    const list = f.list ? `<datalist id="${id}_dl">${f.list.map(v => `<option value="${esc(v)}">`).join("")}</datalist>` : "";
    return wrap(`<label class="mf"><span>${esc(f.label)}</span><input type="${f.type === "number" ? "number" : "text"}" id="${id}" value="${esc(f.value == null ? "" : f.value)}" step="any" placeholder="${esc(f.placeholder || "")}" ${f.list ? `list="${id}_dl"` : ""}>${list}${f.hint ? `<span class="hint">${f.hint}</span>` : ""}</label>`);
  }
  function readFields(fields, out) {
    for (const f of fields) {
      if (f.type === "grid") { readFields(f.fields, out); continue; }
      if (!f.name) continue;
      const el = document.getElementById(`mf_${f.name}`);
      if (!el) continue;
      out[f.name] = f.type === "checkbox" ? el.checked : f.type === "multi" ? [...el.querySelectorAll("input:checked")].map(i => i.value) : f.type === "number" ? parseFloat(el.value) : el.value;
    }
    return out;
  }
  async function formModal(title, fields, okText, onOpen) {
    const ok = await modal({ title, html: `<form class="mform" onsubmit="return false">${fields.map(fieldHtml).join("")}</form>`, ok: okText || "OK", onOpen });
    return ok ? readFields(fields, {}) : null;
  }
  const showBy = (selector, test) => body => {
    const ctl = body.querySelector(selector);
    const upd = () => body.querySelectorAll("[data-show]").forEach(el => { el.hidden = !test(el.dataset.show, ctl.value); });
    ctl.addEventListener("change", upd); upd();
  };

  function layerNames() { return viewers.output.layers.filter(l => l.entities || l.meta.created).map(l => l.name); }

  async function chlayerDialog() {
    if (!needEditor()) return;
    const items = editor.sel();
    if (!items.length) { toast("Select objects first", "", "warn"); return; }
    const r = await formModal(`Change layer – ${items.length} object(s)`, [
      { type: "text", name: "layer", label: "Target layer (existing or new)", value: editor.currentLayer, list: layerNames() },
      { type: "note", html: "Use this to fix misclassified features. Attributes stay with each object." },
    ], "Move to layer");
    if (r && r.layer.trim()) editor.setLayer(items, r.layer.trim());
  }

  async function setzDialog() {
    if (!needEditor()) return;
    const items = editor.sel();
    if (!items.length) { toast("Select objects first", "", "warn"); return; }
    const r = await formModal(`Elevation – ${items.length} object(s)`, [{ type: "number", name: "z", label: "Elevation (Z)", value: items[0].z || 0 }], "Set elevation");
    if (r && isFinite(r.z)) editor.setElevation(items, r.z);
  }

  async function attrDialog() {
    if (!needEditor()) return;
    const items = editor.sel();
    if (!items.length) { toast("Select objects first", "", "warn"); return; }
    const fields = ((active().info || {}).fields || []).map(f => f.name);
    const r = await formModal(`Attribute – ${items.length} object(s)`, [
      { type: "text", name: "field", label: "Field (existing or new)", value: fields[0] || "", list: fields },
      { type: "text", name: "value", label: "Value", value: "" },
      { type: "note", html: "Written to the GIS_ATTRIBUTES XDATA on export. Numeric fields stay numeric." },
    ], "Set attribute");
    if (r && r.field.trim()) editor.setAttribute(items, r.field.trim(), r.value);
  }

  async function simplifyDialog(arg) {
    if (!needEditor()) return;
    const items = editor.sel().filter(i => i.type === "path");
    if (!items.length) { toast("Select polylines first", "", "warn"); return; }
    let tol = parseFloat(arg);
    if (!(tol > 0)) {
      const b = viewers.output.extents(false);
      const guess = b ? Number(((b[2] - b[0]) / 5000).toPrecision(1)) : 0.1;
      const r = await formModal(`Simplify – ${items.length} polyline(s)`, [
        { type: "number", name: "tol", label: "Tolerance (drawing units)", value: guess },
        { type: "note", html: "Douglas–Peucker: removes vertices that deviate less than the tolerance from the line. One undo step." },
      ], "Simplify");
      if (!r) return;
      tol = r.tol;
    }
    if (tol > 0) editor.simplify(items, tol);
  }

  async function hatchDialog() {
    if (!needEditor()) return;
    const items = editor.sel().filter(i => i.type === "path" && i.closed);
    if (!items.length) { toast("Select closed polylines", "Hatch needs closed boundaries – use Close/Open first.", "warn"); return; }
    const pats = (S.caps && S.caps.hatch_patterns) || ["SOLID", "ANSI31", "ANSI37", "NET", "DOTS"];
    const colors = [[256, "ByLayer"], [1, "1 Red"], [2, "2 Yellow"], [3, "3 Green"], [4, "4 Cyan"], [5, "5 Blue"], [6, "6 Magenta"], [7, "7 White/Black"], [8, "8 Dark grey"], [9, "9 Light grey"], [30, "30 Orange"], [94, "94 Dark green"], [150, "150 Sky blue"]];
    const r = await formModal(`Hatch – ${items.length} boundary(ies)`, [
      { type: "select", name: "pattern", label: "Pattern", value: "ANSI31", options: pats },
      { type: "grid", fields: [{ type: "number", name: "scale", label: "Pattern scale", value: 1 }, { type: "select", name: "color", label: "Colour", value: 256, options: colors }] },
      { type: "text", name: "layer", label: "Layer", value: items[0].layer.name + "-HATCH", list: layerNames() },
      { type: "note", html: "Inner boundaries become islands (AutoCAD 'normal' style)." },
    ], "Hatch");
    if (r) editor.hatch(items, { pattern: r.pattern, scale: r.scale || 1, color: parseInt(r.color, 10) || 256 }, r.layer.trim() || "HATCH");
  }

  async function classifyDialog() {
    if (!needEditor()) return;
    const ds = active(), v = viewers.output, sel = editor.sel();
    const fields = ((ds.info || {}).fields || []).map(f => f.name);
    const layers = layerNames();
    const r = await formModal("Re-classify objects", [
      { type: "select", name: "mode", label: "Method", value: "field", options: [["field", "By attribute value  →  one layer per value"], ["contour", "Contours  →  major / minor by elevation interval"]] },
      { type: "select", name: "scope", label: "Objects", value: sel.length ? "sel" : "layer", options: [["sel", `Selected objects (${sel.length})`, !sel.length], ["layer", "All objects on one layer"], ["all", "All objects in the drawing"]] },
      { type: "select", name: "src", label: "Layer (when 'one layer')", value: layers[0], options: layers },
      { type: "select", name: "field", label: "Attribute field", show: "field", value: fields[0], options: fields.length ? fields : [["", "no fields", true]] },
      { type: "text", name: "prefix", label: "Layer name prefix (optional)", show: "field", value: "", placeholder: "e.g. LULC_" },
      { type: "grid", show: "contour", fields: [{ type: "number", name: "interval", label: "Major every (elevation)", value: 5 }, { type: "number", name: "tol", label: "Tolerance", value: 0.001 }] },
      { type: "grid", show: "contour", fields: [{ type: "text", name: "major", label: "Major layer", value: "CONTOUR_MAJOR" }, { type: "text", name: "minor", label: "Minor layer", value: "CONTOUR_MINOR" }] },
      { type: "note", html: "Objects keep their attributes. The whole classification is one undo step." },
    ], "Classify", showBy("#mf_mode", (show, mode) => show === mode));
    if (!r) return;
    const items = r.scope === "sel" ? sel : r.scope === "layer" ? v.allItems(it => it.layer.name === r.src) : v.allItems();
    let groups = null;
    if (r.mode === "contour") {
      const I = r.interval, tol = Math.abs(r.tol || 0);
      if (!(I > 0)) { toast("Interval must be > 0", "", "warn"); return; }
      groups = editor.classify(items.filter(it => it.type === "path" || it.type === "point"),
        it => (Math.abs((it.z || 0) - Math.round((it.z || 0) / I) * I) <= tol + 1e-9 ? r.major : r.minor), `Classify contours (major every ${I})`);
    } else {
      if (!r.field) return;
      status(`Reading ${r.field} values…`);
      const data = await api(`/api/datasets/${ds.id}/attribute-values?field=${encodeURIComponent(r.field)}`);
      const vals = data.values;
      groups = editor.classify(items, it => {
        const x = it.attrs && r.field in it.attrs ? it.attrs[r.field] : vals[editor.attrsSource(it)];
        return x === undefined || x === null || x === "" ? null : (r.prefix || "") + String(x);
      }, `Classify by ${r.field}`);
    }
    if (groups) {
      log(`Classified into ${groups.size} layer(s): ` + [...groups].map(([k, list]) => `${k} (${list.length})`).join(", "), "success");
      showRightTab("layers");
    }
  }

  /* layer colour picker ---------------------------------------------- */
  function showAciPop(anchor, layerName) {
    const pop = $("#aciPop");
    const l = viewers.output.getLayer(layerName);
    pop.innerHTML = `<div class="ttl">DXF colour for <b>${esc(layerName)}</b> (ACI)</div>
      <div class="cells">${window.ACI.picker.map(i => `<button style="background:${window.ACI.hex(i)}" title="${esc(window.ACI.name(i))}" data-aci-pick="${i}"></button>`).join("")}</div>
      <div class="num">ACI <input type="number" min="1" max="255" id="aciNum" value="${(l && l.meta.aci) || 7}"><button class="btn sm" data-aci-pick="num">Set</button></div>`;
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.min(window.innerWidth - 240, r.left - 200)}px`;
    pop.style.top = `${Math.min(window.innerHeight - 200, r.bottom + 4)}px`;
    pop.hidden = false;
    pop.onclick = e => {
      const b = e.target.closest("[data-aci-pick]");
      if (!b) return;
      const aci = b.dataset.aciPick === "num" ? parseInt($("#aciNum").value, 10) : parseInt(b.dataset.aciPick, 10);
      if (aci >= 1 && aci <= 255) editor.layerColor(layerName, aci);
      pop.hidden = true;
    };
  }

  /* theme & basemap ---------------------------------------------------- */
  function applyTheme(t) {
    if (t !== "light" && t !== "dark") t = "dark";
    S.theme = t;
    document.documentElement.dataset.theme = t;
    if (viewers.input) [viewers.input, viewers.output].forEach(v => v.setOptions({ theme: t }));
    $$("[data-theme-set]").forEach(b => b.classList.toggle("on", b.dataset.themeSet === t));
    try { localStorage.setItem("gis2cad.theme", t); } catch (_) {}
    if (viewers.output) renderLayers();
  }

  function fillBasemaps() {
    const sel = $("#basemapSel");
    const list = (S.caps && S.caps.basemaps) || [];
    sel.innerHTML = `<option value="none">Off</option>` + list.map(b => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join("");
    sel.value = list.some(b => b.id === S.basemap.id) ? S.basemap.id : "none";
    $("#basemapOpacity").value = Math.round((S.basemap.opacity || 1) * 100);
  }

  function setBasemap(id) {
    const list = (S.caps && S.caps.basemaps) || [];
    if (id !== "none" && !list.some(b => b.id === id)) { log(`Unknown basemap "${id}". Options: off, ${list.map(b => b.id).join(", ")}`, "warn"); return; }
    S.basemap.id = id;
    $("#basemapSel").value = id;
    updateBasemap();
  }

  async function updateBasemap() {
    if (!basemaps.input) return;
    const ds = active();
    const prov = ((S.caps && S.caps.basemaps) || []).find(b => b.id === S.basemap.id) || null;
    let grid = null;
    if (prov && ds && ds.info) {
      let g = S.georef[ds.id];
      if (g === undefined) {
        try { g = await api(`/api/datasets/${ds.id}/georef`); } catch (e) { g = { error: e.message }; }
        S.georef[ds.id] = g;
        if (g.error) { toast("Background map unavailable", g.error, "warn"); log(`Basemap: ${g.error}`, "warn"); }
      }
      if (!g.error) grid = g;
    }
    for (const k of ["input", "output"]) {
      basemaps[k].set(grid ? prov : null, grid);
      basemaps[k].opacity = S.basemap.opacity || 1;
      viewers[k].render(true);
    }
    $$(".vp-attrib").forEach(el => { el.textContent = grid ? prov.attribution : ""; });
    const crs = ds && ds.info && ds.info.crs;
    $("#basemapNote").textContent = prov ? (grid ? `Aligned to ${crs ? (crs.epsg ? "EPSG:" + crs.epsg : crs.name) : "dataset CRS"} · needs internet` : (ds ? "No CRS – can't align" : "Load a dataset")) : "Aligned to the dataset CRS · needs internet";
    try { localStorage.setItem("gis2cad.basemap", JSON.stringify(S.basemap)); } catch (_) {}
  }

  /* export ------------------------------------------------------------- */
  function renderToolStatus() {
    const c = S.caps;
    if (!c) return;
    $("#toolStatus").innerHTML = `
      <span class="${c.oda ? "ok" : "no"}">${c.oda ? "✔" : "✖"} ODA File Converter – DWG${c.oda ? " found" : " not installed"}</span>
      <span class="${c.ogr2ogr ? "ok" : "no"}">${c.ogr2ogr ? "✔" : "◐"} ogr2ogr – DGN levels${c.ogr2ogr ? " found" : " (basic DGN only)"}</span>
      <span class="ok">✔ DXF R2000–R2018 · GeoPackage · SHP · GeoJSON · KML</span>`;
  }

  async function exportDialog(preset) {
    const ds = active();
    if (!ds || !ds.output) { toast("Convert first", "Export works on the converted (and edited) drawing.", "warn"); return; }
    const caps = S.caps || { formats: [{ id: "dxf", label: "AutoCAD DXF", kind: "cad", available: true }], versions: [{ id: "R2018", label: "AutoCAD 2018", native: true }] };
    const fmts = caps.formats, vers = caps.versions;
    const st = settingsFor(ds);
    const labelLayers = viewers.output.layers.filter(l => l.entities && l.items.some(it => it.type === "path" && !it.deleted)).map(l => l.name);
    const withZ = labelLayers.filter(n => viewers.output.getLayer(n).items.some(it => it.type === "path" && !it.deleted && it.z));
    const b = viewers.output.extents(false);
    const h = b ? Number((Math.max(b[2] - b[0], b[3] - b[1]) / 400).toPrecision(1)) : 1;
    const nEdits = editor && editor.active ? editor.changeCount : 0;
    const r = await formModal("Export drawing", [
      { type: "select", name: "format", label: "Format", value: preset || "dxf", options: fmts.map(f => [f.id, f.label + (f.available ? "" : "  – tool not installed")]) },
      { type: "select", name: "version", label: "CAD version", show: "cadver", value: st.dxf_version || "R2018", options: vers.map(v => [v.id, v.label, !v.native && !caps.oda]),
        hint: "One format serves several AutoCAD releases – e.g. the 2018 format opens in AutoCAD 2018 to 2026." },
      { type: "text", name: "base", label: "File name (without extension)", value: `${ds.name}_Output${nEdits ? "_edited" : ""}` },
      { type: "section", label: "Contour labels", show: "labels" },
      { type: "checkbox", name: "labels", label: "Add elevation labels (TEXT) to contour polylines", show: "labels", value: false },
      { type: "multi", name: "labelLayers", label: "Label these layers", show: "labels", options: labelLayers, value: withZ.length ? withZ : labelLayers.slice(0, 1) },
      { type: "grid", show: "labels", fields: [{ type: "number", name: "height", label: "Text height (drawing units)", value: h }, { type: "number", name: "decimals", label: "Decimals", value: 0 }] },
      { type: "note", show: "dwg", warn: !caps.oda, html: caps.oda ? "DWG is written by the ODA File Converter installed on this PC." : "DWG export needs the free <b>ODA File Converter</b> from opendesign.com. Install it and restart the app." },
      { type: "note", show: "dgn", html: "MicroStation <b>DGN V7</b>: every DXF layer becomes a DGN level (a level table CSV comes with it). DGN V7 can't store attributes. For <b>DGN V8</b>, open the exported DWG/DXF in MicroStation and save as V8." + (caps.ogr2ogr ? "" : "<br><b>Tip:</b> install QGIS so layers keep separate levels and colours.") },
      { type: "note", show: "gis", html: "Exports the corrected drawing back to GIS with all attributes, one layer per DXF layer. GeoJSON and KML are reprojected to WGS84." },
      { type: "note", html: nEdits ? `<b>${nEdits}</b> manual edit(s) are applied to the export.` : "No manual edits – the converted drawing is exported as it is." },
    ], "Export", showBy("#mf_format", (show, f) => {
      const kind = (fmts.find(x => x.id === f) || {}).kind;
      return show === f || (show === "cadver" && (f === "dxf" || f === "dwg")) || (show === "labels" && (f === "dxf" || f === "dwg")) || (show === "gis" && kind === "gis");
    }));
    if (!r) return;
    const fmt = fmts.find(f => f.id === r.format);
    if (fmt && !fmt.available) { toast(`${fmt.label} not available`, "Install the tool shown in the Export tab, then restart the app.", "error"); return; }
    startExport({
      format: r.format, version: r.version, base_name: r.base,
      options: { labels: { enabled: !!r.labels && (r.format === "dxf" || r.format === "dwg"), layers: r.labelLayers || [], height: r.height || 1, decimals: r.decimals || 0 } },
    });
  }

  async function startExport(req) {
    const ds = active();
    if (!ds) return;
    req.diff = editor && editor.active ? editor.diff() : null;
    try {
      const data = await api(`/api/datasets/${ds.id}/export`, { method: "POST", json: req });
      log(`Export started: ${req.format.toUpperCase()}${req.format === "dxf" || req.format === "dwg" ? " " + req.version : ""} → ${req.base_name}`, "sys", ds.name);
      status("Exporting…");
      watchJob(data.job.id, ds.id);
    } catch (e) { toast("Export failed", e.message, "error"); log(`Export failed: ${e.message}`, "error", ds.name); }
  }

  function onExportDone(job, dataset) {
    if (job.status !== "done" || !job.result) {
      toast("Export failed", (job.error || "").split("\n")[0], "error");
      status("Export failed");
      return;
    }
    const files = job.result.files || [];
    if (files.length) {
      const a = document.createElement("a");
      a.href = `/api/datasets/${job.dataset_id}/exports/${encodeURIComponent(files[0].name)}`;
      a.download = files[0].name;
      document.body.appendChild(a); a.click(); a.remove();
    }
    toast("Export ready", files.map(f => `${f.name} (${fmtBytes(f.size)})`).join(" · "), "success");
    status(`Exported ${files.map(f => f.name).join(", ")}`);
    if (dataset) upsertDataset(dataset);
    renderProps();
  }

  function bindEditing() {
    // ribbon tabs
    $$("#ribbonTabs [data-ribbon]").forEach(b => b.addEventListener("click", () => {
      $$("#ribbonTabs [data-ribbon]").forEach(x => x.classList.toggle("on", x === b));
      $$(".ribbon[data-panel]").forEach(p => { p.hidden = p.dataset.panel !== b.dataset.ribbon; });
      if (b.dataset.ribbon === "edit" && editor && editor.active && S.view === "input") setView("output");
    }));
    // basemap controls
    $("#basemapSel").addEventListener("change", e => setBasemap(e.target.value));
    $("#basemapOpacity").addEventListener("input", e => {
      S.basemap.opacity = e.target.value / 100;
      for (const k of ["input", "output"]) { basemaps[k].opacity = S.basemap.opacity; viewers[k].render(false); }
      try { localStorage.setItem("gis2cad.basemap", JSON.stringify(S.basemap)); } catch (_) {}
    });
    // current layer
    $("#curLayer").addEventListener("change", async e => {
      if (e.target.value === "__new") {
        const r = await formModal("New layer", [{ type: "text", name: "name", label: "Layer name", value: "" }], "Create");
        if (r && r.name.trim()) { editor.currentLayer = Editor.cleanLayer(r.name); viewers.output.ensureLayer(editor.currentLayer).meta.created = true; }
      } else editor.currentLayer = e.target.value;
      updateEditUI(); renderLayers();
    });
    // layer list: colour + current
    $("#layerList").addEventListener("click", e => {
      const sw = e.target.closest("[data-aci]");
      if (sw) { e.stopPropagation(); showAciPop(sw, sw.dataset.aci); return; }
      const cur = e.target.closest("[data-current]");
      if (cur) { e.stopPropagation(); editor.currentLayer = cur.dataset.current; updateEditUI(); renderLayers(); status(`Current layer: ${editor.currentLayer}`); }
    }, true);
    document.addEventListener("pointerdown", e => { if (!e.target.closest("#aciPop") && !e.target.closest("[data-aci]")) $("#aciPop").hidden = true; });
    // history
    $("#histList").addEventListener("click", e => { const row = e.target.closest("[data-hist]"); if (row && editor) editor.jump(parseInt(row.dataset.hist, 10)); });
    // edit panel in properties
    $("#rtabProps").addEventListener("click", e => {
      const b = e.target.closest("[data-edit]");
      if (!b || !editor) return;
      e.stopPropagation();
      const items = editor.sel();
      const act = b.dataset.edit;
      if (act === "layer") { const v = $("#epLayer").value.trim(); if (v) editor.setLayer(items, v); }
      else if (act === "z") { const z = parseFloat($("#epZ").value); if (isFinite(z)) editor.setElevation(items, z); else toast("Enter a number", "", "warn"); }
      else if (act === "attr") { const f = $("#epField").value.trim(); if (f) editor.setAttribute(items, f, $("#epValue").value); }
      else if (act === "erase") editor.erase(items);
      else if (act === "join") editor.join(items);
      else if (act === "closeopen") editor.setClosed(items);
      else if (act === "reverse") editor.reverse(items);
      else if (act === "hatch") hatchDialog();
      else if (act === "sellayer") selectSameLayer();
      else if (act === "move" || act === "copy") tool(act);
    });
    $("#rtabProps").addEventListener("keydown", e => {
      if (e.key !== "Enter") return;
      const map = { epLayer: "layer", epZ: "z", epValue: "attr" };
      const act = map[e.target.id];
      if (act) { e.preventDefault(); const btn = $(`[data-edit="${act}"]`); if (btn) btn.click(); }
    });
  }

  /* ----------------------------------------------------------- binding */
  function bind() {
    // generic [data-cmd] buttons
    document.addEventListener("click", e => {
      const b = e.target.closest("[data-cmd]");
      if (b && !b.disabled) {
        $$(".menu.open").forEach(m => m.classList.remove("open"));
        runCommand(b.dataset.cmd, true);
      }
    });

    // menus
    $$(".menu-btn").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        const m = btn.parentElement, open = m.classList.contains("open");
        $$(".menu.open").forEach(x => x.classList.remove("open"));
        if (!open) m.classList.add("open");
      });
      btn.addEventListener("mouseenter", () => {
        if ($$(".menu.open").length && !btn.parentElement.classList.contains("open")) {
          $$(".menu.open").forEach(x => x.classList.remove("open"));
          btn.parentElement.classList.add("open");
        }
      });
    });
    document.addEventListener("click", e => { if (!e.target.closest(".menu")) $$(".menu.open").forEach(m => m.classList.remove("open")); });

    // view tabs
    $$(".vtab").forEach(b => b.addEventListener("click", () => setView(b.dataset.view)));

    // dataset list
    $("#dsList").addEventListener("click", e => {
      const rm = e.target.closest("[data-remove]");
      if (rm) { e.stopPropagation(); const d = S.datasets.find(x => x.id === rm.dataset.remove); removeDataset(d).catch(er => toast("Remove failed", er.message, "error")); return; }
      const card = e.target.closest(".ds");
      if (card) setActive(card.dataset.id);
    });

    // upload
    const input = $("#fileInput");
    $("#browseBtn").addEventListener("click", e => { e.stopPropagation(); input.click(); });
    $("#dropzone").addEventListener("click", () => input.click());
    $("#dropzone").addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    input.addEventListener("change", () => { uploadFiles(input.files); input.value = ""; });
    let dragDepth = 0;
    const isFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
    window.addEventListener("dragenter", e => { if (!isFiles(e)) return; e.preventDefault(); dragDepth++; $("#dragVeil").hidden = false; $("#dropzone").classList.add("drag"); });
    window.addEventListener("dragover", e => { if (isFiles(e)) e.preventDefault(); });
    window.addEventListener("dragleave", e => { if (!isFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) { $("#dragVeil").hidden = true; $("#dropzone").classList.remove("drag"); } });
    window.addEventListener("drop", async e => {
      if (!isFiles(e)) return;
      e.preventDefault(); dragDepth = 0; $("#dragVeil").hidden = true; $("#dropzone").classList.remove("drag");
      uploadFiles(await filesFromDataTransfer(e.dataTransfer));
    });

    // settings
    $("#setElevField").addEventListener("change", e => updateSetting("elevation_field", e.target.value));
    $("#setUseElev").addEventListener("change", e => updateSetting("use_elevation", e.target.checked));
    $("#setDxfVersion").addEventListener("change", e => updateSetting("dxf_version", e.target.value));
    $("#setOutName").addEventListener("change", e => updateSetting("output_name", e.target.value.trim()));

    // right tabs & layers
    $$(".rtabs button").forEach(b => b.addEventListener("click", () => showRightTab(b.dataset.rtab)));
    $("#layerFilter").addEventListener("input", renderLayers);
    $$("[data-lcmd]").forEach(b => b.addEventListener("click", () => {
      const c = b.dataset.lcmd;
      setAllLayers(c === "on" ? () => true : c === "off" ? () => false : l => !l.visible);
    }));
    const ll = $("#layerList");
    ll.addEventListener("click", e => {
      const eye = e.target.closest("[data-eye]");
      if (eye) { const l = layerViewer().layers.find(x => x.name === eye.dataset.eye); if (l) setLayer(l.name, !l.visible); return; }
      const z = e.target.closest("[data-zoomlayer]");
      if (z) layerViewer().zoomToLayer(z.dataset.zoomlayer);
    });
    ll.addEventListener("dblclick", e => {
      const row = e.target.closest("[data-layer]");
      if (!row) return;
      const name = row.dataset.layer;
      setAllLayers(l => l.name === name || cleanLayerName(l.name) === cleanLayerName(name));
      log(`Isolated layer ${name}`, "sys");
    });

    // collapsible property sections
    $("#rtabProps").addEventListener("click", e => { const h = e.target.closest(".psec-h"); if (h) h.parentElement.classList.toggle("closed"); });

    // log filter
    $$("#logFilter button").forEach(b => b.addEventListener("click", () => {
      $$("#logFilter button").forEach(x => x.classList.toggle("on", x === b));
      logEl.dataset.filter = b.dataset.level;
    }));

    // command line resize
    $("#cmdResize").addEventListener("pointerdown", e => {
      const center = $(".center");
      if (center.classList.contains("cmd-collapsed")) return;
      const startY = e.clientY, startH = $("#cmdPanel").getBoundingClientRect().height;
      const move = ev => { const h = Math.max(90, Math.min(window.innerHeight * 0.6, startH - (ev.clientY - startY))); document.documentElement.style.setProperty("--cmd-h", `${h}px`); };
      const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
    });

    // command input
    const ci = $("#cmdInput"), sug = $("#cmdSuggest");
    let sugIndex = -1;
    const suggestions = () => {
      const w = ci.value.trim().split(/\s+/)[0].toUpperCase();
      if (!w || ci.value.includes(" ")) return [];
      return COMMANDS.filter(c => c.name.startsWith(w) || c.alias.some(a => a.startsWith(w))).slice(0, 8);
    };
    const renderSug = () => {
      const list = suggestions();
      sug.hidden = !list.length;
      sug.innerHTML = list.map((c, i) => `<div class="${i === sugIndex ? "on" : ""}" data-sug="${c.name}"><b>${c.name}</b><span>${esc(c.desc)}</span></div>`).join("");
    };
    ci.addEventListener("input", () => { sugIndex = -1; renderSug(); });
    ci.addEventListener("blur", () => setTimeout(() => { sug.hidden = true; }, 150));
    sug.addEventListener("mousedown", e => { const d = e.target.closest("[data-sug]"); if (d) { e.preventDefault(); ci.value = d.dataset.sug + " "; renderSug(); ci.focus(); } });
    ci.addEventListener("keydown", e => {
      const list = suggestions();
      if (e.key === "Tab") { e.preventDefault(); if (list.length) { ci.value = list[Math.max(0, sugIndex)].name + " "; renderSug(); } return; }
      if (e.key === "ArrowDown" && !sug.hidden) { e.preventDefault(); sugIndex = Math.min(list.length - 1, sugIndex + 1); renderSug(); return; }
      if (e.key === "ArrowUp" && !sug.hidden && sugIndex > 0) { e.preventDefault(); sugIndex--; renderSug(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); if (S.history.length) { S.histPos = S.histPos < 0 ? S.history.length - 1 : Math.max(0, S.histPos - 1); ci.value = S.history[S.histPos]; } return; }
      if (e.key === "ArrowDown") { e.preventDefault(); if (S.histPos >= 0) { S.histPos++; ci.value = S.history[S.histPos] || ""; if (S.histPos >= S.history.length) S.histPos = -1; } return; }
      if (e.key === "Escape") { ci.value = ""; sug.hidden = true; ci.blur(); if (editor && editor.tool) editor.cancelTool(); else setMode("select"); return; }
      if (e.key === "Enter" || (e.key === " " && !ci.value.trim())) {
        e.preventDefault();
        let text = ci.value.trim();
        if (sugIndex >= 0 && list[sugIndex]) text = list[sugIndex].name;
        if (!text && editor && editor.tool) { editor.finishTool(); ci.value = ""; sug.hidden = true; return; }
        if (!text && S.lastCommand) text = S.lastCommand;
        if (text) { S.history.push(text); S.histPos = -1; runCommand(text); }
        ci.value = ""; sugIndex = -1; sug.hidden = true;
      }
    });

    // global keys
    document.addEventListener("keydown", e => {
      if (!$("#modal").hidden) return;
      const typing = e.target.matches("input, select, textarea");
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === "o") { e.preventDefault(); $("#fileInput").click(); return; }
      if (ctrl && e.shiftKey && e.key.toLowerCase() === "s") { e.preventDefault(); exportDialog(null); return; }
      if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); download(active()); return; }
      if (e.key === "F3") { e.preventDefault(); toggle("snap"); return; }
      if (e.key === "F8") { e.preventDefault(); toggle("ortho"); return; }
      if (ctrl && e.key === "Enter") { e.preventDefault(); convert(active()); return; }
      if (ctrl && e.key === "9") { e.preventDefault(); $(".center").classList.toggle("cmd-collapsed"); return; }
      if (e.key === "F1") { e.preventDefault(); showHelp(); return; }
      if (e.key === "F7") { e.preventDefault(); toggle("grid"); return; }
      if (typing) return;
      if (ctrl && !e.shiftKey && e.key.toLowerCase() === "z") { e.preventDefault(); if (editor) editor.undo(); return; }
      if (ctrl && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) { e.preventDefault(); if (editor) editor.redo(); return; }
      if (ctrl && e.key.toLowerCase() === "a") { e.preventDefault(); selectAll(); return; }
      if (e.key === "Delete" && editor && editor.active && viewers.output.selection.size) { e.preventDefault(); editor.erase(); return; }
      if (e.key === "Escape") {
        $$(".menu.open").forEach(m => m.classList.remove("open"));
        $("#aciPop").hidden = true;
        if (editor && editor.tool) { editor.cancelTool(); return; }
        setMode("select");
        HIDDEN.deselect();
        return;
      }
      if (e.key === "Enter" && editor && editor.tool && e.target === document.body) { e.preventDefault(); editor.finishTool(); return; }
      if (ctrl || e.altKey) return;
      if (e.key === "1") return setView("input");
      if (e.key === "2") return setView("output");
      if (e.key === "3") return setView("split");
      if (e.key === "+" || e.key === "=") return zoomCmd(["IN"]);
      if (e.key === "-") return zoomCmd(["OUT"]);
      if ((e.key === "Enter" || e.key === " ") && S.lastCommand && e.target === document.body) { e.preventDefault(); runCommand(S.lastCommand); return; }
      if (/^[a-z?]$/i.test(e.key)) { ci.focus(); }   // AutoCAD style: typing goes to the command line
    });

    window.addEventListener("beforeunload", e => {
      if (S.datasets.some(d => BUSY.includes(d.status))) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  /* -------------------------------------------------------------- boot */
  async function boot() {
    viewers.input = makeViewer("input", $("#vpInput"));
    viewers.output = makeViewer("output", $("#vpOutput"));
    for (const k of ["input", "output"]) {
      basemaps[k] = new Basemap(() => { viewers[k].render(false); if (basemaps[k].errors === 8) status("Background map tiles are not loading – check the internet connection."); });
      viewers[k].basemap = basemaps[k];
    }
    editor = new Editor(editHooks());
    window.GIS2CAD_DEBUG = { viewers, get editor() { return editor; }, state: S };   // for troubleshooting in the browser console
    try { Object.assign(S.toggles, JSON.parse(localStorage.getItem("gis2cad.toggles") || "{}")); } catch (_) {}
    try { S.basemap = Object.assign(S.basemap, JSON.parse(localStorage.getItem("gis2cad.basemap") || "{}")); } catch (_) {}
    applyTheme(localStorage.getItem("gis2cad.theme") || "dark");
    bind();
    bindEditing();
    applyToggles();
    setView("input");
    renderDatasets();
    refreshActive();
    banner();

    api("/api/capabilities").then(c => { S.caps = c; fillBasemaps(); renderToolStatus(); updateBasemap(); }).catch(() => {});
    api("/api/health").then(h => {
      S.versions = h.versions;
      const v = h.versions, badge = $("#engineBadge");
      const ok = v.ezdxf && v.geopandas;
      badge.classList.add(ok ? "ok" : (v.ezdxf ? "ok" : "bad"));
      badge.querySelector("span").textContent = `ezdxf ${v.ezdxf || "?"} · geopandas ${v.geopandas || "?"}`;
      badge.title = Object.entries(v).map(([k, x]) => `${k} ${x || "not found"}`).join("\n");
    }).catch(() => { $("#engineBadge").classList.add("bad"); $("#engineBadge span").textContent = "Engine offline"; });

    try {
      const data = await refreshWorkspace();
      if (data.datasets.length) {
        log(`Workspace restored – ${data.datasets.length} dataset(s).`, "sys");
        const ds = active();
        if (ds) {
          const prev = await api(`/api/datasets/${ds.id}/log`).catch(() => null);
          if (prev && prev.logs.length) {
            log(`— last log of ${ds.name} —`, "sys");
            prev.logs.slice(-60).forEach(l => log(l.msg, l.level, ds.name, l.t));
          }
        }
      }
      status("Ready");
    } catch (e) {
      log(e.message, "error");
      status("Server not reachable");
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
