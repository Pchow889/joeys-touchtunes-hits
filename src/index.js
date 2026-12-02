// Joey's TouchTunes Hits: Cloudflare Worker
// The page itself lives in site.html; this file is the small API behind it.
// Serves the website and a small API backed by a D1 database bound as DB.
// Needs a secret named SECRET (your site key).

import HTML from "./site.html";

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s,
  headers: { "content-type": "application/json", "cache-control": "no-store" }
});
const clean = (s, n = 120) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const num = v => (v === null || v === undefined || v === "" || !Number.isFinite(+String(v).replace(",", "."))) ? null : +String(v).replace(",", ".");
const row = r => ({ id: "p" + r.id, song: r.song, artist: r.artist || "", bar: r.bar || "Unknown bar", ts: r.ts });
const authed = (req, env) => !!env.SECRET && req.headers.get("authorization") === "Bearer " + env.SECRET;
const meters = (a, b, c, d) => {
  const t = x => x * Math.PI / 180, R = 6371e3;
  const h = Math.sin(t(c - a) / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(t(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const OTHER = "Something else…";

let ready = false;
async function init(db) {
  if (ready) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    song TEXT NOT NULL, artist TEXT, bar TEXT,
    ts INTEGER NOT NULL, lat REAL, lng REAL)`).run();
  await db.prepare("CREATE TABLE IF NOT EXISTS fails (ip TEXT, ts INTEGER)").run();
  // One pin per bar (matched case-insensitively) and a small key/value store for the home city
  await db.prepare("CREATE TABLE IF NOT EXISTS venues (name TEXT PRIMARY KEY COLLATE NOCASE, lat REAL NOT NULL, lng REAL NOT NULL, city TEXT, cc TEXT)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)").run();
  ready = true;
}

// "Song — Artist" or "Song - Artist" → [song, artist]
function split(song, artist) {
  if (artist) return [song, artist];
  for (const sep of [" — ", " – ", " - "]) {
    const i = song.lastIndexOf(sep);
    if (i > 0) return [song.slice(0, i).trim(), song.slice(i + sep.length).trim()];
  }
  return [song, ""];
}

async function knownArtist(db, song) {
  const r = await db.prepare("SELECT artist FROM plays WHERE lower(song)=lower(?) AND artist<>'' ORDER BY ts DESC LIMIT 1").bind(song).first();
  return r ? r.artist : "";
}

// A bar you've played at within ~150 m wins over the phone's guess,
// so fixing a bar name once on the site fixes it for next time too.
async function nearbyBar(db, lat, lng) {
  if (lat === null || lng === null) return "";
  const { results } = await db.prepare("SELECT bar, lat, lng FROM plays WHERE lat IS NOT NULL AND bar<>'' ORDER BY ts DESC LIMIT 1000").all();
  let best = null, bestD = 150;
  for (const r of results) { const d = meters(lat, lng, r.lat, r.lng); if (d < bestD) { bestD = d; best = r.bar; } }
  return best || "";
}

function parseTs(v) {
  if (v === undefined || v === null || v === "") return Date.now();
  const n = num(v);
  if (n !== null) return n < 1e12 ? n * 1000 : n;
  const p = Date.parse(v);
  return Number.isNaN(p) ? Date.now() : p;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname;

    if (!path.startsWith("/api/")) {
      return new Response(HTML, { headers: { "content-type": "text/html;charset=utf-8" } });
    }
    if (!env.DB) return json({ error: "Database not connected. Add a D1 binding named DB." }, 500);
    const db = env.DB;
    await init(db);

    // Public: which build is live (bump when deploying, handy for checking GitHub deploys)
    if (path === "/api/version") return json({ build: "2026-12-01.4-away-fix", source: "github" });

    // Public: where each bar is, and the home city the globe measures from
    if (path === "/api/venues" && req.method === "GET") {
      const { results } = await db.prepare("SELECT name, lat, lng, city, cc FROM venues").all();
      return json(results);
    }
    if (path === "/api/settings" && req.method === "GET") {
      const r = await db.prepare("SELECT v FROM settings WHERE k='home'").first();
      let home = null; try { home = r ? JSON.parse(r.v) : null; } catch {}
      return json({ home });
    }

    // Public: everything the site shows
    if (path === "/api/plays" && req.method === "GET") {
      const { results } = await db.prepare("SELECT * FROM plays ORDER BY ts").all();
      return json(results.map(row));
    }

    // Public: the song list the iPhone Shortcut shows (your most played first)
    if (path === "/api/songs" && req.method === "GET") {
      const { results } = await db.prepare(
        "SELECT song, artist, COUNT(*) n, MAX(ts) last FROM plays GROUP BY lower(song) ORDER BY n DESC, last DESC LIMIT 12").all();
      const list = results.map(r => r.artist ? `${r.song} — ${r.artist}` : r.song);
      if (!list.some(s => s.toLowerCase().startsWith("who let the dogs out"))) list.unshift("Who Let the Dogs Out — Baha Men");
      list.push(OTHER);
      return json(list);
    }

    // Everything below needs the site key (your PIN).
    // 10 wrong tries from one address locks that address out for 15 minutes, so a PIN can't be guessed.
    const ip = req.headers.get("cf-connecting-ip") || "unknown", now = Date.now();
    const recent = await db.prepare("SELECT COUNT(*) n FROM fails WHERE ip=? AND ts>?").bind(ip, now - 15 * 60e3).first();
    if (recent && recent.n >= 10) return json({ error: "Too many wrong tries. Wait 15 minutes." }, 429);
    if (!authed(req, env)) {
      await db.prepare("INSERT INTO fails (ip, ts) VALUES (?,?)").bind(ip, now).run();
      await db.prepare("DELETE FROM fails WHERE ts<?").bind(now - 864e5).run();
      return json({ error: "Wrong or missing site key" }, 401);
    }

    let body = {};
    if (req.method === "POST" || req.method === "PATCH" || req.method === "PUT") {
      try { body = await req.json(); } catch { return json({ error: "Send JSON" }, 400); }
    }

    // Pin a bar on the globe (or move its pin)
    if (path === "/api/venues" && req.method === "PUT") {
      const name = clean(body.name), lat = num(body.lat), lng = num(body.lng);
      if (!name || lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json({ error: "Need a bar name and a valid location" }, 400);
      const city = clean(body.city, 160), cc = clean(body.cc, 2).toUpperCase();
      await db.prepare("INSERT INTO venues (name, lat, lng, city, cc) VALUES (?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, city=excluded.city, cc=excluded.cc")
        .bind(name, lat, lng, city, cc).run();
      return json({ name, lat, lng, city, cc });
    }
    // Set the home city (kept to roughly city level by the site)
    if (path === "/api/settings" && req.method === "PUT") {
      const h = body.home || {}, lat = num(h.lat), lng = num(h.lng);
      if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json({ error: "Need a valid home location" }, 400);
      const home = { city: clean(h.city, 160), lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100, cc: clean(h.cc, 2).toUpperCase() };
      await db.prepare("INSERT INTO settings (k, v) VALUES ('home', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(home)).run();
      return json({ home });
    }

    // The site's PIN screen calls this to check the PIN before opening the form
    if (path === "/api/check" && req.method === "POST") return json({ ok: true });

    if (path === "/api/plays" && req.method === "POST") {
      let [song, artist] = split(clean(body.song), clean(body.artist));
      if (!song || song === OTHER) return json({ error: "Missing song" }, 400);
      if (!artist) artist = await knownArtist(db, song);
      if (!artist && song.toLowerCase().includes("who let the dogs out")) artist = "Baha Men";
      const lat = num(body.lat), lng = num(body.lng);
      const bar = clean(body.bar) || await nearbyBar(db, lat, lng) || clean(body.place) || "Unknown bar";
      const r = await db.prepare("INSERT INTO plays (song, artist, bar, ts, lat, lng) VALUES (?,?,?,?,?,?) RETURNING *")
        .bind(song, artist, bar, parseTs(body.ts), lat, lng).first();
      return json(row(r), 201);
    }

    const m = path.match(/^\/api\/plays\/p(\d+)$/);
    if (m && req.method === "PATCH") {
      const cur = await db.prepare("SELECT * FROM plays WHERE id=?").bind(+m[1]).first();
      if (!cur) return json({ error: "Not found" }, 404);
      const song = clean(body.song) || cur.song, artist = body.artist !== undefined ? clean(body.artist) : cur.artist;
      const bar = clean(body.bar) || cur.bar, ts = body.ts !== undefined ? parseTs(body.ts) : cur.ts;
      const r = await db.prepare("UPDATE plays SET song=?, artist=?, bar=?, ts=? WHERE id=? RETURNING *")
        .bind(song, artist, bar, ts, +m[1]).first();
      return json(row(r));
    }
    if (m && req.method === "DELETE") {
      await db.prepare("DELETE FROM plays WHERE id=?").bind(+m[1]).run();
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  }
};
