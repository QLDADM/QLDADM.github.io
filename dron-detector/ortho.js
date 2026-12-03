// Własna ortofotomapa i model pokrycia terenu (przycisk „🗺 Ortofoto” na pasku mapy) - jak ortofotomapy w DroneHub DQ
// (components/OrthoLayer.tsx): zdjęcie leży nad mapą bazową, pod dronami; w widoku 3D na terenie.
// Ortofotomapa to płaskie zdjęcie. Budynki i drzewa w 3D daje model pokrycia terenu (NMPT / DSM): z programu do zdjęć
// z drona (WebODM, Pix4D, DJI Terra - zapisują go obok ortofotomapy) albo z Geoportalu (NMPT, plik ASC lub GeoTIFF).
// Tam, gdzie jest model, teren widoku 3D bierze wysokości z niego (budynki, drzewa), dalej - zwykły teren (Terrarium).
// Pliki: GeoTIFF w PL-1992, PL-2000, UTM, WGS-84 albo Web Mercator; ASC z Geoportalu (PL-1992 / PL-2000, rozpoznawane
// po współrzędnych albo z pliku .prj). Przy wczytaniu przeliczane na siatkę w stopniach (zdjęcie najwyżej 4096 px na bok,
// model 2048). Ze stroną serwera wynik idzie na serwer (/api/ortho) - widzi go cała grupa na każdym urządzeniu;
// bez serwera (strona z Bluetooth) zapis w tej przeglądarce (IndexedDB). Włączenie / wyłączenie - osobno w każdej przeglądarce.
// Biblioteki geotiff.js i proj4 ładowane dopiero przy wczytywaniu pliku.
"use strict";
const RidOrtho = (() => {
  const LIBS = ["https://unpkg.com/geotiff@2.1.3/dist-browser/geotiff.js", "https://unpkg.com/proj4@2.15.0/dist/proj4.js"];
  const TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
  const ORTHO_MAX = 4096, DSM_MAX = 2048;
  let items = [], changed = () => {}, version = 1, ready = null;
  const urls = new Map();  // id zdjęcia -> adres obiektu (blob:)

  // ---- biblioteki
  let libs = null;
  function loadLibs() {
    if (window.GeoTIFF && window.proj4) return Promise.resolve();
    libs ??= Promise.all(LIBS.map((src) => new Promise((ok, bad) => {
      const s = document.createElement("script");
      s.src = src;
      s.crossOrigin = "anonymous";
      s.onload = ok;
      s.onerror = () => bad(new Error("nie udało się pobrać biblioteki do odczytu pliku (internet?)"));
      document.head.appendChild(s);
    }))).catch((e) => { libs = null; throw e; });
    return libs;
  }

  // ---- zapis w przeglądarce
  function db() {
    return new Promise((ok, bad) => {
      const r = indexedDB.open("rid-ortho", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" });
      r.onsuccess = () => ok(r.result);
      r.onerror = () => bad(r.error);
    });
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((ok, bad) => {
      const t = d.transaction("items", mode), st = t.objectStore("items"), r = fn(st);
      t.oncomplete = () => { d.close(); ok(r?.result); };
      t.onerror = () => { d.close(); bad(t.error); };
    });
  }
  const SRV = () => !!window.RID_SERVER;
  // wyłączone w tej przeglądarce (tryb serwera - lista jest wspólna dla grupy, włączenie nie)
  const off = new Set((() => { try { return JSON.parse(localStorage.getItem("rid-ortho-off") || "[]"); } catch { return []; } })());
  const saveOff = () => { try { localStorage.setItem("rid-ortho-off", JSON.stringify([...off])); } catch { /* bez zapisu */ } };
  function init() {
    ready ??= (SRV() ? initServer() : tx("readonly", (st) => st.getAll()).then((all) => {
      items = (all || []).sort((a, b) => a.created - b.created);
      changed();
    })).catch(() => { items = items || []; });
    return ready;
  }
  const save = (it) => tx("readwrite", (st) => st.put(it));
  // lista grupy z serwera; dane już pobrane zostają w pamięci
  async function refresh() {
    if (!SRV()) return;
    const r = await fetch("/api/ortho");
    if (!r.ok) throw new Error(`serwer ${r.status}`);
    const had = new Map(items.map((i) => [i.id, i])), dsmBefore = items.filter((i) => i.kind === "dsm").map((i) => i.id).join();
    items = (await r.json()).map((m) => ({ ...m, on: !off.has(m.id), data: had.get(m.id)?.data, blob: had.get(m.id)?.blob }));
    if (items.filter((i) => i.kind === "dsm").map((i) => i.id).join() !== dsmBefore) version++;
    changed();
  }
  async function initServer() {
    await refresh();
    // pliki zapisane dotąd tylko w tej przeglądarce - na serwer (raz), potem usunięte z przeglądarki
    let local = [];
    try { local = (await tx("readonly", (st) => st.getAll())) || []; } catch { /* brak IndexedDB */ }
    for (const it of local) {
      try { await upload(it); await tx("readwrite", (st) => st.delete(it.id)); } catch (e) { console.warn("ortofoto na serwer:", e); }
    }
    if (local.length) await refresh();
  }
  // wysłanie gotowego wyniku na serwer (XMLHttpRequest - postęp wysyłania)
  function upload(it, onFrac) {
    const q = new URLSearchParams({ kind: it.kind, name: it.name, bbox: it.bbox.join(","), w: it.w || 0, h: it.h || 0, info: it.info || "" });
    const body = it.kind === "ortho" ? it.blob : new Blob([it.data.buffer]);
    return new Promise((ok, bad) => {
      const x = new XMLHttpRequest();
      x.open("POST", "/api/ortho?" + q);
      x.setRequestHeader("Content-Type", it.kind === "ortho" ? it.blob.type || "image/png" : "application/octet-stream");
      x.upload.onprogress = (e) => { if (e.lengthComputable) onFrac?.(e.loaded / e.total); };
      x.onload = () => {
        let j = null;
        try { j = JSON.parse(x.responseText); } catch { /* nie JSON */ }
        if (x.status >= 200 && x.status < 300 && j) ok(j);
        else bad(new Error(j?.detail ? `serwer: ${j.detail}` : `serwer odpowiedział ${x.status}`));
      };
      x.onerror = () => bad(new Error("brak połączenia z serwerem"));
      x.send(body);
    });
  }
  // zapis wyniku: na serwer (tryb serwera) albo w przeglądarce
  async function store(it, progress) {
    if (!SRV()) { await save(it); items.push(it); return it; }
    const m = await upload(it, part(progress, "Wysyłam na serwer", 0.96, 1));
    const s = { ...m, on: true, data: it.data, blob: it.blob };
    off.delete(m.id); saveOff();
    items.push(s);
    return s;
  }
  // siatka wysokości modelu (z serwera pobierana przy pierwszym użyciu)
  const dataOf = (it) => it.data ? Promise.resolve(it.data) : (it._load ??= fetch(`/api/ortho/${it.id}/data`)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`model ${r.status}`)))).then((b) => (it.data = new Float32Array(b)))
    .catch((e) => { it._load = null; throw e; }));

  // ---- układy współrzędnych (kody EPSG z GeoTIFF / .prj)
  function crsDef(code) {
    if (code === 4326 || code === 4258) return "WGS84";
    if (code === 3857 || code === 900913) return "EPSG:3857";
    if (code === 2180) return "+proj=tmerc +lat_0=0 +lon_0=19 +k=0.9993 +x_0=500000 +y_0=-5300000 +ellps=GRS80 +units=m +no_defs";
    if (code >= 2176 && code <= 2179) {
      const z = code - 2176 + 5;  // strefy 5-8 PL-2000
      return `+proj=tmerc +lat_0=0 +lon_0=${z * 3} +k=0.999923 +x_0=${z * 1000000 + 500000} +y_0=0 +ellps=GRS80 +units=m +no_defs`;
    }
    if (code > 32600 && code <= 32660) return `+proj=utm +zone=${code - 32600} +datum=WGS84 +units=m +no_defs`;
    if (code > 25800 && code <= 25860) return `+proj=utm +zone=${code - 25800} +ellps=GRS80 +units=m +no_defs`;
    return null;
  }
  const CRS_NAME = { 4326: "WGS-84", 4258: "ETRS89", 3857: "Web Mercator", 2180: "PL-1992", 2176: "PL-2000 strefa 5", 2177: "PL-2000 strefa 6",
    2178: "PL-2000 strefa 7", 2179: "PL-2000 strefa 8" };
  const crsName = (c) => CRS_NAME[c] || (c > 32600 && c <= 32660 ? `UTM ${c - 32600}N` : c > 25800 && c <= 25860 ? `ETRS89 UTM ${c - 25800}N` : `EPSG:${c}`);
  function converter(code) {
    const def = crsDef(code);
    if (!def) throw new Error(`nieobsługiwany układ współrzędnych (EPSG:${code}) - zapisz plik w PL-1992 (EPSG:2180), UTM albo WGS-84`);
    if (def === "WGS84") return { fwd: (lon, lat) => [lon, lat], inv: (x, y) => [x, y] };
    const p = window.proj4(def);
    return { fwd: (lon, lat) => p.forward([lon, lat]), inv: (x, y) => p.inverse([x, y]) };
  }
  // ASC z Geoportalu nie zapisuje układu: z pliku .prj, a bez niego po zakresie współrzędnych (PL-1992 albo PL-2000)
  function guessCrs(x, y, prj) {
    if (prj) {
      if (/CS92|1992/i.test(prj)) return 2180;
      const z = prj.match(/CS2000[^0-9]*zone[_ ]?([5-8])|2000[^0-9]*strefa[_ ]?([5-8])/i);
      if (z) return 2176 + (+(z[1] || z[2]) - 5);
      const u = prj.match(/UTM[_ ]zone[_ ](\d+)N/i);
      if (u) return 32600 + +u[1];
      if (/^GEOGCS/i.test(prj.trim())) return 4326;
    }
    if (x > 100000 && x < 900000 && y > 100000 && y < 800000) return 2180;
    if (x > 5300000 && x < 8700000 && y > 5400000 && y < 6200000) return 2176 + Math.floor(x / 1000000) - 5;
    if (Math.abs(x) <= 180 && Math.abs(y) <= 90) return 4326;
    throw new Error("nie rozpoznano układu współrzędnych pliku ASC - dołącz plik .prj");
  }

  // ---- przeliczenie rastra z jego układu na siatkę w stopniach
  // src: { w, h, x0, y0, dx, dy } - środek piksela (c, r) w układzie pliku to (x0 + (c + 0.5) dx, y0 + (r + 0.5) dy)
  function geoBox(src, cv) {
    let w = 180, s = 90, e = -180, n = -90;
    for (let i = 0; i <= 8; i++) for (const [fx, fy] of [[i / 8, 0], [i / 8, 1], [0, i / 8], [1, i / 8]]) {
      const [lon, lat] = cv.inv(src.x0 + fx * src.w * src.dx, src.y0 + fy * src.h * src.dy);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat);
    }
    if (!(e > w && n > s) || w < -180 || e > 180 || s < -85 || n > 85) throw new Error("plik nie ma poprawnego położenia na mapie (georeferencji)");
    return [w, s, e, n];
  }
  // dla każdego piksela wyniku: kolumna i wiersz w pliku (z siatki punktów kontrolnych - szybko i dokładnie dla zdjęć z drona)
  async function reproject(src, cv, max, alloc, visit, onFrac) {
    const box = geoBox(src, cv), [w, s, e, n] = box;
    const kx = Math.cos(((s + n) / 2) * Math.PI / 180), aspect = ((e - w) * kx) / (n - s);
    const side = Math.min(max, Math.round(Math.max(src.w, src.h) * 1.05));
    const ow = Math.max(1, Math.round(aspect >= 1 ? side : side * aspect)), oh = Math.max(1, Math.round(aspect >= 1 ? side / aspect : side));
    alloc(ow, oh);
    const G = 48, cc = new Float64Array((G + 1) * (G + 1)), rr = new Float64Array((G + 1) * (G + 1));
    for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) {
      const [x, y] = cv.fwd(w + (i / G) * (e - w), n - (j / G) * (n - s));
      cc[j * (G + 1) + i] = (x - src.x0) / src.dx - 0.5;
      rr[j * (G + 1) + i] = (y - src.y0) / src.dy - 0.5;
    }
    for (let py = 0; py < oh; py++) {
      if (py % 64 === 0) { onFrac?.(py / oh); await breath(); }  // przerwa dla strony (pasek postępu, przycisk Przerwij)
      const v = ((py + 0.5) / oh) * G, j = Math.min(G - 1, Math.floor(v)), fv = v - j;
      for (let px = 0; px < ow; px++) {
        const u = ((px + 0.5) / ow) * G, i = Math.min(G - 1, Math.floor(u)), fu = u - i, a = j * (G + 1) + i, b = a + G + 1;
        const c = (cc[a] * (1 - fu) + cc[a + 1] * fu) * (1 - fv) + (cc[b] * (1 - fu) + cc[b + 1] * fu) * fv;
        const r = (rr[a] * (1 - fu) + rr[a + 1] * fu) * (1 - fv) + (rr[b] * (1 - fu) + rr[b + 1] * fu) * fv;
        visit(py * ow + px, c, r);
      }
    }
    return { w: ow, h: oh, bbox: box };
  }

  // ---- postęp i przerywanie wczytywania
  let stopAsked = false, folderStop = false;
  async function breath() {
    await new Promise((r) => setTimeout(r, 0));
    if (stopAsked) throw new Error("przerwano");
  }
  // etap wczytywania: część [a, b] całego paska
  const part = (progress, label, a, b) => (f) => progress?.(label, a + (b - a) * Math.max(0, Math.min(1, f)));
  // GeoTIFF czytany pasami (geotiff.js nie podaje postępu) - po każdym pasie postęp i przerwa
  async function readStrips(img, tw, th, read, onFrac) {
    const W = img.getWidth(), H = img.getHeight(), N = Math.max(1, Math.min(40, Math.floor(th / 16)));
    let out = null, ch = 0;
    for (let i = 0; i < N; i++) {
      const r0 = Math.round((i * th) / N), r1 = Math.round(((i + 1) * th) / N);
      if (r1 <= r0) continue;
      const y0 = Math.min(H - 1, Math.round((r0 * H) / th)), y1 = Math.max(y0 + 1, Math.min(H, Math.round((r1 * H) / th)));
      const piece = await read({ window: [0, y0, W, y1], width: tw, height: r1 - r0 });
      if (!out) { ch = Math.round(piece.length / (tw * (r1 - r0))); out = new piece.constructor(tw * th * ch); }
      out.set(piece, r0 * tw * ch);
      onFrac((i + 1) / N);
      await breath();
    }
    return out;
  }
  const readText = (file, onFrac) => new Promise((ok, bad) => {
    const fr = new FileReader();
    fr.onprogress = (e) => { if (e.lengthComputable) onFrac(e.loaded / e.total); };
    fr.onload = () => ok(fr.result);
    fr.onerror = () => bad(fr.error || new Error("nie udało się odczytać pliku"));
    fr.readAsText(file);
  });

  // ---- GeoTIFF: obraz o rozmiarze najbliższym docelowemu (podglądy w pliku - duże zdjęcia czytane szybko)
  async function tiffSource(file, max) {
    const tiff = await window.GeoTIFF.fromBlob(file), img0 = await tiff.getImage();
    const W = img0.getWidth(), H = img0.getHeight();
    const keys = img0.getGeoKeys() || {};
    const code = keys.ProjectedCSTypeGeoKey && keys.ProjectedCSTypeGeoKey !== 32767 ? keys.ProjectedCSTypeGeoKey
      : keys.GeographicTypeGeoKey && keys.GeographicTypeGeoKey !== 32767 ? keys.GeographicTypeGeoKey : null;
    if (!code) throw new Error("plik nie ma zapisanego układu współrzędnych (to nie jest GeoTIFF z georeferencją?)");
    const [x0, y0] = img0.getOrigin(), [rx, ry] = img0.getResolution();
    const k = Math.min(1, max / Math.max(W, H)), tw = Math.max(1, Math.round(W * k)), th = Math.max(1, Math.round(H * k));
    let img = img0;
    const n = await tiff.getImageCount();
    for (let i = 1; i < n; i++) {
      const o = await tiff.getImage(i);
      if ((o.fileDirectory.NewSubfileType || 0) & 4) continue;  // maska przezroczystości, nie podgląd
      if (o.getWidth() >= tw && o.getWidth() < img.getWidth()) img = o;
    }
    return { img, code, nodata: img0.getGDALNoData(), src: { w: tw, h: th, x0, y0, dx: (rx * W) / tw, dy: (ry * H) / th } };
  }

  // ---- ortofotomapa
  async function addOrtho(file, progress) {
    stopAsked = false;
    progress?.("Pobieram bibliotekę do odczytu…", 0);
    await loadLibs();
    progress?.(`Czytam ${file.name}…`, 0.02);
    const t = await tiffSource(file, ORTHO_MAX), cv = converter(t.code), { w: sw, h: sh } = t.src;
    const rgb = await readStrips(t.img, sw, sh, (o) => t.img.readRGB({ ...o, interleave: true, enableAlpha: true }),
      part(progress, `Czytam ${file.name}`, 0.02, 0.7));
    const ch = Math.round(rgb.length / (sw * sh)), nd = t.nodata;
    let out = null, alpha = false;
    const res = await reproject(t.src, cv, ORTHO_MAX, (w, h) => { out = new Uint8ClampedArray(w * h * 4); }, (o, c, r) => {
      const ci = Math.round(c), ri = Math.round(r);
      if (ci < 0 || ri < 0 || ci >= sw || ri >= sh) { alpha = true; return; }
      const s = (ri * sw + ci) * ch;
      if ((ch === 4 && rgb[s + 3] === 0) || (nd != null && rgb[s] === nd && rgb[s + 1] === nd && rgb[s + 2] === nd)) { alpha = true; return; }
      const d = o * 4;
      out[d] = rgb[s]; out[d + 1] = rgb[s + 1]; out[d + 2] = rgb[s + 2]; out[d + 3] = 255;
    }, part(progress, "Przeliczam położenie", 0.7, 0.92));
    progress?.(SRV() ? "Przygotowuję do wysłania…" : "Zapisuję w przeglądarce…", 0.94);
    const cvs = canvas(res.w, res.h);
    cvs.getContext("2d").putImageData(new ImageData(out, res.w, res.h), 0, 0);
    const blob = await toBlob(cvs, alpha ? "image/png" : "image/jpeg");
    const it = { id: "o" + Date.now(), kind: "ortho", name: file.name, created: Date.now(), on: true, bbox: res.bbox, blob,
      info: `${crsName(t.code)} · ${res.w}×${res.h} px` };
    const done = await store(it, progress);
    progress?.("Gotowe", 1);
    changed();
    return done;
  }

  // ---- model pokrycia terenu (NMPT / DSM)
  async function parseAsc(text, onFrac) {
    const head = {};
    let pos = 0;
    for (;;) {  // nagłówek: ncols, nrows, xllcorner/xllcenter, yllcorner/yllcenter, cellsize, nodata_value
      const end = text.indexOf("\n", pos), line = text.slice(pos, end < 0 ? undefined : end).trim();
      const m = line.match(/^([a-z_]+)\s+(\S+)$/i);
      if (!m) break;
      head[m[1].toLowerCase()] = parseFloat(m[2]);
      pos = end + 1;
    }
    const W = head.ncols, H = head.nrows, cs = head.cellsize;
    if (!(W > 0 && H > 0 && cs > 0)) throw new Error("to nie jest plik ASC (siatka wysokości) - brak nagłówka ncols / nrows / cellsize");
    const x0 = head.xllcorner ?? (head.xllcenter - cs / 2), yll = head.yllcorner ?? (head.yllcenter - cs / 2);
    const data = new Float32Array(W * H), nd = head.nodata_value;
    let i = 0, num = "";
    for (let p = pos; p <= text.length && i < W * H; p++) {
      if ((p & 0x1fffff) === 0) { onFrac?.(p / text.length); await breath(); }
      const ch = p < text.length ? text.charCodeAt(p) : 32;
      if (ch === 32 || ch === 10 || ch === 13 || ch === 9) {
        if (num) { const v = parseFloat(num); data[i++] = v === nd ? NaN : v; num = ""; }
      } else num += text[p];
    }
    return { W, H, data, x0, y0: yll + H * cs, rx: cs, ry: -cs };
  }
  async function dsmSource(files, progress) {
    const main = files.find((f) => /\.(tiff?|asc)$/i.test(f.name));
    if (!main) throw new Error("wybierz plik .tif / .tiff albo .asc");
    progress?.(`Czytam ${main.name}…`, 0.02);
    if (/\.asc$/i.test(main.name)) {
      const prjFile = files.find((f) => /\.prj$/i.test(f.name) && f.name.replace(/\.[^.]+$/, "") === main.name.replace(/\.[^.]+$/, ""))
        || files.find((f) => /\.prj$/i.test(f.name));
      const text = await readText(main, part(progress, `Czytam ${main.name}`, 0.02, 0.35));
      await breath();
      const a = await parseAsc(text, part(progress, "Odczytuję wysokości", 0.35, 0.65)), code = guessCrs(a.x0, a.y0, prjFile ? await prjFile.text() : null);
      // zmniejszenie do DSM_MAX (najbliższy piksel)
      const k = Math.min(1, DSM_MAX / Math.max(a.W, a.H)), w = Math.round(a.W * k), h = Math.round(a.H * k);
      let data = a.data;
      if (k < 1) {
        data = new Float32Array(w * h);
        for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) data[r * w + c] = a.data[Math.floor((r + 0.5) / k) * a.W + Math.floor((c + 0.5) / k)];
      }
      return { name: main.name, code, data, src: { w, h, x0: a.x0, y0: a.y0, dx: (a.rx * a.W) / w, dy: (a.ry * a.H) / h } };
    }
    const t = await tiffSource(main, DSM_MAX);
    const r = await readStrips(t.img, t.src.w, t.src.h, (o) => t.img.readRasters({ ...o, samples: [0], interleave: true }),
      part(progress, `Czytam ${main.name}`, 0.02, 0.65));
    const data = new Float32Array(r.length), nd = t.nodata;
    for (let i = 0; i < r.length; i++) { const v = r[i]; data[i] = (nd != null && v === nd) || v < -1000 || v > 9000 ? NaN : v; }
    return { name: main.name, code: t.code, data, src: t.src };
  }
  async function addDsm(files, progress) {
    stopAsked = false;
    progress?.("Pobieram bibliotekę do odczytu…", 0);
    await loadLibs();
    const d = await dsmSource(files, progress), cv = converter(d.code), { w: sw, h: sh } = d.src;
    let out = null;
    const res = await reproject(d.src, cv, DSM_MAX, (w, h) => { out = new Float32Array(w * h); }, (o, c, r) => { out[o] = bilinear(d.data, sw, sh, c, r); },
      part(progress, "Przeliczam położenie", 0.65, 0.88));
    const shift = await alignShift(out, res.w, res.h, res.bbox, part(progress, "Dopasowuję wysokości do terenu", 0.88, 0.96));
    progress?.(SRV() ? "Przygotowuję do wysłania…" : "Zapisuję w przeglądarce…", 0.96);
    if (shift) for (let i = 0; i < out.length; i++) out[i] -= shift;
    const it = { id: "m" + Date.now(), kind: "dsm", name: d.name, created: Date.now(), on: true, bbox: res.bbox, w: res.w, h: res.h, data: out,
      info: `${crsName(d.code)} · ${res.w}×${res.h}${shift ? ` · wysokości przesunięte o ${shift > 0 ? "−" : "+"}${Math.abs(shift).toFixed(1)} m do terenu` : ""}` };
    const done = await store(it, progress);
    progress?.("Gotowe", 1);
    version++;
    changed();
    return done;
  }
  function bilinear(a, w, h, c, r) {
    if (c < -0.5 || r < -0.5 || c > w - 0.5 || r > h - 0.5) return NaN;
    const c0 = Math.max(0, Math.min(w - 1, Math.floor(c))), r0 = Math.max(0, Math.min(h - 1, Math.floor(r)));
    const c1 = Math.min(w - 1, c0 + 1), r1 = Math.min(h - 1, r0 + 1), fc = Math.max(0, Math.min(1, c - c0)), fr = Math.max(0, Math.min(1, r - r0));
    const v00 = a[r0 * w + c0], v01 = a[r0 * w + c1], v10 = a[r1 * w + c0], v11 = a[r1 * w + c1];
    if (Number.isNaN(v00 + v01 + v10 + v11)) {  // brzeg danych - najbliższy piksel
      return a[(fr < 0.5 ? r0 : r1) * w + (fc < 0.5 ? c0 : c1)];
    }
    return (v00 * (1 - fc) + v01 * fc) * (1 - fr) + (v10 * (1 - fc) + v11 * fc) * fr;
  }
  // programy do zdjęć z drona zapisują często wysokości nad elipsoidą (w Polsce ok. 30-45 m więcej niż nad poziomem morza):
  // porównanie z terenem Terrarium - najniższe różnice to ziemia (budynki i drzewa są wyżej); przesunięcie, gdy > 1,5 m
  async function alignShift(data, w, h, [W, S, E, N], onFrac) {
    let z = 14;
    while (z > 8 && (lon2x(E, z) - lon2x(W, z) + 1) * (lat2y(S, z) - lat2y(N, z) + 1) > 9) z--;
    const diffs = [], all = (lon2x(E, z) - lon2x(W, z) + 1) * (lat2y(S, z) - lat2y(N, z) + 1);
    let done = 0;
    try {
      for (let ty = lat2y(N, z); ty <= lat2y(S, z); ty++) for (let tx = lon2x(W, z); tx <= lon2x(E, z); tx++) {
        const t = await terrarium(z, tx, ty);
        onFrac?.(++done / all);
        for (let j = 0; j < 40; j++) for (let i = 0; i < 40; i++) {
          const lon = W + ((i + 0.5) / 40) * (E - W), lat = N - ((j + 0.5) / 40) * (N - S);
          const px = (lonF(lon, z) - tx) * 256, py = (latF(lat, z) - ty) * 256;
          if (px < 0 || py < 0 || px >= 256 || py >= 256) continue;
          const v = data[Math.min(h - 1, Math.floor(((N - lat) / (N - S)) * h)) * w + Math.min(w - 1, Math.floor(((lon - W) / (E - W)) * w))];
          if (!Number.isNaN(v)) diffs.push(v - t.h[Math.floor(py) * 256 + Math.floor(px)]);
        }
      }
    } catch { return 0; }  // bez internetu - bez dopasowania
    if (diffs.length < 20) return 0;
    diffs.sort((a, b) => a - b);
    const p = diffs[Math.floor(diffs.length * 0.1)];
    return Math.abs(p) > 1.5 ? Math.round(p * 10) / 10 : 0;
  }

  // ---- cały folder (wynik WebODM / Pix4D / DJI Terra, arkusze NMPT z Geoportalu): pliki rozpoznawane same -
  // kolorowy GeoTIFF = ortofotomapa, jednokanałowy GeoTIFF i ASC = model pokrycia; pomijane: model samego gruntu
  // (DTM / NMT - bez budynków i drzew), maski, kopie „.original”, pliki bez położenia na mapie
  async function addFolder(files, progress) {
    folderStop = false;
    const path = (f) => f.webkitRelativePath || f.name;
    const ground = (n) => /(^|[^a-z])(dtm|nmt)([^a-z]|$)/i.test(n) && !/nmpt|dsm/i.test(n);
    const all = [...files], skipped = [], jobs = [];
    const cand = all.filter((f) => /\.(tiff?|asc)$/i.test(f.name));
    if (!cand.length) throw new Error("w folderze nie ma plików .tif / .tiff ani .asc");
    progress?.("Pobieram bibliotekę do odczytu…", 0);
    await loadLibs();
    for (const [i, f] of cand.entries()) {
      progress?.(`Sprawdzam pliki ${i + 1}/${cand.length}`, (0.05 * i) / cand.length);
      const n = path(f);
      if (ground(n)) { skipped.push(`${f.name} (model gruntu bez budynków)`); continue; }
      if (/mask|\.original\./i.test(f.name)) { skipped.push(`${f.name} (plik pomocniczy)`); continue; }
      if (/\.asc$/i.test(f.name)) {
        const base = f.name.replace(/\.[^.]+$/, ""), prj = all.find((x) => /\.prj$/i.test(x.name) && x.name.replace(/\.[^.]+$/, "") === base);
        jobs.push({ kind: "dsm", arg: prj ? [f, prj] : [f], name: f.name });
        continue;
      }
      try {
        const img = await (await window.GeoTIFF.fromBlob(f)).getImage(), k = img.getGeoKeys() || {}, fd = img.fileDirectory;
        if (!(k.ProjectedCSTypeGeoKey || k.GeographicTypeGeoKey)) { skipped.push(`${f.name} (bez położenia na mapie)`); continue; }
        if (img.getWidth() < 64 || img.getHeight() < 64) { skipped.push(`${f.name} (za mały)`); continue; }
        const spp = img.getSamplesPerPixel(), bits = (fd.BitsPerSample || [8])[0], ph = fd.PhotometricInterpretation;
        if (spp >= 3 || ph === 2 || ph === 3 || ph === 6 || (spp <= 2 && bits === 8 && (fd.SampleFormat || [1])[0] === 1)) jobs.push({ kind: "ortho", arg: f, name: f.name });
        else jobs.push({ kind: "dsm", arg: [f], name: f.name });
      } catch { skipped.push(`${f.name} (nie da się odczytać)`); }
    }
    if (!jobs.length) throw new Error(`nie znaleziono ortofotomapy ani modelu pokrycia${skipped.length ? ` (pominięte: ${skipped.join(", ")})` : ""}`);
    jobs.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "ortho" ? -1 : 1));  // najpierw zdjęcia, potem modele
    const done = [];
    let box = null;
    for (const [i, j] of jobs.entries()) {
      if (folderStop) throw new Error("przerwano");
      const lead = `${i + 1}/${jobs.length} ${j.name}`, a = 0.05 + (0.95 * i) / jobs.length, b = 0.05 + (0.95 * (i + 1)) / jobs.length;
      const p = (t, f) => progress?.(`${lead} · ${t}`, a + (b - a) * (f ?? 0));
      try {
        const it = await (j.kind === "ortho" ? addOrtho(j.arg, p) : addDsm(j.arg, p));
        done.push(it);
        box = box ? [Math.min(box[0], it.bbox[0]), Math.min(box[1], it.bbox[1]), Math.max(box[2], it.bbox[2]), Math.max(box[3], it.bbox[3])] : it.bbox.slice();
      } catch (e) {
        if (e?.message === "przerwano") throw e;
        skipped.push(`${j.name} (${e.message || e})`);
      }
    }
    if (!done.length) throw new Error(`żaden plik się nie wczytał: ${skipped.join(", ")}`);
    const no = done.filter((x) => x.kind === "ortho").length, nm = done.length - no;
    const dir = (all[0].webkitRelativePath || "").split("/")[0] || "folder";
    return { name: dir, bbox: box, msg: `Wczytano z folderu „${dir}”: ${no ? `${no} ${no === 1 ? "ortofotomapa" : "ortofotomapy"}` : ""}${no && nm ? ", " : ""}${
      nm ? `${nm} ${nm === 1 ? "model budynków i drzew" : "modele budynków i drzew"}` : ""}.${skipped.length ? ` Pominięte: ${skipped.join(", ")}.` : ""}` };
  }

  // ---- kafelki
  const lonF = (lon, z) => ((lon + 180) / 360) * 2 ** z;
  const latF = (lat, z) => ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
  const lon2x = (lon, z) => Math.floor(lonF(lon, z)), lat2y = (lat, z) => Math.floor(latF(lat, z));
  const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
  const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
  function canvas(w, h) {
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    return c;
  }
  const toBlob = (c, type) => (c.convertToBlob ? c.convertToBlob({ type, quality: 0.9 }) : new Promise((ok) => c.toBlob(ok, type, 0.9)));

  // kafelek Terrarium z AWS jako wysokości (pamięć ostatnich 96)
  const tcache = new Map();
  function terrarium(z, x, y) {
    const k = `${z}/${x}/${y}`;
    if (tcache.has(k)) { const v = tcache.get(k); tcache.delete(k); tcache.set(k, v); return v; }
    const p = fetch(`${TERRARIUM}/${k}.png`).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`teren ${r.status}`)))).then(async (raw) => {
      const bmp = await createImageBitmap(new Blob([raw], { type: "image/png" }));
      const c = canvas(256, 256), g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      const px = g.getImageData(0, 0, 256, 256).data, h = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) h[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
      return { raw, h };
    });
    p.catch(() => tcache.delete(k));
    tcache.set(k, p);
    if (tcache.size > 96) tcache.delete(tcache.keys().next().value);
    return p;
  }

  // kafelek terenu widoku 3D (protokół riddsm:// w MapLibre): Terrarium, a w zasięgu modelu - wysokości z modelu
  async function demTile(params) {
    const m = params.url.match(/riddsm:\/\/[^/]+\/(\d+)\/(\d+)\/(\d+)/);
    if (!m) throw new Error("zły adres kafelka");
    const z = +m[1], x = +m[2], y = +m[3];
    const W = x2lon(x, z), E = x2lon(x + 1, z), N = y2lat(y, z), S = y2lat(y + 1, z);
    const models = items.filter((it) => it.kind === "dsm" && it.on && it.bbox[0] < E && it.bbox[2] > W && it.bbox[1] < N && it.bbox[3] > S);
    for (const it of models) await dataOf(it);
    let h;
    if (z <= 15) {
      const t = await terrarium(z, x, y);
      if (!models.length) return { data: t.raw.slice(0) };
      h = t.h.slice();
    } else {  // powyżej 15 - fragment kafelka z poziomu 15, powiększony
      const d = z - 15, px = x >> d, py = y >> d, t = await terrarium(15, px, py), n = 1 << d, sz = 256 / n;
      const ox = (x - px * n) * sz, oy = (y - py * n) * sz;
      h = new Float32Array(65536);
      for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) h[j * 256 + i] = bilinear(t.h, 256, 256, ox + (i + 0.5) / n - 0.5, oy + (j + 0.5) / n - 0.5);
      if (!models.length) return { data: await encode(h) };
    }
    for (let j = 0; j < 256; j++) {
      const lat = y2lat(y + (j + 0.5) / 256, z);
      for (let i = 0; i < 256; i++) {
        const lon = W + ((i + 0.5) / 256) * (E - W);
        for (const it of models) {
          const [mw, ms, me, mn] = it.bbox;
          if (lon < mw || lon > me || lat < ms || lat > mn) continue;
          const v = bilinear(it.data, it.w, it.h, ((lon - mw) / (me - mw)) * it.w - 0.5, ((mn - lat) / (mn - ms)) * it.h - 0.5);
          if (!Number.isNaN(v)) { h[j * 256 + i] = v; break; }
        }
      }
    }
    return { data: await encode(h) };
  }
  async function encode(h) {
    const px = new Uint8ClampedArray(65536 * 4);
    for (let i = 0; i < 65536; i++) {
      const v = Math.max(0, Math.min(65535.99, h[i] + 32768));
      px[i * 4] = Math.floor(v / 256); px[i * 4 + 1] = Math.floor(v) % 256; px[i * 4 + 2] = Math.floor((v % 1) * 256); px[i * 4 + 3] = 255;
    }
    const c = canvas(256, 256);
    c.getContext("2d").putImageData(new ImageData(px, 256, 256), 0, 0);
    return (await toBlob(c, "image/png")).arrayBuffer();
  }

  function url(it) {
    if (SRV() && !it.blob) return `/api/ortho/${it.id}/data`;  // z serwera (pamięć podręczna przeglądarki)
    if (!urls.has(it.id)) urls.set(it.id, URL.createObjectURL(it.blob));
    return urls.get(it.id);
  }

  return {
    init, addOrtho, addDsm, addFolder, demTile,
    stop() { stopAsked = true; folderStop = true; },  // przerwanie wczytywania (przycisk „Przerwij”)
    onChange(f) { changed = f; },
    refresh, server: SRV,
    list: () => items.map(({ id, kind, name, on, bbox, info, created, by, can_delete }) => ({ id, kind, name, on, bbox, info, created, by,
      can_delete: SRV() ? !!can_delete : true })),
    async toggle(id, on) {
      const it = items.find((x) => x.id === id);
      if (!it) return;
      it.on = on;
      if (it.kind === "dsm") version++;
      changed();
      if (SRV()) { if (on) off.delete(id); else off.add(id); saveOff(); } else await save(it);
    },
    async remove(id) {
      const it = items.find((x) => x.id === id);
      if (!it) return;
      if (SRV()) {
        const r = await fetch(`/api/ortho/${id}`, { method: "DELETE" });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `serwer ${r.status}`);
      }
      items = items.filter((x) => x !== it);
      if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
      if (it.kind === "dsm") version++;
      changed();
      if (!SRV()) await tx("readwrite", (st) => st.delete(id));
    },
    // dla map: zdjęcia włączone [{id, url, bbox}], czy jest włączony model, wersja (zmiana = nowe kafelki terenu)
    orthos: () => items.filter((it) => it.kind === "ortho" && it.on).map((it) => ({ id: it.id, url: url(it), bbox: it.bbox })),
    dsmOn: () => items.some((it) => it.kind === "dsm" && it.on),
    version: () => version,
  };
})();
