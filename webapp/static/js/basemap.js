/* =====================================================================
   Basemap – web-map tiles (Esri, OSM, CARTO …) under the CAD drawing
   The drawing stays in its own CRS. A georeferencing grid from the server
   (data CRS <-> EPSG:3857) is interpolated bilinearly so every 256 px tile
   is drawn with its own affine transform – accurate and seamless.
   ===================================================================== */
(function () {
  "use strict";

  const MERC = 20037508.342789244;
  const TILE = 256;
  const MAX_CACHE = 700;

  function bilinear(g, n, x, y, ax, ay) {
    // g: {x0,y0,x1,y1}; ax/ay: flat arrays n*n (row-major by y)
    const fx = ((x - g.x0) / (g.x1 - g.x0)) * (n - 1);
    const fy = ((y - g.y0) / (g.y1 - g.y0)) * (n - 1);
    const i = Math.max(0, Math.min(n - 2, Math.floor(fx)));
    const j = Math.max(0, Math.min(n - 2, Math.floor(fy)));
    const tx = fx - i, ty = fy - j;
    const k00 = j * n + i, k10 = k00 + 1, k01 = k00 + n, k11 = k01 + 1;
    const a = ax[k00] * (1 - tx) * (1 - ty) + ax[k10] * tx * (1 - ty) + ax[k01] * (1 - tx) * ty + ax[k11] * tx * ty;
    const b = ay[k00] * (1 - tx) * (1 - ty) + ay[k10] * tx * (1 - ty) + ay[k01] * (1 - tx) * ty + ay[k11] * tx * ty;
    return [a, b];
  }

  class Basemap {
    constructor(onUpdate) {
      this.provider = null;
      this.grid = null;
      this.opacity = 1;
      this.cache = new Map();          // url -> {img, ok, failed}
      this.onUpdate = onUpdate || (() => {});
      this.lastZoom = null;
      this.errors = 0;
    }

    set(provider, grid) {
      this.provider = provider || null;
      if (grid !== undefined) this.grid = grid;
      this.errors = 0;
    }

    get active() { return !!(this.provider && this.grid); }

    toMerc(wx, wy) { const g = this.grid; return bilinear(g.forward, g.n, wx, wy, g.forward.mx, g.forward.my); }
    toData(mx, my) { const g = this.grid; return bilinear(g.inverse, g.n, mx, my, g.inverse.dx, g.inverse.dy); }

    url(tpl, z, x, y) {
      const subs = this.provider.subdomains || "";
      const s = subs ? subs[(x + y) % subs.length] : "";
      return tpl.replace("{z}", z).replace("{x}", x).replace("{y}", y).replace("{s}", s);
    }

    _img(url) {
      let rec = this.cache.get(url);
      if (rec) { this.cache.delete(url); this.cache.set(url, rec); return rec; }
      rec = { img: new Image(), ok: false, failed: false };
      rec.img.decoding = "async";
      rec.img.referrerPolicy = "no-referrer-when-downgrade";
      rec.img.onload = () => { rec.ok = true; this.onUpdate(); };
      rec.img.onerror = () => { rec.failed = true; this.errors++; this.onUpdate(); };
      rec.img.src = url;
      this.cache.set(url, rec);
      while (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value);
      return rec;
    }

    draw(ctx, viewer) {
      if (!this.active) return;
      const W = viewer.W, H = viewer.H, dpr = viewer.dpr;
      // view footprint in mercator (sample a 3x3 grid of screen points)
      let mx0 = Infinity, my0 = Infinity, mx1 = -Infinity, my1 = -Infinity;
      for (const fx of [0, 0.5, 1]) for (const fy of [0, 0.5, 1]) {
        const [wx, wy] = viewer.toWorld(W * fx, H * fy);
        const [mx, my] = this.toMerc(wx, wy);
        mx0 = Math.min(mx0, mx); mx1 = Math.max(mx1, mx); my0 = Math.min(my0, my); my1 = Math.max(my1, my);
      }
      if (!isFinite(mx0)) return;
      mx0 = Math.max(mx0, -MERC); mx1 = Math.min(mx1, MERC); my0 = Math.max(my0, -MERC); my1 = Math.min(my1, MERC);
      if (mx1 <= mx0 || my1 <= my0) return;
      // metres per device pixel -> zoom
      const [ax, ay] = this.toMerc(...viewer.toWorld(W / 2 - 50, H / 2));
      const [bx, by] = this.toMerc(...viewer.toWorld(W / 2 + 50, H / 2));
      const mpp = Math.hypot(bx - ax, by - ay) / (100 * dpr);
      const maxZ = this.provider.maxZoom || 19;
      let z = Math.max(0, Math.min(maxZ, Math.round(Math.log2((2 * MERC) / TILE / mpp))));
      let span;
      for (;;) {
        span = (2 * MERC) / 2 ** z;
        const count = (Math.floor((mx1 + MERC) / span) - Math.floor((mx0 + MERC) / span) + 1) * (Math.floor((MERC - my0) / span) - Math.floor((MERC - my1) / span) + 1);
        if (count <= 120 || z === 0) break;
        z--;
      }
      this.lastZoom = z;
      const n = 2 ** z;
      const tx0 = Math.max(0, Math.floor((mx0 + MERC) / span)), tx1 = Math.min(n - 1, Math.floor((mx1 + MERC) / span));
      const ty0 = Math.max(0, Math.floor((MERC - my1) / span)), ty1 = Math.min(n - 1, Math.floor((MERC - my0) / span));

      ctx.save();
      ctx.globalAlpha = this.opacity;
      ctx.imageSmoothingQuality = "high";
      const layers = [this.provider.url].concat(this.provider.overlay ? [this.provider.overlay] : []);
      for (const tpl of layers) {
        for (let ty = ty0; ty <= ty1; ty++) {
          for (let tx = tx0; tx <= tx1; tx++) {
            const left = -MERC + tx * span, top = MERC - ty * span;
            const p0 = this._screen(viewer, left, top), p1 = this._screen(viewer, left + span, top), p2 = this._screen(viewer, left, top - span);
            const rec = this._img(this.url(tpl, z, tx, ty));
            if (rec.ok) {
              this._put(ctx, dpr, rec.img, 0, 0, TILE, p0, p1, p2);
            } else if (tpl === this.provider.url) {
              // show a cached parent tile while this one loads
              for (let up = 1; up <= 4 && z - up >= 0; up++) {
                const f = 2 ** up, ptx = Math.floor(tx / f), pty = Math.floor(ty / f);
                const prec = this.cache.get(this.url(tpl, z - up, ptx, pty));
                if (prec && prec.ok) {
                  const sz = TILE / f;
                  this._put(ctx, dpr, prec.img, (tx - ptx * f) * sz, (ty - pty * f) * sz, sz, p0, p1, p2);
                  break;
                }
              }
            }
          }
        }
      }
      ctx.restore();
    }

    _screen(viewer, mx, my) {
      const [wx, wy] = this.toData(mx, my);
      return viewer.worldToScreen(wx, wy);
    }

    _put(ctx, dpr, img, sx, sy, ss, p0, p1, p2) {
      const k = 1 / TILE;
      ctx.setTransform((p1[0] - p0[0]) * k * dpr, (p1[1] - p0[1]) * k * dpr, (p2[0] - p0[0]) * k * dpr, (p2[1] - p0[1]) * k * dpr, p0[0] * dpr, p0[1] * dpr);
      ctx.drawImage(img, sx, sy, ss, ss, 0, 0, TILE + 0.6, TILE + 0.6);   // +0.6 hides hairline seams
    }
  }

  window.Basemap = Basemap;
})();
