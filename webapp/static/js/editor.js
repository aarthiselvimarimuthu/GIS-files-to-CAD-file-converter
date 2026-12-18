/* =====================================================================
   Editor – manual correction of the converted drawing
   Every change is an undoable command (snapshot before / after), so
   Undo / Redo work for all tools. The net result is sent to the server
   as a diff against the converted DXF (handles), which applies it with
   ezdxf on export – attributes (XDATA) are kept.
   ===================================================================== */
(function () {
  "use strict";

  const BAD_LAYER_CHARS = /[<>\/\\":;?*|=',]/g;
  const cleanLayer = n => String(n).trim().replace(BAD_LAYER_CHARS, "_") || "0";
  const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);

  function pathLength(p, closed) {
    let s = 0;
    for (let i = 2; i < p.length; i += 2) s += dist(p[i - 2], p[i - 1], p[i], p[i + 1]);
    if (closed && p.length >= 4) s += dist(p[p.length - 2], p[p.length - 1], p[0], p[1]);
    return s;
  }
  function ringArea(p) {
    let a = 0; const n = p.length / 2;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; a += p[2 * i] * p[2 * j + 1] - p[2 * j] * p[2 * i + 1]; }
    return Math.abs(a) / 2;
  }
  function douglasPeucker(p, tol) {
    const n = p.length / 2;
    if (n <= 2) return p.slice();
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    const t2 = tol * tol;
    while (stack.length) {
      const [a, b] = stack.pop();
      let best = -1, bd = t2;
      const ax = p[2 * a], ay = p[2 * a + 1], bx = p[2 * b], by = p[2 * b + 1];
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      for (let i = a + 1; i < b; i++) {
        const px = p[2 * i], py = p[2 * i + 1];
        let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
        t = Math.max(0, Math.min(1, t));
        const d = (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
        if (d > bd) { bd = d; best = i; }
      }
      if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
    return out;
  }

  class Editor {
    constructor(opts) {
      this.o = opts;               // {viewer, log, status, toast, onChange, saveEdits, fieldOrder}
      this.v = opts.viewer;
      this.history = [];
      this.index = 0;
      this.seq = 0;
      this.tool = null;
      this.toolName = null;
      this.currentLayer = null;
      this.active = false;
      this._saveTimer = 0;
      this.measure = null;
      this.v.onGripEdit = (it, i, rx, ry) => this.vertexMove(it, i, rx, ry);
    }

    /* ---------------------------------------------------------- session */
    attach(diff) {
      this.history = []; this.index = 0; this.seq = 0;
      this.active = !!this.v.data;
      this.v.editable = this.active;
      const first = this.v.layers.find(l => l.entities);
      this.currentLayer = first ? first.name : "0";
      let restored = 0;
      if (diff && this.active) restored = this._applyDiff(diff);
      this._notify();
      return restored;
    }

    detach() {
      this.cancelTool();
      this.active = false;
      this.v.editable = false;
      this.history = []; this.index = 0;
      this._notify();
    }

    get canUndo() { return this.active && this.index > 0; }
    get canRedo() { return this.active && this.index < this.history.length; }
    get changeCount() {
      let n = 0;
      for (const l of this.v.layers) for (const it of l.items) if (it.created ? !it.deleted : (it.deleted || it.dirty)) n++;
      return n;
    }

    _notify(saved) {
      if (this.o.onChange) this.o.onChange(this, !!saved);
      if (!saved && this.active) {
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this.o.saveEdits && this.o.saveEdits(this.diff()), 1200);
      }
    }

    /* ---------------------------------------------------- undo / redo */
    _snap(it) {
      return {
        it, layer: it.layer, p: it.p ? it.p.slice() : null, rings: it.rings ? it.rings.map(r => r.slice()) : null,
        closed: it.closed, z: it.z, deleted: !!it.deleted, dirty: !!it.dirty, geomDirty: !!it.geomDirty,
        attrs: it.attrs ? { ...it.attrs } : null, hatch: it.hatch ? { ...it.hatch } : null,
      };
    }
    _restore(s, touched) {
      const it = s.it;
      touched.add(it.layer);
      if (it.layer !== s.layer) this.v.moveItem(it, s.layer);
      touched.add(s.layer);
      if (s.p) it.p = s.p.slice();
      if (s.rings) it.rings = s.rings.map(r => r.slice());
      it.closed = s.closed; it.z = s.z; it.deleted = s.deleted; it.dirty = s.dirty; it.geomDirty = s.geomDirty;
      it.attrs = s.attrs ? { ...s.attrs } : null;
      it.hatch = s.hatch ? { ...s.hatch } : null;
      this.v._itemBox(it);
    }
    _layerSnap(l) { return { l, color: l.color, aci: l.meta.aci, aciChanged: !!l.meta.aciChanged }; }
    _layerRestore(s) { s.l.color = s.color; s.l.meta.aci = s.aci; s.l.meta.aciChanged = s.aciChanged; }

    /**
     * Run an undoable command. `fn(api)` mutates items; api.create() adds new items,
     * api.touch(item) registers an item before changing it, api.layer(l) a layer.
     */
    run(label, fn) {
      if (!this.active) { this.o.toast("Nothing to edit", "Convert the dataset first – edits apply to the DXF.", "warn"); return null; }
      const before = new Map(), layersBefore = new Map(), created = [];
      const api = {
        touch: it => { if (!before.has(it)) before.set(it, this._snap(it)); return it; },
        layer: l => { if (!layersBefore.has(l)) layersBefore.set(l, this._layerSnap(l)); return l; },
        create: (layerName, props) => {
          const layer = this.v.ensureLayer(cleanLayer(layerName));
          const it = Object.assign({ layer, ref: "new-" + (++this.seq), created: true, deleted: false, z: 0, ord: -1, origLayer: null }, props);
          this.v._itemBox(it);
          layer.items.push(it);
          created.push(it);
          return it;
        },
        modified: (it, geom) => { api.touch(it); if (!it.created) { it.dirty = true; if (geom) it.geomDirty = true; } },
      };
      const result = fn(api);
      if (result === false) {           // command aborted: roll back
        const touched = new Set();
        for (const s of before.values()) this._restore(s, touched);
        for (const it of created) { it.deleted = true; touched.add(it.layer); }
        this.v.rebuild([...touched]);
        return null;
      }
      const items = [...before.keys()].concat(created);
      const beforeSnaps = [...before.values()].concat(created.map(it => Object.assign(this._snap(it), { deleted: true })));
      const afterSnaps = items.map(it => this._snap(it));
      const layers = [...layersBefore.keys()];
      const entry = {
        label, time: Date.now(), count: items.length,
        before: beforeSnaps, after: afterSnaps,
        layersBefore: [...layersBefore.values()], layersAfter: layers.map(l => this._layerSnap(l)),
      };
      this.history.splice(this.index);
      this.history.push(entry);
      if (this.history.length > 300) this.history.shift();
      this.index = this.history.length;
      const touched = new Set(items.map(it => it.layer));
      for (const s of beforeSnaps) touched.add(s.layer);
      this.v.rebuild([...touched]);
      this.o.log(`${label}  (${items.length} object${items.length === 1 ? "" : "s"})`, "edit");
      this._notify();
      return entry;
    }

    undo() {
      if (!this.canUndo) { this.o.status("Nothing to undo"); return; }
      const e = this.history[--this.index];
      const touched = new Set();
      for (const s of e.before) this._restore(s, touched);
      for (const s of e.layersBefore) this._layerRestore(s);
      this.v.rebuild([...touched]);
      this.o.log(`Undo: ${e.label}`, "edit");
      this._notify();
    }

    redo() {
      if (!this.canRedo) { this.o.status("Nothing to redo"); return; }
      const e = this.history[this.index++];
      const touched = new Set();
      for (const s of e.after) this._restore(s, touched);
      for (const s of e.layersAfter) this._layerRestore(s);
      this.v.rebuild([...touched]);
      this.o.log(`Redo: ${e.label}`, "edit");
      this._notify();
    }

    jump(target) {
      while (this.index > target && this.canUndo) this.undo();
      while (this.index < target && this.canRedo) this.redo();
    }

    /* ------------------------------------------------------------ diff */
    diff() {
      const v = this.v, [ox, oy] = v.origin;
      const abs = p => { const out = []; for (let i = 0; i < p.length; i += 2) out.push([p[i] + ox, p[i + 1] + oy]); return out; };
      const out = { deleted: [], updated: [], created: [], layers: {} };
      for (const l of v.layers) {
        if (l.meta.aciChanged || (l.meta.created && l.entities)) out.layers[l.name] = { color: l.meta.aci || 7 };
        for (const it of l.items) {
          if (it.created) {
            if (it.deleted) continue;
            const c = { id: it.ref, type: it.type === "path" ? "polyline" : it.type, layer: l.name, z: it.z || 0, closed: !!it.closed, copy_from: it.copyFrom || null, attrs: it.attrs || null };
            if (it.type === "hatch") { c.rings = it.rings.map(abs); c.hatch = it.hatch; } else c.points = abs(it.p);
            out.created.push(c);
          } else if (it.deleted) out.deleted.push(it.ref);
          else if (it.dirty) {
            const u = { h: it.ref, type: it.type === "path" ? "polyline" : it.type, layer: l.name };
            if (it.geomDirty) { u.points = abs(it.p); u.closed = !!it.closed; }
            if (it.type === "path" || it.type === "point") u.z = it.z || 0;
            if (it.attrs) u.attrs = it.attrs;
            out.updated.push(u);
          }
        }
      }
      return out;
    }

    _applyDiff(diff) {
      const v = this.v, [ox, oy] = v.origin;
      const rel = pts => { const out = []; for (const [x, y] of pts) out.push(x - ox, y - oy); return out; };
      const byRef = new Map();
      for (const l of v.layers) for (const it of l.items) byRef.set(String(it.ref), it);
      let n = 0;
      for (const [name, props] of Object.entries(diff.layers || {})) {
        const l = v.ensureLayer(name);
        if (props.color) { l.meta.aci = props.color; l.meta.aciChanged = true; l.color = window.ACI ? window.ACI.hex(props.color) : l.color; }
      }
      for (const h of diff.deleted || []) { const it = byRef.get(String(h)); if (it) { it.deleted = true; n++; } }
      for (const u of diff.updated || []) {
        const it = byRef.get(String(u.h));
        if (!it) continue;
        if (u.layer && u.layer !== it.layer.name) v.moveItem(it, v.ensureLayer(u.layer));
        if (u.points) { it.p = rel(u.points); it.closed = !!u.closed; it.geomDirty = true; }
        if (u.z !== undefined) it.z = u.z;
        if (u.attrs) it.attrs = { ...u.attrs };
        it.dirty = true; v._itemBox(it); n++;
      }
      for (const c of diff.created || []) {
        const layer = v.ensureLayer(c.layer || "0");
        const it = { type: c.type === "polyline" ? "path" : c.type, layer, ref: "new-" + (++this.seq), created: true, deleted: false,
          z: c.z || 0, closed: !!c.closed, copyFrom: c.copy_from, attrs: c.attrs || null, ord: -1, origLayer: null };
        if (c.type === "hatch") { it.rings = (c.rings || []).map(rel); it.hatch = c.hatch || { pattern: "SOLID", color: 256, scale: 1 }; }
        else it.p = rel(c.points || []);
        v._itemBox(it); layer.items.push(it); n++;
      }
      v.rebuild();
      return n;
    }

    /* -------------------------------------------------------- helpers */
    sel(filter) {
      const items = [...this.v.selection].filter(it => !it.deleted && (!filter || filter(it)));
      return items;
    }
    _need(items, what) {
      if (!items.length) { this.o.toast("Select objects first", what || "Click an object, or drag a window, then run the command.", "warn"); return false; }
      return true;
    }
    attrsSource(it) { return it.created ? (it.copyFrom || null) : it.ref; }

    /* ------------------------------------------------------- commands */
    erase(items) {
      items = items || this.sel();
      if (!this._need(items)) return;
      this.run("Erase", api => { for (const it of items) { api.touch(it); it.deleted = true; } });
      this.v.select([], { silent: false });
    }

    translate(items, dx, dy, copy) {
      if (!this._need(items)) return;
      const label = copy ? "Copy" : "Move";
      const moved = [];
      this.run(label, api => {
        for (const it of items) {
          let target = it;
          if (copy) {
            target = api.create(it.layer.name, {
              type: it.type, closed: it.closed, z: it.z, p: it.p ? it.p.slice() : null,
              rings: it.rings ? it.rings.map(r => r.slice()) : null, hatch: it.hatch ? { ...it.hatch } : null,
              t: it.t, h: it.h, a: it.a, copyFrom: this.attrsSource(it), attrs: it.attrs ? { ...it.attrs } : null,
            });
          } else api.modified(it, true);
          if (target.p) for (let i = 0; i < target.p.length; i += 2) { target.p[i] += dx; target.p[i + 1] += dy; }
          if (target.rings) for (const r of target.rings) for (let i = 0; i < r.length; i += 2) { r[i] += dx; r[i + 1] += dy; }
          this.v._itemBox(target);
          moved.push(target);
        }
      });
      if (copy) this.v.select(moved, { silent: false });
    }

    join(items, fuzz) {
      items = (items || this.sel()).filter(it => it.type === "path" && !it.closed);
      if (items.length < 2) { this.o.toast("Join needs 2 or more open polylines", "Select the polylines to join (closed ones are ignored).", "warn"); return; }
      const rest = items.slice(1);
      const first = items[0];
      let chain = first.p.slice();
      let maxGap = 0;
      while (rest.length) {
        let best = null;
        const sx = chain[0], sy = chain[1], ex = chain[chain.length - 2], ey = chain[chain.length - 1];
        rest.forEach((it, idx) => {
          const p = it.p, n = p.length;
          const opts = [
            [dist(ex, ey, p[0], p[1]), "end", false],
            [dist(ex, ey, p[n - 2], p[n - 1]), "end", true],
            [dist(sx, sy, p[n - 2], p[n - 1]), "start", false],
            [dist(sx, sy, p[0], p[1]), "start", true],
          ];
          for (const o of opts) if (!best || o[0] < best.d) best = { d: o[0], at: o[1], rev: o[2], idx };
        });
        if (fuzz !== undefined && best.d > fuzz) break;
        const it = rest.splice(best.idx, 1)[0];
        let p = it.p.slice();
        if (best.rev) { const r = []; for (let i = p.length - 2; i >= 0; i -= 2) r.push(p[i], p[i + 1]); p = r; }
        const same = best.d < 1e-9;
        maxGap = Math.max(maxGap, best.d);
        if (best.at === "end") chain = chain.concat(same ? p.slice(2) : p);
        else chain = (same ? p.slice(0, -2) : p).concat(chain);
        it._joined = true;
      }
      const joined = items.filter(it => it === first || it._joined);
      items.forEach(it => delete it._joined);
      if (joined.length < 2) { this.o.toast("Nothing joined", `No endpoints within ${fuzz} units.`, "warn"); return; }
      let made;
      this.run(`Join ${joined.length} polylines`, api => {
        made = api.create(first.layer.name, { type: "path", p: chain, closed: false, z: first.z, copyFrom: this.attrsSource(first), attrs: first.attrs ? { ...first.attrs } : null });
        for (const it of joined) { api.touch(it); it.deleted = true; }
      });
      if (maxGap > 0) this.o.log(`Largest gap bridged: ${maxGap.toFixed(4)} units`, "info");
      this.v.select([made], { silent: false });
    }

    breakAt(it, rx, ry) {
      if (!it || it.type !== "path") { this.o.toast("Break works on polylines", "", "warn"); return; }
      const hit = this.v.nearestOnPath(it, rx, ry);
      if (!hit) return;
      const p = it.p, n = p.length / 2, s = hit.seg;
      const pt = [hit.x, hit.y];
      this.run("Break", api => {
        api.modified(it, true);
        if (it.closed) {
          // open the ring at the break point
          const out = pt.slice();
          for (let k = 1; k <= n; k++) { const j = (s + k) % n; out.push(p[2 * j], p[2 * j + 1]); }
          out.push(pt[0], pt[1]);
          it.p = out; it.closed = false;
        } else {
          const a = p.slice(0, 2 * (s + 1)).concat(pt);
          const b = pt.concat(p.slice(2 * (s + 1)));
          if (a.length < 4 || b.length < 4) return false;
          it.p = a;
          api.create(it.layer.name, { type: "path", p: b, closed: false, z: it.z, copyFrom: this.attrsSource(it), attrs: it.attrs ? { ...it.attrs } : null });
        }
        this.v._itemBox(it);
      });
    }

    vertexMove(it, i, rx, ry) {
      this.run("Move vertex", api => {
        api.modified(it, true);
        it.p[2 * i] = rx; it.p[2 * i + 1] = ry;
        this.v._itemBox(it);
      });
    }

    vertexAdd(it, rx, ry) {
      if (!it || it.type !== "path") return;
      const hit = this.v.nearestOnPath(it, rx, ry);
      if (!hit) return;
      this.run("Add vertex", api => {
        api.modified(it, true);
        it.p.splice(2 * (hit.seg + 1), 0, rx, ry);
        this.v._itemBox(it);
      });
    }

    vertexDelete(it, index) {
      if (!it || it.type !== "path") return;
      const n = it.p.length / 2;
      if (n <= (it.closed ? 3 : 2)) { this.o.toast("Too few vertices", "A polyline needs at least 2 (closed: 3).", "warn"); return; }
      this.run("Delete vertex", api => {
        api.modified(it, true);
        it.p.splice(2 * index, 2);
        this.v._itemBox(it);
      });
    }

    setClosed(items, closed) {
      items = (items || this.sel()).filter(it => it.type === "path" && it.p.length >= 6);
      if (!this._need(items, "Select polylines with 3 or more vertices.")) return;
      this.run(closed === undefined ? "Close / open" : closed ? "Close" : "Open", api => {
        for (const it of items) { api.modified(it, true); it.closed = closed === undefined ? !it.closed : closed; }
      });
    }

    reverse(items) {
      items = (items || this.sel()).filter(it => it.type === "path");
      if (!this._need(items)) return;
      this.run("Reverse direction", api => {
        for (const it of items) {
          api.modified(it, true);
          const r = []; for (let i = it.p.length - 2; i >= 0; i -= 2) r.push(it.p[i], it.p[i + 1]);
          it.p = r;
        }
      });
    }

    simplify(items, tol) {
      items = (items || this.sel()).filter(it => it.type === "path");
      if (!this._need(items)) return;
      let before = 0, after = 0;
      this.run(`Simplify (${tol})`, api => {
        for (const it of items) {
          const q = douglasPeucker(it.p, tol);
          if (it.closed && q.length < 6) continue;
          before += it.p.length / 2; after += q.length / 2;
          if (q.length === it.p.length) continue;
          api.modified(it, true); it.p = q; this.v._itemBox(it);
        }
      });
      this.o.log(`Vertices ${before} → ${after}`, "info");
    }

    setLayer(items, name, label) {
      if (!this._need(items)) return;
      const target = this.v.ensureLayer(cleanLayer(name));
      this.run(label || `Change layer → ${target.name}`, api => {
        for (const it of items) { if (it.layer === target) continue; api.modified(it, false); this.v.moveItem(it, target); }
      });
    }

    setElevation(items, z) {
      items = items.filter(it => it.type === "path" || it.type === "point");
      if (!this._need(items)) return;
      this.run(`Elevation = ${z}`, api => { for (const it of items) { api.modified(it, false); it.z = z; } });
    }

    setAttribute(items, field, value) {
      if (!this._need(items)) return;
      this.run(`Attribute ${field} = ${value}`, api => {
        for (const it of items) {
          if (it.type === "text") continue;
          api.modified(it, false);
          it.attrs = Object.assign({}, it.attrs || {}, { [field]: value });
        }
      });
    }

    hatch(items, spec, layerName) {
      const rings = items.filter(it => it.type === "path" && it.closed).map(it => it.p.slice());
      if (!rings.length) { this.o.toast("Hatch needs closed polylines", "Select one or more closed boundaries (use Close first).", "warn"); return; }
      let made;
      this.run(`Hatch ${spec.pattern}`, api => {
        made = api.create(layerName || this.currentLayer, { type: "hatch", rings, hatch: { pattern: spec.pattern, scale: spec.scale || 1, color: spec.color || 256 }, z: 0 });
      });
      this.v.select([made], { silent: false });
    }

    createPolyline(points, closed) {
      let made;
      this.run(closed ? "Draw closed polyline" : "Draw polyline", api => {
        made = api.create(this.currentLayer, { type: "path", p: points.flat(), closed: !!closed, z: 0 });
      });
      return made;
    }

    createPoint(rx, ry) {
      this.run("Draw point", api => { api.create(this.currentLayer, { type: "point", p: [rx, ry], z: 0 }); });
    }

    layerColor(layerName, aci) {
      const l = this.v.getLayer(layerName);
      if (!l) return;
      this.run(`Layer ${layerName} colour → ${window.ACI.name(aci)}`, api => {
        api.layer(l);
        l.meta.aci = aci; l.meta.aciChanged = true; l.color = window.ACI.hex(aci);
      });
      this.v.render(true);
    }

    /** move each item to a layer chosen by `layerFor(item)` (one undo step) */
    classify(items, layerFor, label) {
      const groups = new Map();
      for (const it of items) {
        const name = layerFor(it);
        if (name === null || name === undefined) continue;
        const clean = cleanLayer(name);
        if (clean === it.layer.name) continue;
        if (!groups.has(clean)) groups.set(clean, []);
        groups.get(clean).push(it);
      }
      if (!groups.size) { this.o.toast("Nothing to re-classify", "All objects are already on the right layers.", "info"); return null; }
      this.run(label, api => {
        for (const [name, list] of groups) {
          const target = this.v.ensureLayer(name);
          for (const it of list) { api.modified(it, false); this.v.moveItem(it, target); }
        }
      });
      return groups;
    }

    /* ------------------------------------------------------------ tools */
    startTool(name) {
      if (!this.active) { this.o.toast("Convert first", "Editing works on the converted DXF.", "warn"); return; }
      this.cancelTool(true);
      const make = Editor.TOOLS[name];
      if (!make) return;
      const sel = this.sel();
      if (["move", "copy"].includes(name) && !this._need(sel)) return;
      this.tool = make(this, sel);
      this.toolName = name;
      this.v.setTool(this.tool);
      if (this.tool.prompt) this.o.prompt(this.tool.prompt());
      this._notify(true);
    }

    cancelTool(silent) {
      if (!this.tool) return;
      if (this.tool.cancel) this.tool.cancel(this.v);
      this.tool = null; this.toolName = null;
      this.v.setTool(null);
      this.o.prompt(null);
      if (!silent) this.o.status("Command cancelled");
      this._notify(true);
    }

    finishTool() {
      if (this.tool && this.tool.finish) this.tool.finish(this.v);
      else this.cancelTool(true);
    }

    /** a point typed on the command line: "x,y" absolute or "@dx,dy" relative to the last point */
    feedPoint(text) {
      if (!this.tool || !this.tool.click) return false;
      const m = String(text).trim().match(/^(@)?\s*(-?[\d.]+)\s*[,\s]\s*(-?[\d.]+)$/);
      if (!m) return false;
      let x = parseFloat(m[2]), y = parseFloat(m[3]);
      const [ox, oy] = this.v.origin;
      if (m[1]) {
        const last = this.tool.last ? this.tool.last() : null;
        if (!last) return false;
        x += last[0]; y += last[1];
      } else { x -= ox; y -= oy; }
      this.tool.click({ rx: x, ry: y, typed: true }, this.v);
      this.v._drawOverlay();
      return true;
    }
  }

  /* ------------------------------------------------------------------ tools */
  const fmt = (n, d) => Number(n).toLocaleString(undefined, { maximumFractionDigits: d === undefined ? 3 : d });

  Editor.TOOLS = {
    move: (ed, items) => translateTool(ed, items, false),
    copy: (ed, items) => translateTool(ed, items, true),

    break: ed => ({
      prompt: () => "BREAK  Click a polyline at the break point:",
      click(ev, v) {
        const it = ev.typed ? null : v.pick(ev.sx, ev.sy, 8);
        if (!it) { ed.o.status("No polyline there"); return; }
        ed.breakAt(it, ev.rx, ev.ry);
      },
      label: () => "Break",
    }),

    vadd: ed => ({
      prompt: () => "ADD VERTEX  Click on a polyline segment:",
      click(ev, v) {
        const it = v.pick(ev.sx, ev.sy, 8);
        if (!it || it.type !== "path") { ed.o.status("Click on a polyline"); return; }
        const near = v.nearestOnPath(it, ev.rx, ev.ry);
        ed.vertexAdd(it, ev.snap ? ev.rx : near.x, ev.snap ? ev.ry : near.y);
      },
      label: () => "+ vertex",
    }),

    vdel: ed => ({
      prompt: () => "DELETE VERTEX  Click a vertex:",
      move(ev, v) { v.snapHit = v.snapAt(ev.sx, ev.sy, 12); },
      click(ev, v) {
        const hit = v.snapAt(ev.sx, ev.sy, 12);
        if (!hit || hit.item.type !== "path") { ed.o.status("Click on a polyline vertex"); return; }
        ed.vertexDelete(hit.item, hit.index);
      },
      label: () => "− vertex",
    }),

    pline: ed => {
      const pts = [];
      let cur = null;
      const t = {
        prompt: () => pts.length ? "PLINE  Next point  [Enter / right-click = finish, C = close, U = undo point]:" : "PLINE  First point:",
        last: () => pts[pts.length - 1] || null,
        move(ev, v) { cur = v.applyOrtho(pts[pts.length - 1], ev.rx, ev.ry); },
        click(ev, v) {
          const p = ev.typed ? [ev.rx, ev.ry] : v.applyOrtho(pts[pts.length - 1], ev.rx, ev.ry);
          pts.push(p); ed.o.prompt(t.prompt());
        },
        dblclick(ev, v) { t.finish(v); },
        key(k, v) {
          if (k === "c" && pts.length >= 3) { ed.createPolyline(pts, true); pts.length = 0; ed.o.prompt(t.prompt()); return true; }
          if ((k === "u" || k === "backspace") && pts.length) { pts.pop(); ed.o.prompt(t.prompt()); v._drawOverlay(); return true; }
          return false;
        },
        finish(v) {
          if (pts.length >= 2) ed.createPolyline(pts, false);
          pts.length = 0; ed.o.prompt(t.prompt()); v._drawOverlay();
        },
        draw(o, v) {
          const all = cur ? pts.concat([cur]) : pts;
          if (!all.length) return;
          o.strokeStyle = v.theme.sel; o.lineWidth = 1.6; o.beginPath();
          all.forEach((p, i) => { const [x, y] = v.toScreenRel(p[0], p[1]); i ? o.lineTo(x, y) : o.moveTo(x, y); });
          o.stroke();
          o.fillStyle = v.theme.sel;
          for (const p of pts) { const [x, y] = v.toScreenRel(p[0], p[1]); o.fillRect(x - 2.5, y - 2.5, 5, 5); }
        },
        label: () => (pts.length && cur ? `${fmt(dist(pts[pts.length - 1][0], pts[pts.length - 1][1], cur[0], cur[1]))}  ∠${fmt((Math.atan2(cur[1] - pts[pts.length - 1][1], cur[0] - pts[pts.length - 1][0]) * 180) / Math.PI, 1)}°` : `layer ${ed.currentLayer}`),
      };
      return t;
    },

    point: ed => ({
      prompt: () => "POINT  Click to place points  [Esc = done]:",
      click(ev) { ed.createPoint(ev.rx, ev.ry); },
      label: () => `layer ${ed.currentLayer}`,
    }),

    measure: ed => {
      const pts = [];
      let cur = null, done = false;
      const total = list => { let s = 0; for (let i = 1; i < list.length; i++) s += dist(list[i - 1][0], list[i - 1][1], list[i][0], list[i][1]); return s; };
      const t = {
        prompt: () => "MEASURE  Pick points  [Enter / right-click = area & total, Esc = exit]:",
        last: () => pts[pts.length - 1] || null,
        move(ev, v) { if (!done) cur = v.applyOrtho(pts[pts.length - 1], ev.rx, ev.ry); },
        click(ev, v) {
          if (done) { pts.length = 0; done = false; }
          pts.push(ev.typed ? [ev.rx, ev.ry] : v.applyOrtho(pts[pts.length - 1], ev.rx, ev.ry));
          if (pts.length >= 2) ed.o.log(`Distance ${fmt(dist(pts[pts.length - 2][0], pts[pts.length - 2][1], pts[pts.length - 1][0], pts[pts.length - 1][1]))}  ·  total ${fmt(total(pts))}`, "info");
        },
        finish(v) {
          if (pts.length < 2) { ed.cancelTool(true); return; }
          const flat = pts.flat();
          const msg = `Measured: length ${fmt(total(pts))}` + (pts.length >= 3 ? `  ·  closed perimeter ${fmt(pathLength(flat, true))}  ·  area ${fmt(ringArea(flat))} sq units` : "");
          ed.o.log(msg, "success"); ed.o.status(msg);
          done = true; cur = null; v._drawOverlay();
        },
        draw(o, v) {
          const all = cur && !done ? pts.concat([cur]) : pts;
          if (!all.length) return;
          o.strokeStyle = "#ffb547"; o.fillStyle = "rgba(255,181,71,0.12)"; o.lineWidth = 1.6; o.setLineDash([6, 3]);
          o.beginPath();
          all.forEach((p, i) => { const [x, y] = v.toScreenRel(p[0], p[1]); i ? o.lineTo(x, y) : o.moveTo(x, y); });
          if (done && pts.length >= 3) { o.closePath(); o.fill(); }
          o.stroke(); o.setLineDash([]);
        },
        label: () => (pts.length && cur && !done ? `${fmt(dist(pts[pts.length - 1][0], pts[pts.length - 1][1], cur[0], cur[1]))}  Σ ${fmt(total(pts.concat([cur])))}` : "measure"),
      };
      return t;
    },
  };

  function translateTool(ed, items, copy) {
    let base = null, cur = null;
    const name = copy ? "COPY" : "MOVE";
    const t = {
      prompt: () => base ? `${name}  Second point (or @dx,dy)  [Esc = done]:` : `${name}  Base point:`,
      last: () => base,
      move(ev, v) { cur = v.applyOrtho(base, ev.rx, ev.ry); },
      click(ev, v) {
        const p = ev.typed ? [ev.rx, ev.ry] : v.applyOrtho(base, ev.rx, ev.ry);
        if (!base) { base = p; ed.o.prompt(t.prompt()); return; }
        ed.translate(items, p[0] - base[0], p[1] - base[1], copy);
        if (!copy) ed.cancelTool(true);
      },
      finish() { ed.cancelTool(true); },
      draw(o, v) {
        if (!base || !cur) return;
        v.drawGhost(o, items.slice(0, 5000), cur[0] - base[0], cur[1] - base[1]);
        const [x0, y0] = v.toScreenRel(base[0], base[1]), [x1, y1] = v.toScreenRel(cur[0], cur[1]);
        o.strokeStyle = "#ffb547"; o.setLineDash([4, 3]); o.beginPath(); o.moveTo(x0, y0); o.lineTo(x1, y1); o.stroke(); o.setLineDash([]);
      },
      label: () => (base && cur ? `Δ ${fmt(cur[0] - base[0])}, ${fmt(cur[1] - base[1])}` : "base point"),
    };
    return t;
  }

  Editor.pathLength = pathLength;
  Editor.ringArea = ringArea;
  Editor.cleanLayer = cleanLayer;
  window.Editor = Editor;
})();
