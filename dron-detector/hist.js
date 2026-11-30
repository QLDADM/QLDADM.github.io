// Historia wykrytych dronów i ich tras - zapis w pamięci przeglądarki (IndexedDB), działa bez internetu.
//
// Lot = jeden dron (numer seryjny albo MAC) bez przerwy dłuższej niż GAP_MS. Każdy lot ma trasę [t, lat, lon, h, alt]
// (h - wysokość nad startem, alt - n.p.m.), najbliższe podejście do anteny (odległość i azymut) i podstawowe dane.
// Źródła: na żywo z płytek (note) i plik z karty CYD /rid/rid-RRRRMMDD.jsonl (importJsonl - ten sam format co sdlog.h).
"use strict";
const RidHist = (() => {
  const DB = "rid-hist", STORE = "flights";
  const GAP_MS = 5 * 60 * 1000;     // dłuższa przerwa = nowy lot
  const KEEP_DAYS = 90;
  const MAX_PTS = 6000;
  const MIN_DT = 2000, MIN_DM = 3;  // punkt trasy najwyżej co 2 s albo po przesunięciu o 3 m
  const FLUSH_MS = 5000;

  let db = null;
  const active = new Map();  // klucz drona -> lot w trakcie (zapisywany co FLUSH_MS)
  const dirty = new Set();

  function open() {
    if (db) return Promise.resolve(db);
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore(STORE, { keyPath: "id" });
        s.createIndex("first", "first");
      };
      r.onsuccess = () => { db = r.result; res(db); };
      r.onerror = () => rej(r.error);
    });
  }
  const tx = async (mode) => (await open()).transaction(STORE, mode).objectStore(STORE);
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

  function geo(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180, R = 6371000;
    const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    const y = Math.sin(dLon) * Math.cos(lat2 * r);
    const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos(dLon);
    return { dist: 2 * R * Math.asin(Math.sqrt(a)), brg: (Math.atan2(y, x) / r + 360) % 360 };
  }

  function newFlight(key, t, src) {
    return { id: `${key}|${t}`, key, first: t, last: t, n: 0, src, pts: [], uid: "", mac: "", op: "", sid: "",
      maxH: null, maxSpd: null, near: null, opLat: null, opLon: null, ref: null };
  }

  // jedna obserwacja; d - pola jak w wiadomości z płytki (id, mac, lat, lon, h, alt, spd, opid, sid, olat, olon)
  function addObs(f, t, d, ref) {
    f.n++;
    if (t > f.last) f.last = t;
    if (d.id && !f.uid) f.uid = d.id;
    if (d.mac && !f.mac) f.mac = d.mac;
    if (d.opid) f.op = d.opid;
    if (d.sid) f.sid = d.sid;
    if (d.olat !== undefined && d.olat) { f.opLat = d.olat; f.opLon = d.olon; }
    if (Number.isFinite(d.h) && (f.maxH === null || d.h > f.maxH)) f.maxH = d.h;
    if (Number.isFinite(d.spd) && (f.maxSpd === null || d.spd > f.maxSpd)) f.maxSpd = d.spd;
    if (d.lat === undefined || !d.lat) return;
    if (ref) {
      f.ref = { lat: ref.lat, lon: ref.lon };
      const g = geo(ref.lat, ref.lon, d.lat, d.lon);
      if (!f.near || g.dist < f.near.dist) f.near = { dist: g.dist, brg: g.brg, t };
    }
    const p = f.pts[f.pts.length - 1];
    if (p && t - p[0] < MIN_DT && geo(p[1], p[2], d.lat, d.lon).dist < MIN_DM) return;
    f.pts.push([t, d.lat, d.lon, Number.isFinite(d.h) ? d.h : null, Number.isFinite(d.alt) ? d.alt : null]);
    if (f.pts.length > MAX_PTS) f.pts.splice(1, 1);  // początek trasy zostaje
  }

  // dron na żywo (z onDrone na stronie); ref - pozycja anteny {lat, lon} albo null
  function note(key, d, t, ref) {
    if (!key || /^SIM-|-SIM$/.test(d.id || "")) return;
    let f = active.get(key);
    if (!f || t - f.last > GAP_MS) {
      f = newFlight(key, t, "na żywo");
      active.set(key, f);
    }
    addObs(f, t, d, ref);
    dirty.add(key);
  }

  async function flush() {
    if (!dirty.size) return;
    const keys = [...dirty];
    dirty.clear();
    try {
      const s = await tx("readwrite");
      for (const k of keys) { const f = active.get(k); if (f) s.put(f); }
    } catch (e) { console.warn("historia: zapis nieudany", e); }
  }
  setInterval(flush, FLUSH_MS);
  addEventListener("pagehide", flush);
  addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });

  async function list() {
    await flush();
    const all = await req((await tx("readonly")).getAll());
    return all.sort((a, b) => b.first - a.first);
  }
  async function get(id) { return req((await tx("readonly")).get(id)); }
  async function remove(id) {
    for (const [k, f] of active) if (f.id === id) active.delete(k);
    return req((await tx("readwrite")).delete(id));
  }
  async function clear() {
    active.clear(); dirty.clear();
    return req((await tx("readwrite")).clear());
  }
  async function prune() {
    const old = Date.now() - KEEP_DAYS * 86400000;
    const s = await tx("readwrite");
    const keys = await req(s.index("first").getAllKeys(IDBKeyRange.upperBound(old)));
    for (const k of keys) s.delete(k);
    return keys.length;
  }

  // ---- import z karty CYD: linie {"t":unix,"tr":"wifi_beacon","mac":"..","rssi":..,"d":"<hex>"} (sdlog.h)

  // wiadomości Open Drone ID z ramki; szukamy paczki (0xF?, długość 25) albo pojedynczej wiadomości
  function odidMsgs(hex) {
    const b = new Uint8Array(hex.match(/../g).map((x) => parseInt(x, 16)));
    const out = [];
    const one = (o) => { if (o + 25 <= b.length) out.push(b.subarray(o, o + 25)); };
    for (let i = 0; i < Math.min(12, b.length - 3); i++) {
      if ((b[i] >> 4) === 0xF && b[i + 1] === 25 && b[i + 2] >= 1 && b[i + 2] <= 9) {
        for (let k = 0; k < b[i + 2]; k++) one(i + 3 + 25 * k);
        return out;
      }
    }
    // BLE 4: jedna wiadomość za kodem aplikacji i licznikiem
    if (b.length >= 27 && (b[2] >> 4) <= 5) one(2);
    return out;
  }
  const u16 = (m, o) => m[o] | (m[o + 1] << 8);
  const i32 = (m, o) => (m[o] | (m[o + 1] << 8) | (m[o + 2] << 16) | (m[o + 3] << 24));
  const txt = (m, a, z) => String.fromCharCode(...m.subarray(a, z)).replace(/\0.*$/s, "").trim();
  const alt = (v) => (v === 0 ? null : v * 0.5 - 1000);

  function decode(hex) {
    const d = {};
    for (const m of odidMsgs(hex)) {
      const type = m[0] >> 4;
      if (type === 0) { const id = txt(m, 2, 22); if (id) d.id = id; }
      else if (type === 1) {
        const lat = i32(m, 5) / 1e7, lon = i32(m, 9) / 1e7;
        if (lat && lon) { d.lat = lat; d.lon = lon; }
        const h = alt(u16(m, 17)), a = alt(u16(m, 15));
        if (h !== null) d.h = h;
        if (a !== null) d.alt = a;
        if (m[3] !== 255) d.spd = (m[1] & 1) ? m[3] * 0.75 + 63.75 : m[3] * 0.25;
      } else if (type === 3) { const s = txt(m, 2, 25); if (s) d.sid = s; }
      else if (type === 4) { const la = i32(m, 2) / 1e7, lo = i32(m, 6) / 1e7; if (la && lo) { d.olat = la; d.olon = lo; } }
      else if (type === 5) { const o = txt(m, 2, 22); if (o) d.opid = o; }
    }
    return d;
  }

  // ten sam dron, czasy się pokrywają albo dzieli je mniej niż GAP_MS - to jeden lot
  const overlaps = (a, b) => a.key === b.key && b.first <= a.last + GAP_MS && b.last >= a.first - GAP_MS;
  function merge(a, b) {
    const pts = a.pts.concat(b.pts).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const p of pts) if (!out.length || p[0] - out[out.length - 1][0] >= 1000) out.push(p);
    a.pts = out.length > MAX_PTS ? out.filter((_, i) => i % Math.ceil(out.length / MAX_PTS) === 0) : out;
    a.first = Math.min(a.first, b.first);
    a.last = Math.max(a.last, b.last);
    a.n += b.n;
    for (const k of ["uid", "mac", "op", "sid"]) if (!a[k] && b[k]) a[k] = b[k];
    if (a.opLat === null && b.opLat !== null) { a.opLat = b.opLat; a.opLon = b.opLon; }
    if (b.maxH !== null && (a.maxH === null || b.maxH > a.maxH)) a.maxH = b.maxH;
    if (b.maxSpd !== null && (a.maxSpd === null || b.maxSpd > a.maxSpd)) a.maxSpd = b.maxSpd;
    if (b.near && (!a.near || b.near.dist < a.near.dist)) a.near = b.near;
    if (!a.ref && b.ref) a.ref = b.ref;
    if (a.src !== b.src && !a.src.includes(b.src)) a.src = `${a.src} + ${b.src}`;
    return a;
  }

  // nowe loty z karty: łączenie z zapisanymi (także z lotem na żywo), zapis jedną transakcją
  async function store(fresh) {
    await flush();
    const all = await req((await tx("readonly")).getAll());
    const put = new Map(), del = new Set();
    for (const f of fresh) {
      let host = all.find((x) => !del.has(x.id) && overlaps(x, f));
      if (!host) { all.push(f); put.set(f.id, f); continue; }
      merge(host, f);
      // połączony lot mógł teraz dosięgnąć kolejnego zapisanego - też go wchłania
      for (const x of all) if (x !== host && !del.has(x.id) && overlaps(host, x)) { merge(host, x); del.add(x.id); put.delete(x.id); }
      put.set(host.id, host);
    }
    const s = await tx("readwrite");
    for (const id of del) s.delete(id);
    for (const f of put.values()) s.put(f);
    // lot w trakcie (na żywo) - dalej dopisujemy do połączonego wpisu
    for (const [k, f] of active) {
      const h = [...put.values()].find((x) => x.key === k && (x.id === f.id || overlaps(x, f)));
      if (h) active.set(k, h);
    }
    return put.size;
  }

  // linie z karty (obiekty {"t","tr","mac","rssi","d"}) -> loty zapisane w historii; zwraca {flights, frames, skipped}
  async function importRows(list, ref) {
    const rows = [];
    let skipped = 0;
    for (const o of list) {
      if (!o || !o.t || !o.d) { skipped++; continue; }  // bez czasu (przed ustawieniem zegara) - pomijamy
      rows.push(o);
    }
    rows.sort((a, b) => a.t - b.t);
    const macId = new Map();  // MAC -> numer seryjny (BLE 4 przysyła Basic ID osobno od pozycji)
    const open = new Map(), done = [];
    for (const o of rows) {
      const d = decode(o.d);
      d.mac = o.mac;
      if (d.id) macId.set(o.mac, d.id);
      else if (macId.has(o.mac)) d.id = macId.get(o.mac);
      const key = d.id || `mac:${o.mac}`;
      if (/^SIM-|-SIM$|^C5TEST/.test(d.id || "")) continue;
      const t = o.t * 1000;
      let f = open.get(key);
      if (!f || t - f.last > GAP_MS) {
        if (f) done.push(f);
        f = newFlight(key, t, "karta SD");
        f.id = `${key}|sd|${Math.floor(t / 60000)}`;  // ten sam plik wczytany drugi raz nadpisze, a nie zdubluje
        open.set(key, f);
      }
      addObs(f, t, d, ref);
    }
    done.push(...open.values());
    const flights = done.filter((f) => f.uid || f.pts.length);
    await store(flights);
    return { flights: flights.length, frames: rows.length, skipped };
  }

  // tekst pliku .jsonl z karty (wczytany ręcznie)
  async function importJsonl(text, ref) {
    const list = [];
    let bad = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { list.push(JSON.parse(line)); } catch { bad++; }
    }
    const r = await importRows(list, ref);
    r.skipped += bad;
    return r;
  }

  // ---- eksport

  const esc = (s) => String(s ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
  const iso = (t) => new Date(t).toISOString();
  const title = (f, model) => [model, f.uid || f.mac].filter(Boolean).join(" ");

  function kml(flights, modelOf) {
    const pm = flights.map((f) => {
      const coords = f.pts.map((p) => `${p[2]},${p[1]},${p[4] ?? 0}`).join(" ");
      const absolute = f.pts.some((p) => p[4] !== null);
      return `<Placemark><name>${esc(title(f, modelOf(f.uid)))}</name>
<description>${esc(`${new Date(f.first).toLocaleString("pl-PL")} - ${new Date(f.last).toLocaleTimeString("pl-PL")}` +
  (f.op ? `, operator ${f.op}` : "") + (f.maxH !== null ? `, maks. ${Math.round(f.maxH)} m nad startem` : ""))}</description>
<Style><LineStyle><color>ff3c3cff</color><width>3</width></LineStyle></Style>
<LineString><altitudeMode>${absolute ? "absolute" : "clampToGround"}</altitudeMode><coordinates>${coords}</coordinates></LineString></Placemark>`;
    }).join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Dron Detector - historia</name>\n${pm}\n</Document></kml>\n`;
  }

  function gpx(flights, modelOf) {
    const trk = flights.map((f) => `<trk><name>${esc(title(f, modelOf(f.uid)))}</name><trkseg>\n` +
      f.pts.map((p) => `<trkpt lat="${p[1]}" lon="${p[2]}">${p[4] !== null ? `<ele>${p[4]}</ele>` : ""}<time>${iso(p[0])}</time></trkpt>`).join("\n") +
      `\n</trkseg></trk>`).join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Dron Detector" xmlns="http://www.topografix.com/GPX/1/1">\n${trk}\n</gpx>\n`;
  }

  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  open().then(prune).catch((e) => console.warn("historia niedostępna", e));
  return { note, flush, list, get, remove, clear, importJsonl, importRows, decode, kml, gpx, download, geo };
})();
