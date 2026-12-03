// Widok 3D mapy (przycisk „3D” na pasku mapy) - tak jak w DroneHub DQ (components/AirLayer.ts, lib/air3d.ts):
// mapa przechylona i obracana, teren z cieniowaniem, drony na swojej wysokości - strzałka drona w powietrzu, linia w dół
// do ziemi z kropką, trasa lotu na swoich wysokościach. Linie mają stałą szerokość w pikselach (własna warstwa WebGL),
// a części zasłonięte terenem są rysowane blado, nie znikają. Strzałka drona i podpis to znacznik HTML podniesiony na
// wysokość drona - zawsze na wierzchu, nic go nie zasłania.
// Biblioteka MapLibre GL (jak w DH) ładowana dopiero po włączeniu 3D. Teren: publiczne kafelki wysokości Terrarium
// (AWS Open Data, ok. 30 m), bez klucza. Wysokość: teren mapy pod punktem + AGL z agl.js (GUGiK); bez AGL - teren
// w miejscu startu + wysokość nad startem z Remote ID.
"use strict";
const RidMap3d = (() => {
  const ML_VER = "5.24.0";
  const AIR = "rid-air3d";
  const errors = [];  // ostatnie błędy MapLibre (kafelki, styl) - do diagnozy
  let ml = null, map = null, box = null, loading = null, last = null, styleReady = false, onCloseCb = null, layer = null, timer = null;
  const markers = new Map();

  function load() {
    if (window.maplibregl) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = `https://unpkg.com/maplibre-gl@${ML_VER}/dist/maplibre-gl.css`;
      document.head.appendChild(css);
      const js = document.createElement("script");
      js.src = `https://unpkg.com/maplibre-gl@${ML_VER}/dist/maplibre-gl.js`;
      js.crossOrigin = "anonymous";  // pełna treść błędów biblioteki (unpkg pozwala)
      js.onload = resolve;
      js.onerror = () => { loading = null; reject(new Error("brak biblioteki MapLibre (internet?)")); };
      document.head.appendChild(js);
    });
    return loading;
  }

  const BASES = {
    "OpenStreetMap": { tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], maxzoom: 19, attribution: "© OpenStreetMap" },
    "Google Hybrid": { tiles: [0, 1, 2, 3].map((s) => `https://mt${s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}`), maxzoom: 21, attribution: "© Google" },
  };
  const DEM = { type: "raster-dem", tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"], tileSize: 256,
    maxzoom: 15, encoding: "terrarium", attribution: "teren: Terrain Tiles (AWS Open Data)" };
  const SKY = { "sky-color": "#7fa3c6", "horizon-color": "#d9e3ec", "fog-color": "#d9e3ec", "sky-horizon-blend": 0.6,
    "horizon-fog-blend": 0.5, "fog-ground-blend": 0.2, "atmosphere-blend": 0 };
  const empty = () => ({ type: "FeatureCollection", features: [] });
  // ortho.js (własne ortofotomapy i model pokrycia terenu) - stała w osobnym skrypcie, nie właściwość window
  const ortho = () => (typeof RidOrtho !== "undefined" ? RidOrtho : null);

  // części stylu - te same przy tworzeniu mapy i przy podmianie w działającej mapie (sync)
  const baseSrc = (base) => { const b = BASES[base] || BASES.OpenStreetMap; return { type: "raster", tiles: b.tiles, tileSize: 256, maxzoom: b.maxzoom, attribution: b.attribution }; };
  // własny model pokrycia terenu (ortho.js): teren z kafelków riddsm:// - w zasięgu modelu budynki i drzewa, dalej Terrarium
  const demKey = () => (ortho()?.dsmOn() ? `riddsm://v${ortho().version()}/{z}/{x}/{y}` : DEM.tiles[0]);
  const demSrc = () => (ortho()?.dsmOn() ? { ...DEM, tiles: [demKey()], maxzoom: 17, attribution: DEM.attribution + " · własny model pokrycia terenu" } : DEM);
  const shadeSrc = () => (({ attribution, ...rest }) => rest)(demSrc());  // osobne źródło do cieniowania (zalecenie MapLibre)
  const SHADE = { id: "shade", type: "hillshade", source: "shade", paint: { "hillshade-exaggeration": 0.35, "hillshade-shadow-color": "#1b2430",
    "hillshade-highlight-color": "#ffffff", "hillshade-accent-color": "#2a3441" } };
  // własne ortofotomapy: nad mapą bazową i cieniowaniem, pod wszystkim, co rysuje mapa (jak w DH)
  const orthoSrc = (o) => { const [w, s, e, n] = o.bbox; return { type: "image", url: o.url, coordinates: [[w, n], [e, n], [e, s], [w, s]] }; };
  const orthoLayer = (o) => ({ id: "ortho-" + o.id, type: "raster", source: "ortho-" + o.id, paint: { "raster-fade-duration": 0 } });

  function style(base) {
    const orthos = ortho()?.orthos() ?? [];
    const src = { base: baseSrc(base), dem: demSrc(), shade: shadeSrc(), ground: { type: "geojson", data: empty() } };
    for (const o of orthos) src["ortho-" + o.id] = orthoSrc(o);
    return {
      version: 8,
      sources: src,
      layers: [
        { id: "base", type: "raster", source: "base" },
        SHADE,
        ...orthos.map(orthoLayer),
        { id: "tracks", type: "line", source: "ground", filter: ["==", ["get", "kind"], "track"],
          paint: { "line-color": ["get", "color"], "line-width": 2, "line-opacity": 0.35 } },
        { id: "selline", type: "line", source: "ground", filter: ["==", ["get", "kind"], "sel"],
          paint: { "line-color": "#38bdf8", "line-width": 2.5, "line-dasharray": [2, 1.5] } },
        { id: "oplink", type: "line", source: "ground", filter: ["==", ["get", "kind"], "op"],
          paint: { "line-color": "#c77dff", "line-width": 2.5, "line-dasharray": [2, 2] } },
        { id: "dots", type: "circle", source: "ground", filter: ["==", ["get", "kind"], "dot"],
          paint: { "circle-radius": 4, "circle-color": "#f1f5f9", "circle-opacity": 0.9, "circle-stroke-color": "#0a0e13",
            "circle-stroke-width": 1.5, "circle-pitch-alignment": "map" } },
      ],
      sky: SKY,
      terrain: { source: "dem", exaggeration: 1 },
    };
  }

  // ---- geometria jak w DH (lib/air3d.ts): współrzędne Mercatora MapLibre, macierze, szerokie linie z trójkątów
  const EARTH_C = 2 * Math.PI * 6371008.8;
  function merc(lon, lat, alt) {
    return [(180 + lon) / 360, (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360,
      alt / (EARTH_C * Math.cos((lat * Math.PI) / 180))];
  }
  function multiply(a, b) {
    const out = new Float64Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; out[c * 4 + r] = s; }
    return out;
  }
  function translation(x, y, z) { const m = new Float64Array(16); m[0] = m[5] = m[10] = m[15] = 1; m[12] = x; m[13] = y; m[14] = z; return m; }
  function toScreen(m, p, w, h) {
    const cx = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], cy = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    return cw <= 1e-9 ? null : [((cx / cw + 1) / 2) * w, ((1 - cy / cw) / 2) * h];
  }
  const STRIDE = 7;  // ten koniec (x y z), drugi koniec (x y z), strona (-1 / +1)
  function lineVerts(pts, out) {
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (a[0] === b[0] && a[1] === b[1] && a[2] === b[2]) continue;
      const c = (p, q, s) => out.push(p[0], p[1], p[2], q[0], q[1], q[2], s);
      c(a, b, -1); c(a, b, 1); c(b, a, 1); c(b, a, 1); c(a, b, 1); c(b, a, -1);
    }
    return out;
  }
  function thin(pts, max) {
    if (pts.length <= max) return pts;
    const step = (pts.length - 1) / (max - 1);
    return Array.from({ length: max }, (_, i) => pts[Math.round(i * step)]);
  }
  const rgb = (hex) => { const n = parseInt(String(hex).slice(1), 16) || 0; return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };

  const VERTEX = `
attribute vec3 a_pos;
attribute vec3 a_other;
attribute float a_side;
uniform mat4 u_matrix;
uniform vec2 u_half;
uniform float u_width;
void main() {
  vec4 c0 = u_matrix * vec4(a_pos, 1.0);
  vec4 c1 = u_matrix * vec4(a_other, 1.0);
  if (c0.w <= 0.0 || c1.w <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec2 s0 = c0.xy / c0.w * u_half;
  vec2 s1 = c1.xy / c1.w * u_half;
  vec2 d = s1 - s0;
  float len = length(d);
  vec2 n = len > 0.0001 ? vec2(-d.y, d.x) / len : vec2(0.0, 0.0);
  gl_Position = c0 + vec4(n * a_side * u_width * 0.5 / u_half * c0.w, 0.0, 0.0);
}`;
  const FRAGMENT = `
precision mediump float;
uniform vec4 u_color;
void main() { gl_FragColor = u_color; }`;

  function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
    return s;
  }
  function vertexArray(gl) {
    if (typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext) {
      const v = gl.createVertexArray();
      return { bind: () => gl.bindVertexArray(v), unbind: () => gl.bindVertexArray(null), free: () => gl.deleteVertexArray(v) };
    }
    const ext = gl.getExtension("OES_vertex_array_object");
    if (!ext) return null;
    const v = ext.createVertexArrayOES();
    return { bind: () => ext.bindVertexArrayOES(v), unbind: () => ext.bindVertexArrayOES(null), free: () => ext.deleteVertexArrayOES(v) };
  }

  // warstwa: trasy i linie do ziemi (stała szerokość w px, głębia MapLibre - teren zasłania, zasłonięte rysowane blado)
  function makeLayer() {
    let program = null, buffer = null, vao = null, loc = {}, data = new Float32Array(0), uploaded = true, parts = [], origin = [0, 0, 0], placed = [];
    return {
      id: AIR, type: "custom", renderingMode: "3d",
      onAdd(_m, gl) {
        try {
          program = gl.createProgram();
          gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
          gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
          gl.linkProgram(program);
          if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "link");
        } catch (e) { errors.push("warstwa 3D: " + e.message); program = null; return; }
        loc = { pos: gl.getAttribLocation(program, "a_pos"), other: gl.getAttribLocation(program, "a_other"), side: gl.getAttribLocation(program, "a_side"),
          matrix: gl.getUniformLocation(program, "u_matrix"), half: gl.getUniformLocation(program, "u_half"),
          width: gl.getUniformLocation(program, "u_width"), color: gl.getUniformLocation(program, "u_color") };
        buffer = gl.createBuffer();
        vao = vertexArray(gl);
      },
      onRemove(_m, gl) { if (buffer) gl.deleteBuffer(buffer); if (program) gl.deleteProgram(program); vao?.free(); },
      // ps: [{ verts, color: "#rrggbb", width: px }]; pl: [{ id, lon, lat, air, trk }] - strzałki podnoszone na wysokość
      set(o, ps, pl) {
        origin = o;
        data = new Float32Array(ps.reduce((s, p) => s + p.verts.length, 0));
        let off = 0;
        parts = ps.map((p) => {
          data.set(p.verts, off);
          const r = { first: off / STRIDE, count: p.verts.length / STRIDE, color: rgb(p.color), width: p.width };
          off += p.verts.length;
          return r;
        });
        placed = pl;
        uploaded = false;
        map?.triggerRepaint();
      },
      render(gl, args) {
        if (!map) return;
        // względem punktu odniesienia w podwójnej precyzji - float32 na współrzędnych świata drgałby o metry z bliska
        const m = multiply(args.defaultProjectionData.mainMatrix, translation(...origin));
        lift(m, origin, placed);
        if (!program || !buffer || !vao || !parts.length) return;
        gl.useProgram(program);
        vao.bind();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        if (!uploaded) { gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW); uploaded = true; }
        const stride = STRIDE * 4;
        const attrib = (i, size, off) => { if (i < 0) return; gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, size, gl.FLOAT, false, stride, off); };
        attrib(loc.pos, 3, 0); attrib(loc.other, 3, 12); attrib(loc.side, 1, 24);
        gl.uniformMatrix4fv(loc.matrix, false, new Float32Array(m));
        gl.uniform2f(loc.half, gl.drawingBufferWidth / 2, gl.drawingBufferHeight / 2);
        const ratio = window.devicePixelRatio || 1;
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);  // kolory z przemnożoną przezroczystością
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);
        for (const [depth, alpha] of [[gl.LEQUAL, 1], [gl.GREATER, 0.3]]) {  // przed terenem, potem za nim (blado)
          gl.depthFunc(depth);
          for (const p of parts) {
            if (!p.count) continue;
            gl.uniform1f(loc.width, p.width * ratio);
            gl.uniform4f(loc.color, p.color[0] * alpha, p.color[1] * alpha, p.color[2] * alpha, alpha);
            gl.drawArrays(gl.TRIANGLES, p.first, p.count);
          }
        }
        vao.unbind();
      },
    };
  }

  // strzałka drona przesunięta na ekranie z punktu na ziemi do punktu w powietrzu (jak w DH), obrócona według kursu
  // tak, jak kurs wygląda w perspektywie (obrót i pochylenie mapy); podpis przy prawej krawędzi przechodzi na lewo
  function lift(m, origin, placed) {
    const cv = map.getCanvas(), w = cv.clientWidth, h = cv.clientHeight;
    for (const p of placed) {
      const mk = markers.get(p.id);
      if (!mk) continue;
      const air = toScreen(m, [p.air[0] - origin[0], p.air[1] - origin[1], p.air[2] - origin[2]], w, h);
      const g = map.project([p.lon, p.lat]);
      const o = air ? [air[0] - g.x, air[1] - g.y] : [0, 0];
      const now = mk.getOffset();
      if (Math.abs(now.x - o[0]) > 0.5 || Math.abs(now.y - o[1]) > 0.5) mk.setOffset(o);
      const el = mk.getElement().firstChild, svg = el.querySelector("svg");
      if (svg && p.trk != null) {
        const r = (p.trk * Math.PI) / 180, k = 30 / 111320;  // punkt 30 m dalej w kierunku lotu
        const g2 = map.project([p.lon + (k * Math.sin(r)) / Math.cos((p.lat * Math.PI) / 180), p.lat + k * Math.cos(r)]);
        const t = `rotate(${Math.round((Math.atan2(g2.x - g.x, g.y - g2.y) * 180) / Math.PI)}deg)`;
        if (svg.style.transform !== t) svg.style.transform = t;
      }
      const left = g.x + o[0] > w - 190;
      if (el.classList.contains("left") !== left) el.classList.toggle("left", left);
    }
  }

  // strzałka jak na mapie 2D (bez kursu - kółko)
  const arrowSvg = (color, trk) => `<svg viewBox="0 0 30 30">${trk != null
    ? `<path d="M15 2 L26 27 L15 21 L4 27 Z" fill="${color}" stroke="#000" stroke-width="1.6"/>`
    : `<circle cx="15" cy="15" r="9" fill="${color}" stroke="#000" stroke-width="1.6"/>`}</svg>`;

  // dane: drones [{k, lat, lon, agl, rel, color, label, sel, stale, trk, track}], hist [{color, pts: [[lat, lon, agl, rel]]}]
  function build() {
    if (!map || !styleReady || !last || !layer) return;
    const s = last, terr = (lon, lat) => map.queryTerrainElevation([lon, lat]) ?? 0;
    const ground = [], parts = [], placed = [], stalks = [];
    let origin = null;
    const rel = (p) => [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
    // wysokość nad poziomem morza (w skali terenu mapy): teren pod punktem + AGL, albo teren w miejscu startu + wysokość nad startem
    // z własnym modelem pokrycia teren mapy to dachy i korony drzew - wtedy wysokość nad poziomem morza z AGL + teren GUGiK
    const abs = !!(ortho()?.dsmOn() ?? false);
    const amslOf = (lat, lon, agl, relH, baseG, amsl) => abs && amsl != null ? amsl : agl != null ? terr(lon, lat) + agl
      : relH != null && baseG != null ? baseG + relH : null;
    for (const f of s.hist || []) {
      if (!f.pts.length) continue;
      const g0 = terr(f.pts[0][1], f.pts[0][0]);
      origin ??= merc(f.pts[0][1], f.pts[0][0], g0);
      if (f.pts.length < 2) continue;
      ground.push({ type: "Feature", properties: { kind: "track", color: f.color }, geometry: { type: "LineString", coordinates: f.pts.map((p) => [p[1], p[0]]) } });
      const pts = [];
      for (const p of thin(f.pts, 3000)) {
        const a = amslOf(p[0], p[1], p[2], p[3], g0, p[4]);
        if (a != null) pts.push(rel(merc(p[1], p[0], a)));
      }
      parts.push({ verts: lineVerts(pts, []), color: f.color, width: 3 });
    }
    for (const d of s.drones) {
      const g = terr(d.lon, d.lat);
      const base = d.base != null ? terr(d.base[1], d.base[0]) : g;  // przy odtwarzaniu: teren w miejscu startu lotu
      const amsl = amslOf(d.lat, d.lon, d.agl, d.rel, base, d.amsl) ?? g;
      const air = merc(d.lon, d.lat, Math.max(amsl, g));
      origin ??= air;
      placed.push({ id: "d:" + d.k, lon: d.lon, lat: d.lat, air, trk: d.trk });
      ground.push({ type: "Feature", properties: { kind: "dot" }, geometry: { type: "Point", coordinates: [d.lon, d.lat] } });
      if (amsl - g >= 1) lineVerts([rel(merc(d.lon, d.lat, g)), rel(air)], stalks);
      if (d.track && d.track.length > 1)
        ground.push({ type: "Feature", properties: { kind: "track", color: d.color }, geometry: { type: "LineString", coordinates: d.track.map((p) => [p[1], p[0]]) } });
    }
    // operator (jak w 2D): fioletowy kwadrat na ziemi, przerywana linia do miejsca pod dronem
    const ops = new Map(), opKey = (o) => o[0].toFixed(6) + "," + o[1].toFixed(6);
    for (const d of s.drones) if (d.op) {
      ops.set(opKey(d.op), { op: d.op, title: `operator · ${d.label}` });
      ground.push({ type: "Feature", properties: { kind: "op" }, geometry: { type: "LineString", coordinates: [[d.op[1], d.op[0]], [d.lon, d.lat]] } });
    }
    for (const f of s.hist || []) if (f.op && !ops.has(opKey(f.op))) ops.set(opKey(f.op), { op: f.op, title: `operator · ${f.label || ""}` });
    if (stalks.length) parts.push({ verts: stalks, color: "#f1f5f9", width: 1.5 });
    if (s.sel) ground.push({ type: "Feature", properties: { kind: "sel" }, geometry: { type: "LineString", coordinates: [[s.sel.from[1], s.sel.from[0]], [s.sel.to[1], s.sel.to[0]]] } });
    layer.set(origin ?? [0, 0, 0], parts, placed);
    map.getSource("ground")?.setData({ type: "FeatureCollection", features: ground });

    // znaczniki: drony (strzałka + podpis, podnoszone na wysokość), anteny, Ty
    const want = new Map();
    for (const d of s.drones) {
      const hTxt = d.agl != null ? `↑${Math.round(d.agl)} m AGL` : d.rel != null ? `↑${Math.round(d.rel)} m nad startem` : "";
      want.set("d:" + d.k, { lat: d.lat, lon: d.lon, cls: "m3drone" + (d.sel ? " sel" : "") + (d.stale ? " stale" : ""),
        html: `${arrowSvg(d.stale ? "#7b8794" : d.color, d.trk)}<div class="m3lbl">${d.label}${hTxt ? ` <small>${hTxt}</small>` : ""}</div>`,
        click: d.k, z: d.sel ? 3 : 2 });
    }
    for (const a of s.ants) want.set("a:" + a.key, { lat: a.lat, lon: a.lon, cls: "m3ant" + (a.sel ? " sel" : ""), html: "📡", title: `Antena ${a.name}`, z: 1 });
    for (const [key, o] of ops) want.set("o:" + key, { lat: o.op[0], lon: o.op[1], cls: "m3op", html: "", title: o.title.replace(/<[^>]*>/g, ""), z: 1 });
    if (s.me) want.set("me", { lat: s.me.lat, lon: s.me.lon, cls: "m3me", html: "", title: "Ty", z: 1 });
    for (const [id, mk] of markers) if (!want.has(id)) { mk.remove(); markers.delete(id); }
    for (const [id, w] of want) {
      let mk = markers.get(id);
      if (!mk) {
        const wrap = document.createElement("div"), inner = document.createElement("div");
        wrap.appendChild(inner);
        if (w.click) wrap.addEventListener("click", (e) => { e.stopPropagation(); last.onPick?.(w.click); });
        mk = new ml.Marker({ element: wrap, anchor: "center" }).setLngLat([w.lon, w.lat]).addTo(map);
        markers.set(id, mk);
      }
      const wrap = mk.getElement(), el = wrap.firstChild;
      wrap.style.zIndex = w.z;
      if (el.className !== w.cls) el.className = w.cls;
      if (el._html !== w.html) { el.innerHTML = w.html; el._html = w.html; }
      if (w.title) el.title = w.title;
      mk.setLngLat([w.lon, w.lat]);
    }
    map.triggerRepaint();  // podniesienie strzałek liczone przy rysowaniu
  }

  let curBase = null, proto = false;
  async function open(container, opts) {
    await load();
    ml = window.maplibregl;
    if (!proto && ortho()) { ml.addProtocol("riddsm", (params) => ortho().demTile(params)); proto = true; }
    curBase = opts.base;
    if (!box) {
      box = document.createElement("div");
      box.id = "map3d";
      container.appendChild(box);
    }
    box.hidden = false;
    if (!map) {
      styleReady = false;
      map = new ml.Map({ container: box, style: style(opts.base), center: [opts.lon, opts.lat], zoom: opts.zoom, pitch: 60, maxPitch: 75,
        attributionControl: { compact: true } });
      map.addControl(new ml.NavigationControl({ visualizePitch: true }), "top-left");  // tam, gdzie +/- na mapie 2D; po prawej pasek mapy
      shownBase = opts.base; shownDem = demKey();
      map.on("load", () => { addAir(); styleReady = true; sync(); });
      map.on("error", (e) => { errors.push(String(e?.error?.message || e?.error || e).slice(0, 200)); if (errors.length > 20) errors.shift(); });
    } else {
      map.resize();
      map.jumpTo({ center: [opts.lon, opts.lat], zoom: opts.zoom, pitch: Math.max(map.getPitch(), 45) });
    }
    clearInterval(timer);
    timer = setInterval(build, 1000);  // teren dochodzi kafelkami - wysokości przeliczane co sekundę
    onCloseCb = opts.onClose || null;
  }
  function addAir() { layer = makeLayer(); map.addLayer(layer); }

  function close() {
    if (!box || box.hidden) return;
    box.hidden = true;
    clearInterval(timer);
    const c = map?.getCenter();
    onCloseCb?.(c ? { lat: c.lat, lon: c.lng, zoom: map.getZoom() } : null);
  }

  // podmiana w działającej mapie tylko tego, co się zmieniło (mapa bazowa, teren, ortofotomapy) - bez setStyle:
  // pełne przeładowanie stylu z włączonym terenem zatrzymywało rysowanie (błąd MapLibre w terrainDepth)
  let shownBase = null, shownDem = null;
  function sync() {
    if (!map || !styleReady) return;
    try {
      const first = () => map.getStyle().layers.find((l) => l.id.startsWith("ortho-"))?.id || "tracks";
      if (shownBase !== curBase) {
        map.removeLayer("base"); map.removeSource("base");
        map.addSource("base", baseSrc(curBase));
        map.addLayer({ id: "base", type: "raster", source: "base" }, map.getStyle().layers[0]?.id);
        shownBase = curBase;
      }
      if (shownDem !== demKey()) {
        map.setTerrain(null);
        map.removeLayer("shade"); map.removeSource("shade"); map.removeSource("dem");
        map.addSource("dem", demSrc()); map.addSource("shade", shadeSrc());
        map.addLayer(SHADE, first());
        map.setTerrain({ source: "dem", exaggeration: 1 });
        shownDem = demKey();
      }
      const want = new Map((ortho()?.orthos() ?? []).map((o) => ["ortho-" + o.id, o]));
      for (const l of map.getStyle().layers.filter((x) => x.id.startsWith("ortho-") && !want.has(x.id))) { map.removeLayer(l.id); map.removeSource(l.id); }
      for (const [id, o] of want) if (!map.getLayer(id)) { map.addSource(id, orthoSrc(o)); map.addLayer(orthoLayer(o), "tracks"); }
    } catch (e) { errors.push("zmiana warstw 3D: " + (e?.message || e)); }
    build();
  }
  function setBase(base) { curBase = base; sync(); }

  return {
    open, close, setBase,
    isOpen: () => !!box && !box.hidden,
    // przesunięcie widoku 3D (przyciski paska mapy: Dopasuj, Moja pozycja, Antena)
    refresh: () => sync(),  // zmiana ortofotomap / modelu pokrycia terenu
    fitBounds([w, s, e, n]) { if (map && box && !box.hidden) map.fitBounds([[w, s], [e, n]], { padding: 40, maxZoom: 18, pitch: map.getPitch(), duration: 700 }); },
    flyTo(lat, lon, zoom) { if (map && box && !box.hidden) map.easeTo({ center: [lon, lat], zoom: zoom ?? map.getZoom(), duration: 700 }); },
    update(state) { last = state; if (box && !box.hidden) build(); },
    debug: () => ({ loaded: map?.loaded(), styleReady, sources: map ? Object.keys(map.getStyle()?.sources || {}) : null,
      dem: map?.getStyle()?.sources?.dem?.tiles?.[0],
      cam: map ? { z: +map.getZoom().toFixed(2), p: Math.round(map.getPitch()), c: map.getCenter(), terrain: map.getTerrain(),
        elev: map.queryTerrainElevation(map.getCenter()), demLoaded: map.getSource("dem")?.loaded?.(), tilesLoaded: map.areTilesLoaded() } : null, errors: errors.slice(), markers: [...markers.keys()],
      lifts: [...markers.entries()].map(([k, m]) => [k, Math.round(m.getOffset().y)]) }),
  };
})();
