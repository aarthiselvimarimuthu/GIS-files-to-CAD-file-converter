/* =====================================================================
   CadViewer – 2D CAD canvas with editing support
   - world coordinates (Y up), zoom at cursor, pan, zoom window, extents
   - layers: visibility, true DXF colours or tint, polygon fill, hatches
   - selection: click / shift-click, window (L→R) and crossing (R→L)
   - grips (drag a vertex), object snap (vertex / endpoint), ortho
   - tool hooks for the editor (move, draw, break, measure …)
   - background map layer (Basemap) and dark / light themes
   ===================================================================== */
(function () {
  "use strict";

  const PALETTE = ["#39ff88", "#4dc9ff", "#ffcc33", "#ff5c8a", "#b388ff", "#ff8a3d", "#3dffe0", "#e6ff4d", "#ff6bff", "#8cff4d", "#6b9dff", "#ffd5a1"];
  const PALETTE_LIGHT = ["#0a8f45", "#0a6fb0", "#b07800", "#c2185b", "#6a3fc2", "#c75a00", "#00897b", "#7a8a00", "#a1149e", "#3d8b00", "#2850b8", "#8a5a2b"];
  const THEMES = {
    dark: { bg: "#050607", gridMinor: "rgba(255,255,255,0.028)", gridMajor: "rgba(57,255,136,0.075)", cross: "rgba(230,240,235,0.85)", sel: "#39ff88", selInk: "#eafff2", gripFill: "#0b1f13", text: "#8a959c", ink: "#ffffff" },
    light: { bg: "#f4f6f7", gridMinor: "rgba(0,0,0,0.045)", gridMajor: "rgba(10,140,70,0.12)", cross: "rgba(20,30,25,0.85)", sel: "#0a9e4a", selInk: "#063d1e", gripFill: "#e8fff1", text: "#56626a", ink: "#111111" },
  };
  const MIN_SCALE = 1e-12, MAX_SCALE = 1e10;
  const HEAVY_MS = 32;
  const HOVER_VERTEX_LIMIT = 400000;

  function hexToRgba(hex, a) {
    const h = hex.replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map(c => c + c).join("") : h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }
  function segDist2(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const x = ax + t * dx - px, y = ay + t * dy - py;
    return x * x + y * y;
  }
  function pointInRing(px, py, p) {
    let inside = false;
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = p[2 * i], yi = p[2 * i + 1], xj = p[2 * j], yj = p[2 * j + 1];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function bboxOf(p) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i], y = p[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
  }
  function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
    if (!d) return false;
    const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d;
    const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
  }

  // hatch pattern tiles (screen space)
  const patternCache = new Map();
  function hatchPattern(ctx, name, color) {
    const key = name + color;
    if (patternCache.has(key)) return patternCache.get(key);
    const c = document.createElement("canvas");
    const s = name === "DOTS" ? 8 : 12;
    c.width = c.height = s;
    const g = c.getContext("2d");
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1;
    const line = (a, b, cc, d) => { g.beginPath(); g.moveTo(a, b); g.lineTo(cc, d); g.stroke(); };
    switch (name) {
      case "ANSI37": case "CROSS": line(0, s, s, 0); line(0, 0, s, s); break;
      case "NET": case "SQUARE": line(0, 0.5, s, 0.5); line(0.5, 0, 0.5, s); break;
      case "DOTS": g.fillRect(3, 3, 1.6, 1.6); break;
      case "GRASS": line(2, 10, 4, 5); line(4, 5, 6, 10); line(8, 10, 9, 7); break;
      case "EARTH": line(0, 3, 6, 3); line(0, 6, 6, 6); line(9, 0, 9, 6); line(6, 9, 12, 9); break;
      case "BRICK": line(0, 0.5, s, 0.5); line(0, 6.5, s, 6.5); line(0.5, 0, 0.5, 6); line(6.5, 6, 6.5, s); break;
      case "ANSI32": line(0, s, s, 0); line(-3, 3, 3, -3); line(s - 3, s + 3, s + 3, s - 3); break;
      default: line(0, s, s, 0); line(-s / 2, s / 2, s / 2, -s / 2); line(s / 2, s * 1.5, s * 1.5, s / 2);
    }
    const pat = ctx.createPattern(c, "repeat");
    patternCache.set(key, pat);
    return pat;
  }

  class CadViewer {
    constructor(el, options) {
      this.el = el;
      this.kind = options.kind;
      this.baseCanvas = el.querySelector(".vp-basemap");
      this.canvas = el.querySelector(".vp-canvas");
      this.overlay = el.querySelector(".vp-overlay");
      this.bctx = this.baseCanvas.getContext("2d");
      this.ctx = this.canvas.getContext("2d");
      this.octx = this.overlay.getContext("2d");
      this.opts = { grid: true, fill: false, tint: false, theme: "dark" };
      this.data = null;
      this.layers = [];
      this.origin = [0, 0];
      this.view = { cx: 0, cy: 0, s: 1 };
      this.fitScale = 1;
      this.mode = "select";
      this.cursor = null;
      this.selection = new Set();
      this.hover = null;
      this.vertexCount = 0;
      this.tool = null;          // editor tool (move, draw …)
      this.editable = false;     // grips + window selection callbacks
      this.snapOn = true;
      this.orthoOn = false;
      this.snapHit = null;
      this.basemap = null;       // Basemap instance
      this.onCursor = options.onCursor || (() => {});
      this.onSelect = options.onSelect || (() => {});
      this.onViewChange = options.onViewChange || (() => {});
      this.onModeDone = options.onModeDone || (() => {});
      this.onFocus = options.onFocus || (() => {});
      this.onGripEdit = options.onGripEdit || null;
      this.onContext = options.onContext || (() => {});
      this._raf = 0;
      this._needFull = true;
      this._lastMs = 0;
      this._snap = document.createElement("canvas");
      this._snapView = null;
      this._idleTimer = 0;
      this._pointers = new Map();
      this._drag = null;
      this._lastMiddle = 0;
      this._resize();
      new ResizeObserver(() => {
        const wasHidden = this.W < 4 || this.H < 4;
        this._resize();
        if (wasHidden && this.data) this.fit(true);
        else this.render(true);
      }).observe(el);
      this._bind();
    }

    get theme() { return THEMES[this.opts.theme] || THEMES.dark; }

    /* ------------------------------------------------------------ data */
    setData(preview) {
      this.data = preview;
      this.selection.clear();
      this.hover = null;
      this.layers = [];
      if (!preview) { this.el.classList.remove("has-data"); this.vertexCount = 0; this.render(true); return; }
      this.origin = preview.origin;
      preview.layers.forEach((L, li) => {
        const layer = this._newLayer(L.name, li, L.color || null, L.meta || {});
        layer.visible = !(L.meta && (L.meta.on === false || L.meta.frozen));
        const ord = { path: 0, point: 0, text: 0 };
        for (const it of L.paths) layer.items.push({ type: "path", layer, ref: it.r, closed: !!it.c, p: Array.from(it.p), k: it.k, z: it.z || 0, ord: ord.path++, origLayer: L.name });
        for (const it of L.points) layer.items.push({ type: "point", layer, ref: it.r, p: Array.from(it.p), k: it.k, z: it.z || 0, ord: ord.point++, origLayer: L.name });
        for (const it of (L.texts || [])) layer.items.push({ type: "text", layer, ref: it.r, p: Array.from(it.p), t: it.t, h: it.h, a: it.a || 0, k: it.k, ord: ord.text++, origLayer: L.name });
        layer.items.forEach(it => this._itemBox(it));
        this._buildLayer(layer);
        this.layers.push(layer);
      });
      this._countVertices();
      this.el.classList.add("has-data");
      this.fit(true);
    }

    clear() { this.setData(null); }

    _newLayer(name, index, color, meta) {
      const pal = PALETTE;
      return {
        name, index, color, meta: meta || {},
        tint: pal[index % pal.length], tintLight: PALETTE_LIGHT[index % PALETTE_LIGHT.length],
        visible: true, items: [], strokes: new Map(), fill: null, hatches: [],
        bbox: [Infinity, Infinity, -Infinity, -Infinity], counts: { paths: 0, points: 0, texts: 0, hatches: 0 }, entities: 0,
      };
    }

    _itemBox(it) {
      if (it.type === "hatch") {
        let b = [Infinity, Infinity, -Infinity, -Infinity];
        for (const r of it.rings) { const rb = bboxOf(r); b = [Math.min(b[0], rb[0]), Math.min(b[1], rb[1]), Math.max(b[2], rb[2]), Math.max(b[3], rb[3])]; }
        it.bbox = b;
      } else if (it.type === "text") {
        const w = it.h * Math.max(1, String(it.t).length) * 0.6;
        it.bbox = [it.p[0], it.p[1], it.p[0] + w, it.p[1] + it.h];
      } else {
        it.bbox = bboxOf(it.p);
      }
      return it.bbox;
    }

    _buildLayer(layer) {
      layer.strokes = new Map();
      layer.fill = null;
      layer.hatches = [];
      layer.bbox = [Infinity, Infinity, -Infinity, -Infinity];
      layer.counts = { paths: 0, points: 0, texts: 0, hatches: 0 };
      layer.entities = 0;
      const grow = b => {
        if (b[0] < layer.bbox[0]) layer.bbox[0] = b[0];
        if (b[1] < layer.bbox[1]) layer.bbox[1] = b[1];
        if (b[2] > layer.bbox[2]) layer.bbox[2] = b[2];
        if (b[3] > layer.bbox[3]) layer.bbox[3] = b[3];
      };
      for (const it of layer.items) {
        if (it.deleted) continue;
        layer.entities++;
        grow(it.bbox);
        if (it.type === "path") {
          layer.counts.paths++;
          const key = it.k || "";
          let path = layer.strokes.get(key);
          if (!path) { path = new Path2D(); layer.strokes.set(key, path); }
          const p = it.p;
          path.moveTo(p[0], p[1]);
          for (let i = 2; i < p.length; i += 2) path.lineTo(p[i], p[i + 1]);
          if (it.closed) {
            path.closePath();
            if (!layer.fill) layer.fill = new Path2D();
            layer.fill.moveTo(p[0], p[1]);
            for (let i = 2; i < p.length; i += 2) layer.fill.lineTo(p[i], p[i + 1]);
            layer.fill.closePath();
          }
        } else if (it.type === "point") layer.counts.points++;
        else if (it.type === "text") layer.counts.texts++;
        else if (it.type === "hatch") {
          layer.counts.hatches++;
          const path = new Path2D();
          for (const r of it.rings) {
            path.moveTo(r[0], r[1]);
            for (let i = 2; i < r.length; i += 2) path.lineTo(r[i], r[i + 1]);
            path.closePath();
          }
          layer.hatches.push({ item: it, path });
        }
      }
    }

    _countVertices() {
      let n = 0;
      for (const l of this.layers) for (const it of l.items) if (!it.deleted) n += it.type === "hatch" ? 0 : it.p.length / 2;
      this.vertexCount = n;
    }

    /* editing API ------------------------------------------------------ */
    getLayer(name) { return this.layers.find(l => l.name === name) || null; }

    ensureLayer(name, color) {
      let l = this.getLayer(name);
      if (!l) {
        // give every new layer its own AutoCAD colour so re-classified objects stand out
        const ACIS = [1, 3, 5, 6, 4, 2, 30, 150, 210, 94, 40, 174, 230, 62];
        const made = this.layers.filter(x => x.meta.created).length;
        const aci = ACIS[made % ACIS.length];
        const hex = color || (window.ACI ? window.ACI.hex(aci) : "#ffffff");
        l = this._newLayer(name, this.layers.length, hex, { aci, created: true });
        this.layers.push(l);
      }
      return l;
    }

    moveItem(it, layer) {
      if (it.layer === layer) return;
      const old = it.layer;
      const i = old.items.indexOf(it);
      if (i >= 0) old.items.splice(i, 1);
      layer.items.push(it);
      it.layer = layer;
    }

    rebuild(layers) {
      const set = layers ? new Set(layers) : new Set(this.layers);
      for (const l of set) if (l) this._buildLayer(l);
      this._countVertices();
      for (const it of [...this.selection]) if (it.deleted) this.selection.delete(it);
      this.render(true);
    }

    absPoints(it) {
      const out = [];
      for (let i = 0; i < it.p.length; i += 2) out.push([it.p[i] + this.origin[0], it.p[i + 1] + this.origin[1]]);
      return out;
    }

    allItems(filter) {
      const out = [];
      for (const l of this.layers) for (const it of l.items) if (!it.deleted && (!filter || filter(it))) out.push(it);
      return out;
    }

    /* ---------------------------------------------------------- options */
    setOptions(o) { Object.assign(this.opts, o); this.render(true); }

    layerColor(layer) {
      const light = this.opts.theme === "light";
      if (this.kind === "input" || this.opts.tint || !layer.color) return light ? layer.tintLight : layer.tint;
      return this.ink(layer.color);
    }

    ink(color) {
      // AutoCAD shows ACI 7 as white on dark and black on light backgrounds
      if (!color) return color;
      const c = color.toLowerCase();
      if (this.opts.theme === "light" && (c === "#ffffff" || c === "#fff")) return "#111111";
      return color;
    }

    getLayers() {
      return this.layers.map(l => ({
        name: l.name, visible: l.visible, color: this.layerColor(l), entities: l.entities,
        counts: l.counts, meta: l.meta, hasData: l.entities > 0,
      }));
    }

    setLayerVisible(name, visible) {
      const l = this.getLayer(name);
      if (!l) return;
      l.visible = visible;
      if (!visible) for (const it of [...this.selection]) if (it.layer === l) this.selection.delete(it);
      this.render(true);
    }
    setAllLayers(fn) { this.layers.forEach(l => { l.visible = fn(l); }); this.render(true); }

    /* ------------------------------------------------------------ view */
    _resize() {
      const r = this.el.getBoundingClientRect();
      this.W = Math.max(1, r.width); this.H = Math.max(1, r.height);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      for (const c of [this.baseCanvas, this.canvas, this.overlay]) {
        c.width = Math.round(this.W * this.dpr); c.height = Math.round(this.H * this.dpr);
      }
      this._snapView = null;
    }

    extents(onlyVisible) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const l of this.layers) {
        if ((onlyVisible && !l.visible) || !l.entities) continue;
        b = [Math.min(b[0], l.bbox[0]), Math.min(b[1], l.bbox[1]), Math.max(b[2], l.bbox[2]), Math.max(b[3], l.bbox[3])];
      }
      return isFinite(b[0]) ? b : null;
    }

    _fitBox(b, margin) {
      const ox = this.origin[0], oy = this.origin[1];
      let w = b[2] - b[0], h = b[3] - b[1];
      if (w <= 0 && h <= 0) { w = h = 100; }
      const inset = margin > 0 && this.W > 300 ? 48 : 0;
      const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.min(((this.W - inset) * (1 - margin)) / (w || h), (this.H * (1 - margin)) / (h || w))));
      return { cx: ox + (b[0] + b[2]) / 2 + inset / 2 / s, cy: oy + (b[1] + b[3]) / 2, s };
    }

    fit(initial) {
      const b = this.extents(!initial) || this.extents(false);
      if (!b) { this.render(true); return; }
      this.view = this._fitBox(b, 0.1);
      const all = this.extents(false);
      this.fitScale = all ? this._fitBox(all, 0.1).s : this.view.s;
      this._changed(true);
    }

    zoomToBox(b) { this.view = this._fitBox(b, 0.2); this._changed(true); }

    zoomToLayer(name) {
      const l = this.getLayer(name);
      if (l && l.entities) this.zoomToBox(l.bbox);
    }

    zoomBy(f, sx, sy) {
      const v = this.view;
      if (sx === undefined) { sx = this.W / 2; sy = this.H / 2; }
      const wx = (sx - this.W / 2) / v.s + v.cx, wy = (this.H / 2 - sy) / v.s + v.cy;
      const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, v.s * f));
      this.view = { s, cx: wx - (sx - this.W / 2) / s, cy: wy - (this.H / 2 - sy) / s };
      this._changed(false);
    }

    setView(v, silent) {
      this.view = { cx: v.cx, cy: v.cy, s: v.s };
      if (silent) this._schedule(false); else this._changed(false);
    }

    _changed(full) { this._schedule(full); this.onViewChange(this.view, this); }

    toWorld(sx, sy) {
      const v = this.view;
      return [(sx - this.W / 2) / v.s + v.cx, (this.H / 2 - sy) / v.s + v.cy];
    }
    worldToScreen(wx, wy) {
      const v = this.view;
      return [(wx - v.cx) * v.s + this.W / 2, this.H / 2 - (wy - v.cy) * v.s];
    }
    toScreenRel(rx, ry) { return this.worldToScreen(rx + this.origin[0], ry + this.origin[1]); }
    toRel(sx, sy) { const w = this.toWorld(sx, sy); return [w[0] - this.origin[0], w[1] - this.origin[1]]; }

    zoomPercent() { return this.fitScale ? (this.view.s / this.fitScale) * 100 : 100; }

    setMode(m) { this.mode = m; this._drawOverlay(); }
    setTool(tool) { this.tool = tool; this.snapHit = null; this._drawOverlay(); }

    /* --------------------------------------------------------- render */
    render(full) { this._schedule(full !== false); }

    _schedule(full) {
      if (full) this._needFull = true;
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        this._renderBase();
        const heavy = this._lastMs > HEAVY_MS && this._snapView && !this._needFull;
        if (heavy) {
          this._blit();
          clearTimeout(this._idleTimer);
          this._idleTimer = setTimeout(() => this.render(true), 140);
        } else this._renderFull();
        this._drawOverlay();
      });
      if (!full && this._lastMs <= HEAVY_MS) this._needFull = true;
    }

    _renderBase() {
      const b = this.bctx;
      b.setTransform(1, 0, 0, 1, 0, 0);
      b.fillStyle = this.theme.bg;
      b.fillRect(0, 0, this.baseCanvas.width, this.baseCanvas.height);
      if (this.basemap && this.data) this.basemap.draw(b, this);
    }

    _blit() {
      const ctx = this.ctx, v = this.view, s0 = this._snapView;
      const k = v.s / s0.s;
      const tx = (this.W / 2) * (1 - k) + (s0.cx - v.cx) * v.s;
      const ty = (this.H / 2) * (1 - k) - (s0.cy - v.cy) * v.s;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.setTransform(k, 0, 0, k, tx * this.dpr, ty * this.dpr);
      ctx.drawImage(this._snap, 0, 0);
    }

    _renderFull() {
      const t0 = performance.now();
      this._needFull = false;
      const ctx = this.ctx, dpr = this.dpr, v = this.view, W = this.W, H = this.H;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      if (this.opts.grid) this._drawGrid();
      if (!this.data) return;

      const ox = this.origin[0], oy = this.origin[1];
      const tx = ((ox - v.cx) * v.s + W / 2) * dpr;
      const ty = (H / 2 + (v.cy - oy) * v.s) * dpr;
      const world = () => ctx.setTransform(v.s * dpr, 0, 0, -v.s * dpr, tx, ty);
      world();
      ctx.lineWidth = 1 / v.s;
      ctx.lineJoin = "round"; ctx.lineCap = "round";

      for (const l of this.layers) {
        if (!l.visible) continue;
        const color = this.layerColor(l);
        for (const h of l.hatches) {
          const hc = this._hatchColor(h.item, l);
          if (h.item.hatch.pattern === "SOLID") {
            ctx.fillStyle = hexToRgba(hc, 0.8);
          } else {
            ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.restore();
            ctx.fillStyle = hatchPattern(ctx, h.item.hatch.pattern, hc);
          }
          // patterns are defined in screen pixels: draw them in screen space
          if (h.item.hatch.pattern !== "SOLID") {
            ctx.save();
            ctx.clip(h.path, "evenodd");
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.fillRect(0, 0, W, H);
            ctx.restore();
            world();
          } else ctx.fill(h.path, "evenodd");
          ctx.strokeStyle = hc; ctx.lineWidth = 1 / v.s; ctx.stroke(h.path);
        }
        if (this.opts.fill && l.fill) {
          ctx.fillStyle = hexToRgba(color, 0.13);
          ctx.fill(l.fill, "evenodd");
        }
        for (const [key, path] of l.strokes) {
          ctx.strokeStyle = key && !this.opts.tint && this.kind === "output" ? this.ink(key) : color;
          ctx.lineWidth = 1 / v.s;
          ctx.stroke(path);
        }
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const l of this.layers) {
        if (!l.visible) continue;
        const color = this.layerColor(l);
        for (const it of l.items) {
          if (it.deleted) continue;
          if (it.type === "point") {
            const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
            if (sx < -4 || sy < -4 || sx > W + 4 || sy > H + 4) continue;
            ctx.fillStyle = it.k && !this.opts.tint && this.kind === "output" ? this.ink(it.k) : color;
            ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
          } else if (it.type === "text") {
            const px = it.h * v.s;
            if (px < 4 || px > 2000) continue;
            const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
            ctx.save();
            ctx.translate(sx, sy); ctx.rotate((-it.a * Math.PI) / 180);
            ctx.fillStyle = it.k && !this.opts.tint ? this.ink(it.k) : color;
            ctx.font = `${px}px "Segoe UI", sans-serif`;
            ctx.fillText(it.t, 0, 0);
            ctx.restore();
          }
        }
      }

      this._lastMs = performance.now() - t0;
      if (this._lastMs > HEAVY_MS) {
        if (this._snap.width !== this.canvas.width || this._snap.height !== this.canvas.height) {
          this._snap.width = this.canvas.width; this._snap.height = this.canvas.height;
        }
        const sctx = this._snap.getContext("2d");
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.clearRect(0, 0, this._snap.width, this._snap.height);
        sctx.drawImage(this.canvas, 0, 0);
        this._snapView = { ...v };
      } else this._snapView = null;
    }

    _hatchColor(it, layer) {
      const aci = it.hatch.color;
      if (aci && aci !== 256 && window.ACI) return this.ink(window.ACI.hex(aci));
      return this.layerColor(layer);
    }

    _drawGrid() {
      const ctx = this.ctx, dpr = this.dpr, v = this.view, W = this.W, H = this.H;
      const major = niceStep(80 / v.s);
      const minor = major / 5;
      const [wx0, wy1] = this.toWorld(0, 0);
      const [wx1, wy0] = this.toWorld(W, H);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const lines = (step, style) => {
        if (step * v.s < 9) return;
        ctx.beginPath();
        for (let x = Math.ceil(wx0 / step) * step; x <= wx1; x += step) {
          const sx = Math.round((x - v.cx) * v.s + W / 2) + 0.5;
          ctx.moveTo(sx, 0); ctx.lineTo(sx, H);
        }
        for (let y = Math.ceil(wy0 / step) * step; y <= wy1; y += step) {
          const sy = Math.round(H / 2 - (y - v.cy) * v.s) + 0.5;
          ctx.moveTo(0, sy); ctx.lineTo(W, sy);
        }
        ctx.strokeStyle = style; ctx.lineWidth = 1; ctx.stroke();
      };
      lines(minor, this.theme.gridMinor);
      lines(major, this.theme.gridMajor);
    }

    _drawOverlay() {
      const o = this.octx, dpr = this.dpr, T = this.theme;
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.clearRect(0, 0, this.overlay.width, this.overlay.height);
      o.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (this.data) {
        if (this.hover && !this.selection.has(this.hover)) this._drawItem(o, this.hover, false);
        this._drawSelection(o);
        if (this._drag && this._drag.kind === "grip") this._drawGripDrag(o, this._drag);
        if (this.tool && this.tool.draw) { o.save(); this.tool.draw(o, this); o.restore(); }
      }
      this._drawUcs(o);
      if (this.data) this._drawScaleBar(o);

      const d = this._drag;
      if (d && (d.kind === "window" || d.kind === "selbox") && d.moved) {
        const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
        const crossing = d.kind === "selbox" && d.x1 < d.x0;
        o.fillStyle = crossing ? "rgba(77,201,255,0.08)" : hexToRgba(T.sel, 0.07);
        o.fillRect(x, y, w, h);
        o.setLineDash(crossing || d.kind === "window" ? [5, 4] : []);
        o.strokeStyle = crossing ? "#4dc9ff" : T.sel; o.lineWidth = 1; o.strokeRect(x + 0.5, y + 0.5, w, h); o.setLineDash([]);
      }

      if (this.snapHit && (this.tool || (d && d.kind === "grip"))) {
        const [sx, sy] = this.toScreenRel(this.snapHit.rx, this.snapHit.ry);
        o.strokeStyle = "#ffb547"; o.lineWidth = 2;
        o.strokeRect(sx - 6, sy - 6, 12, 12);
      }

      if (this.cursor) {
        const [cx, cy] = this.cursor;
        const x = Math.round(cx) + 0.5, y = Math.round(cy) + 0.5;
        o.strokeStyle = T.cross; o.lineWidth = 1;
        o.beginPath();
        if (this.mode === "pan" || (d && d.kind === "pan" && d.moved)) {
          o.arc(x, y, 7, 0, Math.PI * 2);
          o.moveTo(x - 12, y); o.lineTo(x - 9, y); o.moveTo(x + 9, y); o.lineTo(x + 12, y);
          o.moveTo(x, y - 12); o.lineTo(x, y - 9); o.moveTo(x, y + 9); o.lineTo(x, y + 12);
        } else {
          const L = this.tool ? 2000 : 34, gap = this.tool ? 0 : 5;
          o.moveTo(x - L, y); o.lineTo(x - gap, y); o.moveTo(x + gap, y); o.lineTo(x + L, y);
          o.moveTo(x, y - L); o.lineTo(x, y - gap); o.moveTo(x, y + gap); o.lineTo(x, y + L);
          if (!this.tool) o.rect(x - 5, y - 5, 10, 10);
          if (this.mode === "window") { o.moveTo(x + 10, y + 10); o.rect(x + 10, y + 10, 10, 7); }
        }
        o.stroke();
        if (this.tool && this.tool.label) {
          o.font = '11px "JetBrains Mono", Consolas, monospace';
          const text = this.tool.label(this);
          if (text) {
            const w = o.measureText(text).width + 12;
            o.fillStyle = this.opts.theme === "light" ? "rgba(255,255,255,0.92)" : "rgba(10,12,14,0.88)";
            o.fillRect(x + 14, y + 14, w, 20);
            o.fillStyle = T.sel; o.fillText(text, x + 20, y + 28);
          }
        }
      }
    }

    _tracePath(o, it, dx, dy) {
      dx = dx || 0; dy = dy || 0;
      if (it.type === "hatch") {
        for (const r of it.rings) {
          for (let i = 0; i < r.length; i += 2) {
            const [sx, sy] = this.toScreenRel(r[i] + dx, r[i + 1] + dy);
            if (i) o.lineTo(sx, sy); else o.moveTo(sx, sy);
          }
          o.closePath();
        }
        return;
      }
      for (let i = 0; i < it.p.length; i += 2) {
        const [sx, sy] = this.toScreenRel(it.p[i] + dx, it.p[i + 1] + dy);
        if (i) o.lineTo(sx, sy); else o.moveTo(sx, sy);
      }
      if (it.closed) o.closePath();
    }

    drawGhost(o, items, dx, dy, color) {
      o.save();
      o.strokeStyle = color || this.theme.sel; o.lineWidth = 1.2; o.setLineDash([5, 4]);
      o.beginPath();
      let n = 0;
      for (const it of items) {
        if (n > 200000) break;
        if (it.type === "path" || it.type === "hatch") { this._tracePath(o, it, dx, dy); n += it.p ? it.p.length : 0; }
        else {
          const [sx, sy] = this.toScreenRel(it.p[0] + dx, it.p[1] + dy);
          o.moveTo(sx + 5, sy); o.arc(sx, sy, 5, 0, Math.PI * 2);
        }
      }
      o.stroke();
      o.restore();
    }

    _drawSelection(o) {
      if (!this.selection.size) return;
      const T = this.theme;
      const items = [...this.selection].filter(it => it.layer.visible && !it.deleted);
      o.save();
      o.lineJoin = "round"; o.lineCap = "round";
      o.beginPath();
      for (const it of items) {
        if (it.type === "path" || it.type === "hatch") this._tracePath(o, it);
        else {
          const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
          o.moveTo(sx + 6, sy); o.rect(sx - 6, sy - 6, 12, 12);
        }
      }
      if (items.length <= 50) { o.shadowColor = T.sel; o.shadowBlur = 10; }
      o.strokeStyle = T.sel; o.lineWidth = 2; o.stroke();
      o.shadowBlur = 0;
      o.setLineDash([6, 4]); o.strokeStyle = T.selInk; o.lineWidth = 1; o.stroke(); o.setLineDash([]);
      // grips
      if (items.length <= 25) {
        o.fillStyle = T.gripFill; o.strokeStyle = T.sel; o.lineWidth = 1;
        for (const it of items) {
          if (it.type === "hatch" || it.type === "text") continue;
          let lx = -1e9, ly = -1e9, drawn = 0;
          for (let i = 0; i < it.p.length && drawn < 3000; i += 2) {
            const [sx, sy] = this.toScreenRel(it.p[i], it.p[i + 1]);
            if (sx < -5 || sy < -5 || sx > this.W + 5 || sy > this.H + 5) continue;
            if (Math.abs(sx - lx) < 12 && Math.abs(sy - ly) < 12) continue;
            o.fillRect(sx - 3.5, sy - 3.5, 7, 7); o.strokeRect(sx - 3.5 + 0.5, sy - 3.5 + 0.5, 6, 6);
            lx = sx; ly = sy; drawn++;
          }
        }
      }
      o.restore();
    }

    _drawGripDrag(o, d) {
      const it = d.item, i = d.index, n = it.p.length / 2;
      const pts = [];
      if (i > 0 || it.closed) pts.push((i - 1 + n) % n);
      if (i < n - 1 || it.closed) pts.push((i + 1) % n);
      const [cx, cy] = this.toScreenRel(d.rx, d.ry);
      o.save();
      o.strokeStyle = this.theme.sel; o.setLineDash([4, 3]); o.lineWidth = 1.5;
      o.beginPath();
      for (const j of pts) {
        const [sx, sy] = this.toScreenRel(it.p[2 * j], it.p[2 * j + 1]);
        o.moveTo(sx, sy); o.lineTo(cx, cy);
      }
      o.stroke();
      o.setLineDash([]); o.fillStyle = "#ffb547"; o.fillRect(cx - 4, cy - 4, 8, 8);
      o.restore();
    }

    _drawItem(o, it, selected) {
      if (!it.layer.visible || it.deleted) return;
      o.save();
      o.lineJoin = "round"; o.lineCap = "round";
      if (it.type === "path" || it.type === "hatch") {
        o.beginPath();
        this._tracePath(o, it);
        o.strokeStyle = hexToRgba(this.theme.sel, 0.75); o.lineWidth = 2.2; o.setLineDash([4, 3]); o.stroke();
      } else {
        const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
        o.strokeStyle = this.theme.sel; o.lineWidth = 1.4;
        o.strokeRect(sx - 6, sy - 6, 12, 12);
      }
      o.restore();
    }

    _drawUcs(o) {
      const x = 22, y = this.H - 22;
      o.save();
      o.lineWidth = 1.6; o.strokeStyle = "#ff5468"; o.fillStyle = "#ff5468";
      o.beginPath(); o.moveTo(x, y); o.lineTo(x + 34, y); o.stroke();
      o.beginPath(); o.moveTo(x + 40, y); o.lineTo(x + 32, y - 4); o.lineTo(x + 32, y + 4); o.closePath(); o.fill();
      o.strokeStyle = this.theme.sel; o.fillStyle = this.theme.sel;
      o.beginPath(); o.moveTo(x, y); o.lineTo(x, y - 34); o.stroke();
      o.beginPath(); o.moveTo(x, y - 40); o.lineTo(x - 4, y - 32); o.lineTo(x + 4, y - 32); o.closePath(); o.fill();
      o.fillStyle = this.theme.text; o.font = '10px "JetBrains Mono", Consolas, monospace';
      o.fillText("X", x + 43, y + 4); o.fillText("Y", x - 3, y - 44);
      o.strokeStyle = this.theme.text; o.lineWidth = 1; o.strokeRect(x - 3.5, y - 3.5, 7, 7);
      o.restore();
    }

    _drawScaleBar(o) {
      const v = this.view;
      const step = niceStep(120 / v.s);
      const px = step * v.s;
      const x = this.W - 58 - px, y = this.H - 26;
      o.save();
      o.strokeStyle = this.theme.text; o.lineWidth = 1;
      o.beginPath();
      o.moveTo(x + 0.5, y - 5); o.lineTo(x + 0.5, y + 0.5); o.lineTo(x + px + 0.5, y + 0.5); o.lineTo(x + px + 0.5, y - 5);
      o.moveTo(x + px / 2 + 0.5, y - 3); o.lineTo(x + px / 2 + 0.5, y);
      o.stroke();
      o.fillStyle = hexToRgba(this.theme.sel, 0.5); o.fillRect(x + 1, y - 2, px / 2, 2);
      o.fillStyle = this.theme.text; o.font = '10px "JetBrains Mono", Consolas, monospace'; o.textAlign = "center";
      const label = step >= 1 ? step.toLocaleString() : step.toPrecision(1);
      o.fillText(label + " units", x + px / 2, y - 8);
      o.restore();
    }

    /* ------------------------------------------------------------ pick */
    pick(sx, sy, tolPx) {
      if (!this.data) return null;
      const [rx, ry] = this.toRel(sx, sy);
      const tol = (tolPx || 6) / this.view.s, tol2 = tol * tol;
      let best = null, bestD = tol2;
      let inside = null, insideArea = Infinity;
      for (let li = this.layers.length - 1; li >= 0; li--) {
        const l = this.layers[li];
        if (!l.visible || !l.entities) continue;
        const b = l.bbox;
        if (rx < b[0] - tol || rx > b[2] + tol || ry < b[1] - tol || ry > b[3] + tol) continue;
        for (const it of l.items) {
          if (it.deleted) continue;
          const bb = it.bbox;
          if (rx < bb[0] - tol || rx > bb[2] + tol || ry < bb[1] - tol || ry > bb[3] + tol) continue;
          if (it.type === "path") {
            const p = it.p, n = p.length;
            for (let i = 2; i < n; i += 2) {
              const d = segDist2(rx, ry, p[i - 2], p[i - 1], p[i], p[i + 1]);
              if (d < bestD) { bestD = d; best = it; }
            }
            if (it.closed) {
              const d = segDist2(rx, ry, p[n - 2], p[n - 1], p[0], p[1]);
              if (d < bestD) { bestD = d; best = it; }
              if (best !== it) {
                const area = (bb[2] - bb[0]) * (bb[3] - bb[1]);
                if (area < insideArea && pointInRing(rx, ry, p)) { inside = it; insideArea = area; }
              }
            }
          } else if (it.type === "hatch") {
            const area = (bb[2] - bb[0]) * (bb[3] - bb[1]);
            if (area < insideArea && it.rings.some(r => pointInRing(rx, ry, r))) { inside = it; insideArea = area; }
          } else if (it.type === "text") {
            if (rx >= bb[0] && rx <= bb[2] && ry >= bb[1] && ry <= bb[3]) { best = it; bestD = 0; }
          } else {
            const dx = it.p[0] - rx, dy = it.p[1] - ry, d = dx * dx + dy * dy;
            if (d < bestD) { bestD = d; best = it; }
          }
        }
      }
      return best || inside;
    }

    pickRect(sx0, sy0, sx1, sy1, crossing) {
      const [ax, ay] = this.toRel(Math.min(sx0, sx1), Math.max(sy0, sy1));
      const [bx, by] = this.toRel(Math.max(sx0, sx1), Math.min(sy0, sy1));
      const out = [];
      const inBox = (x, y) => x >= ax && x <= bx && y >= ay && y <= by;
      for (const l of this.layers) {
        if (!l.visible || !l.entities) continue;
        const lb = l.bbox;
        if (lb[2] < ax || lb[0] > bx || lb[3] < ay || lb[1] > by) continue;
        for (const it of l.items) {
          if (it.deleted) continue;
          const b = it.bbox;
          if (b[2] < ax || b[0] > bx || b[3] < ay || b[1] > by) continue;
          const inside = b[0] >= ax && b[2] <= bx && b[1] >= ay && b[3] <= by;
          if (inside) { out.push(it); continue; }
          if (!crossing) continue;
          if (it.type !== "path") { out.push(it); continue; }
          const p = it.p, n = p.length;
          let hit = false;
          for (let i = 0; i < n && !hit; i += 2) if (inBox(p[i], p[i + 1])) hit = true;
          const edges = [[ax, ay, bx, ay], [bx, ay, bx, by], [bx, by, ax, by], [ax, by, ax, ay]];
          for (let i = 2; i <= n && !hit; i += 2) {
            const x0 = p[i - 2], y0 = p[i - 1];
            const x1 = i < n ? p[i] : (it.closed ? p[0] : x0), y1 = i < n ? p[i + 1] : (it.closed ? p[1] : y0);
            for (const e of edges) if (segIntersect(x0, y0, x1, y1, e[0], e[1], e[2], e[3])) { hit = true; break; }
          }
          if (hit) out.push(it);
        }
      }
      return out;
    }

    /** nearest vertex within tolPx (object snap: endpoint / vertex) */
    snapAt(sx, sy, tolPx) {
      if (!this.data || !this.snapOn) return null;
      const [rx, ry] = this.toRel(sx, sy);
      const tol = (tolPx || 10) / this.view.s, tol2 = tol * tol;
      let best = null, bestD = tol2;
      for (const l of this.layers) {
        if (!l.visible || !l.entities) continue;
        const b = l.bbox;
        if (rx < b[0] - tol || rx > b[2] + tol || ry < b[1] - tol || ry > b[3] + tol) continue;
        for (const it of l.items) {
          if (it.deleted || it.type === "text") continue;
          const bb = it.bbox;
          if (rx < bb[0] - tol || rx > bb[2] + tol || ry < bb[1] - tol || ry > bb[3] + tol) continue;
          const arr = it.type === "hatch" ? it.rings.flat() : it.p;
          for (let i = 0; i < arr.length; i += 2) {
            const dx = arr[i] - rx, dy = arr[i + 1] - ry, d = dx * dx + dy * dy;
            if (d < bestD) { bestD = d; best = { rx: arr[i], ry: arr[i + 1], item: it, index: i / 2 }; }
          }
        }
      }
      return best;
    }

    /** nearest point on a path item to rel (rx, ry): {seg, t, x, y, d2} */
    nearestOnPath(it, rx, ry) {
      const p = it.p, n = p.length;
      let best = null;
      const segs = it.closed ? n / 2 : n / 2 - 1;
      for (let s = 0; s < segs; s++) {
        const ax = p[2 * s], ay = p[2 * s + 1];
        const bx = p[(2 * s + 2) % n], by = p[(2 * s + 3) % n];
        const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
        let t = len ? ((rx - ax) * dx + (ry - ay) * dy) / len : 0;
        t = Math.max(0, Math.min(1, t));
        const x = ax + t * dx, y = ay + t * dy, d2 = (x - rx) ** 2 + (y - ry) ** 2;
        if (!best || d2 < best.d2) best = { seg: s, t, x, y, d2 };
      }
      return best;
    }

    _gripAt(sx, sy) {
      if (!this.editable || !this.selection.size || this.selection.size > 25) return null;
      let best = null, bestD = 49;
      for (const it of this.selection) {
        if (it.deleted || it.type === "hatch" || it.type === "text" || !it.layer.visible) continue;
        for (let i = 0; i < it.p.length; i += 2) {
          const [x, y] = this.toScreenRel(it.p[i], it.p[i + 1]);
          const d = (x - sx) ** 2 + (y - sy) ** 2;
          if (d < bestD) { bestD = d; best = { item: it, index: i / 2 }; }
        }
      }
      return best;
    }

    select(items, opts) {
      opts = opts || {};
      if (!opts.add && !opts.toggle) this.selection.clear();
      for (const it of items || []) {
        if (!it) continue;
        if (opts.toggle && this.selection.has(it)) this.selection.delete(it);
        else this.selection.add(it);
      }
      this._drawOverlay();
      if (!opts.silent) this.onSelect([...this.selection], this);
    }

    selectRef(ref) {
      for (const l of this.layers) for (const it of l.items) if (!it.deleted && String(it.ref) === String(ref)) { this.select([it], { silent: true }); return it; }
      this.select([], { silent: true });
      return null;
    }

    zoomToItem(it) { if (it) this.zoomToItems([it]); }
    zoomToItems(items) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const it of items) { const bb = it.bbox; b = [Math.min(b[0], bb[0]), Math.min(b[1], bb[1]), Math.max(b[2], bb[2]), Math.max(b[3], bb[3])]; }
      if (!isFinite(b[0])) return;
      const pad = Math.max(b[2] - b[0], b[3] - b[1]) * 0.1 || 10;
      this.zoomToBox([b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]);
    }

    /* ---------------------------------------------------------- events */
    _event(e, sx, sy) {
      let [rx, ry] = this.toRel(sx, sy);
      const hit = this.snapAt(sx, sy, 10);
      this.snapHit = hit;
      if (hit) { rx = hit.rx; ry = hit.ry; }
      return { e, sx, sy, rx, ry, wx: rx + this.origin[0], wy: ry + this.origin[1], snap: hit, shift: e.shiftKey };
    }

    applyOrtho(base, rx, ry) {
      if (!this.orthoOn || !base) return [rx, ry];
      return Math.abs(rx - base[0]) >= Math.abs(ry - base[1]) ? [rx, base[1]] : [base[0], ry];
    }

    _bind() {
      const c = this.canvas;
      c.addEventListener("contextmenu", e => e.preventDefault());
      c.addEventListener("wheel", e => {
        e.preventDefault();
        const r = c.getBoundingClientRect();
        const dy = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        this.zoomBy(Math.exp(-dy * 0.0016), e.clientX - r.left, e.clientY - r.top);
        this.onFocus(this);
      }, { passive: false });

      c.addEventListener("dblclick", e => {
        if (this.tool && this.tool.dblclick) {
          const r = c.getBoundingClientRect();
          this.tool.dblclick(this._event(e, e.clientX - r.left, e.clientY - r.top), this);
        }
      });

      c.addEventListener("pointerdown", e => {
        c.setPointerCapture(e.pointerId);
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        this._pointers.set(e.pointerId, { x, y });
        this.onFocus(this);
        if (this._pointers.size === 2) {
          const [a, b] = [...this._pointers.values()];
          this._drag = { kind: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y), s0: this.view.s, moved: true };
          return;
        }
        if (e.button === 1) {
          e.preventDefault();
          const now = performance.now();
          if (now - this._lastMiddle < 350) { this.fit(); this._lastMiddle = 0; return; }
          this._lastMiddle = now;
        }
        const base = { x0: x, y0: y, x1: x, y1: y, lx: x, ly: y, moved: false, button: e.button };
        if (e.button === 1 || e.button === 2 || this.mode === "pan") { this._drag = Object.assign(base, { kind: "pan" }); return; }
        if (e.button !== 0) return;
        if (this.mode === "window") { this._drag = Object.assign(base, { kind: "window" }); return; }
        if (this.tool) { this._drag = Object.assign(base, { kind: "tool" }); return; }
        const grip = this._gripAt(x, y);
        if (grip) { this._drag = Object.assign(base, { kind: "grip", item: grip.item, index: grip.index, rx: grip.item.p[2 * grip.index], ry: grip.item.p[2 * grip.index + 1] }); return; }
        this._drag = Object.assign(base, { kind: "selbox" });
      });

      c.addEventListener("pointermove", e => {
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        this.cursor = [x, y];
        const w = this.toWorld(x, y);
        this.onCursor(w[0], w[1], this);
        if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, { x, y });
        const d = this._drag;
        if (d && d.kind === "pinch" && this._pointers.size === 2) {
          const [a, b] = [...this._pointers.values()];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          this.zoomBy((d.s0 * dist) / d.d0 / this.view.s, (a.x + b.x) / 2, (a.y + b.y) / 2);
          return;
        }
        if (d) {
          if (!d.moved && Math.hypot(x - d.x0, y - d.y0) > 3) d.moved = true;
          d.x1 = x; d.y1 = y;
          if (d.kind === "pan" && d.moved) {
            this.view = { ...this.view, cx: this.view.cx - (x - d.lx) / this.view.s, cy: this.view.cy + (y - d.ly) / this.view.s };
            d.lx = x; d.ly = y;
            this._changed(false);
            return;
          }
          if (d.kind === "grip") {
            const ev = this._event(e, x, y);
            const n = d.item.p.length / 2;
            const prev = d.index > 0 ? d.index - 1 : (d.item.closed ? n - 1 : null);
            const pt = this.applyOrtho(prev !== null ? [d.item.p[2 * prev], d.item.p[2 * prev + 1]] : null, ev.rx, ev.ry);
            d.rx = pt[0]; d.ry = pt[1];
            this._drawOverlay();
            return;
          }
          if (d.kind === "tool" && this.tool && this.tool.drag) { this.tool.drag(this._event(e, x, y), this); this._drawOverlay(); return; }
          this._drawOverlay();
          return;
        }
        if (this.tool) {
          if (this.tool.move) this.tool.move(this._event(e, x, y), this);
          else this.snapHit = this.snapAt(x, y, 10);
          this._drawOverlay();
          return;
        }
        if (this.data && this.vertexCount <= HOVER_VERTEX_LIMIT) {
          const h = this.pick(x, y, 5);
          if (h !== this.hover) this.hover = h;
        }
        this._drawOverlay();
      });

      const end = e => {
        const d = this._drag;
        this._pointers.delete(e.pointerId);
        if (!d) return;
        if (d.kind === "pinch") { if (this._pointers.size === 0) this._drag = null; return; }
        this._drag = null;
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        if (d.kind === "pan") {
          if (d.moved) this.render(true);
          else if (d.button === 2) {
            if (this.tool && this.tool.finish) this.tool.finish(this);
            else this.onContext(this);
          }
          this._drawOverlay();
          return;
        }
        if (d.kind === "window") {
          if (d.moved && Math.abs(d.x1 - d.x0) > 4 && Math.abs(d.y1 - d.y0) > 4) {
            const [ax, ay] = this.toRel(Math.min(d.x0, d.x1), Math.max(d.y0, d.y1));
            const [bx, by] = this.toRel(Math.max(d.x0, d.x1), Math.min(d.y0, d.y1));
            this.view = this._fitBox([ax, ay, bx, by], 0);
            this._changed(true);
            this.onModeDone();
          }
          this._drawOverlay();
          return;
        }
        if (d.kind === "grip") {
          this.snapHit = null;
          if (d.moved && this.onGripEdit) this.onGripEdit(d.item, d.index, d.rx, d.ry);
          this._drawOverlay();
          return;
        }
        if (d.kind === "tool") {
          if (this.tool && this.tool.click && !d.moved) this.tool.click(this._event(e, x, y), this);
          else if (this.tool && this.tool.dragEnd && d.moved) this.tool.dragEnd(this._event(e, x, y), this);
          this._drawOverlay();
          return;
        }
        if (d.kind === "selbox") {
          if (d.moved && Math.abs(d.x1 - d.x0) > 3 && Math.abs(d.y1 - d.y0) > 3) {
            const items = this.pickRect(d.x0, d.y0, d.x1, d.y1, d.x1 < d.x0);
            this.select(items, { add: e.shiftKey });
          } else {
            const hit = this.pick(x, y, 6);
            this.select(hit ? [hit] : [], { toggle: e.shiftKey && !!hit, add: e.shiftKey });
          }
        }
        this._drawOverlay();
      };
      c.addEventListener("pointerup", end);
      c.addEventListener("pointercancel", end);
      c.addEventListener("pointerleave", () => {
        if (!this._drag) { this.cursor = null; this.hover = null; this.snapHit = null; this._drawOverlay(); this.onCursor(null, null, this); }
      });
    }
  }

  CadViewer.PALETTE = PALETTE;
  CadViewer.bboxOf = bboxOf;
  window.CadViewer = CadViewer;
})();
