// Pin High Worker: serves the app and a small API for player profiles, shared rounds and stats (D1).
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const clip = (v, n) => (v == null ? '' : String(v).trim().slice(0, n));
const num = (v, lo, hi) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(5)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');

async function body(req) { try { return await req.json(); } catch { return null; } }
async function auth(env, b) {
  if (!b || !b.id || !b.token) return null;
  return await env.DB.prepare('SELECT id, name, hcp FROM profiles WHERE id = ? AND token = ?').bind(String(b.id), String(b.token)).first();
}
async function member(env, code, id) {
  return await env.DB.prepare('SELECT 1 FROM round_players WHERE code = ? AND player = ?').bind(code, id).first();
}
async function roundData(env, code) {
  const round = await env.DB.prepare('SELECT code, course, course_name, course_meta, tee, pars, host, created, status, game FROM rounds WHERE code = ?').bind(code).first();
  if (!round) return null;
  const players = (await env.DB.prepare('SELECT player, name, hcp, guest, joined FROM round_players WHERE code = ? ORDER BY joined').bind(code).all()).results;
  const scores = (await env.DB.prepare('SELECT player, hole, strokes, putts, fir, updated FROM scores WHERE code = ?').bind(code).all()).results;
  return { round, players, scores };
}

async function saveProfile(req, env) {
  const b = await body(req);
  if (!b) return json({ error: 'Bad request' }, 400);
  const name = clip(b.name, 40);
  if (!name) return json({ error: 'Name required' }, 400);
  const hcp = num(b.hcp, -10, 54);
  const bag = b.bag ? clip(JSON.stringify(b.bag), 2000) : null;
  const now = Date.now();
  const me = await auth(env, b);
  if (me) {
    await env.DB.prepare('UPDATE profiles SET name = ?, hcp = ?, bag = COALESCE(?, bag), updated = ? WHERE id = ?').bind(name, hcp, bag, now, me.id).run();
    await env.DB.prepare('UPDATE round_players SET name = ?, hcp = ? WHERE player = ?').bind(name, hcp, me.id).run();
    const pr = await env.DB.prepare('SELECT pin IS NOT NULL AS ps FROM profiles WHERE id = ?').bind(me.id).first();
    return json({ id: me.id, token: b.token, code: await ensureCode(env, me.id), pinSet: !!(pr && pr.ps) });
  }
  const id = crypto.randomUUID(), token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO profiles (id, token, name, hcp, bag, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, token, name, hcp, bag, now, now).run();
  return json({ id, token, code: await ensureCode(env, id), pinSet: false });
}

async function createRound(req, env) {
  const b = await body(req);
  const me = await auth(env, b);
  if (!me) return json({ error: 'Profile required' }, 401);
  const course = clip(b.course, 80);
  const open = await env.DB.prepare(`SELECT r.code FROM rounds r JOIN round_players rp ON rp.code = r.code AND rp.player = ?
    WHERE r.course = ? AND r.status = 'live' AND rp.left_at IS NULL AND r.created > ? ORDER BY r.created DESC LIMIT 1`).bind(me.id, course, Date.now() - 10 * 36e5).first();
  if (open) { const d = await roundData(env, open.code); d.reused = true; return json(d); }
  let code;
  for (let i = 0; i < 6; i++) { code = newCode(); if (!(await env.DB.prepare('SELECT 1 FROM rounds WHERE code = ?').bind(code).first())) break; }
  const now = Date.now();
  await env.DB.prepare('INSERT INTO rounds (code, course, course_name, course_meta, tee, pars, host, created, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(code, clip(b.course, 80), clip(b.courseName, 120), clip(JSON.stringify(b.meta || {}), 60000), clip(b.tee, 20), clip(JSON.stringify(b.pars || []), 400), me.id, now, 'live').run();
  await env.DB.prepare('INSERT INTO round_players (code, player, name, hcp, guest, joined) VALUES (?, ?, ?, ?, 0, ?)').bind(code, me.id, me.name, me.hcp, now).run();
  return json(await roundData(env, code));
}

async function join(req, env, code) {
  const b = await body(req);
  const me = await auth(env, b);
  if (!me) return json({ error: 'Profile required' }, 401);
  const r = await env.DB.prepare('SELECT code FROM rounds WHERE code = ?').bind(code).first();
  if (!r) return json({ error: 'No round with that code' }, 404);
  const now = Date.now();
  if (b.guest) {
    if (!(await member(env, code, me.id))) return json({ error: 'Join the round first' }, 403);
    const gid = 'g-' + crypto.randomUUID().slice(0, 8);
    await env.DB.prepare('INSERT INTO round_players (code, player, name, hcp, guest, joined) VALUES (?, ?, ?, ?, 1, ?)').bind(code, gid, clip(b.guest, 40) || 'Guest', num(b.hcp, -10, 54), now).run();
    const d = await roundData(env, code); d.guestId = gid; return json(d);
  }
  await env.DB.prepare('INSERT OR IGNORE INTO round_players (code, player, name, hcp, guest, joined) VALUES (?, ?, ?, ?, 0, ?)').bind(code, me.id, me.name, me.hcp, now).run();
  await env.DB.prepare('UPDATE round_players SET left_at = NULL WHERE code = ? AND player = ?').bind(code, me.id).run();
  await env.DB.prepare("UPDATE rounds SET status = 'live' WHERE code = ?").bind(code).run();
  return json(await roundData(env, code));
}

async function postScores(req, env, code) {
  const b = await body(req);
  const me = await auth(env, b);
  if (!me) return json({ error: 'Profile required' }, 401);
  if (!(await member(env, code, me.id))) return json({ error: 'Not in this round' }, 403);
  const players = new Set((await env.DB.prepare('SELECT player FROM round_players WHERE code = ?').bind(code).all()).results.map(r => r.player));
  const stmts = [];
  for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 200)) {
    const hole = num(it.hole, 1, 36); if (!hole || !players.has(String(it.player))) continue;
    const strokes = it.strokes == null ? null : num(it.strokes, 1, 20);
    const putts = it.putts == null ? null : num(it.putts, 0, 10);
    const fir = ['L', 'Hit', 'R'].includes(it.fir) ? it.fir : null;
    const up = num(it.updated, 0, 9e15) || Date.now();
    stmts.push(env.DB.prepare(`INSERT INTO scores (code, player, hole, strokes, putts, fir, updated) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(code, player, hole) DO UPDATE SET strokes = excluded.strokes,
        putts = CASE WHEN ? THEN excluded.putts ELSE scores.putts END, fir = CASE WHEN ? THEN excluded.fir ELSE scores.fir END, updated = excluded.updated
      WHERE excluded.updated >= scores.updated`).bind(code, String(it.player), hole, strokes, putts, fir, up, 'putts' in it ? 1 : 0, 'fir' in it ? 1 : 0));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json(await roundData(env, code));
}

async function setGame(req, env, code) {
  const b = await body(req); const me = await auth(env, b);
  if (!me || !await member(env, code, me.id)) return json({ error: 'Not in this round' }, 403);
  const g = b.game ? JSON.stringify(b.game) : null; if (g && g.length > 20000) return json({ error: 'Too big' }, 413);
  const up = Number(b.game && b.game.updated) || Date.now();
  // last write wins, by the time the change was made on the phone
  const cur = await env.DB.prepare('SELECT game FROM rounds WHERE code = ?').bind(code).first();
  let curUp = 0; try { curUp = cur && cur.game ? Number(JSON.parse(cur.game).updated) || 0 : 0; } catch { }
  if (up >= curUp) await env.DB.prepare('UPDATE rounds SET game = ? WHERE code = ?').bind(g, code).run();
  return json(await roundData(env, code));
}
async function finish(req, env, code) {
  const b = await body(req);
  const me = await auth(env, b);
  if (!me || !(await member(env, code, me.id))) return json({ error: 'Not in this round' }, 403);
  await env.DB.prepare('UPDATE round_players SET left_at = ? WHERE code = ? AND player = ?').bind(Date.now(), code, me.id).run();
  const still = await env.DB.prepare("SELECT count(*) AS n FROM round_players WHERE code = ? AND left_at IS NULL AND player NOT LIKE 'g-%'").bind(code).first();
  if (!still.n) await env.DB.prepare("UPDATE rounds SET status = 'done' WHERE code = ?").bind(code).run();
  return json({ ok: true });
}

async function stats(env, id) {
  const p = await env.DB.prepare('SELECT name, hcp FROM profiles WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'Not found' }, 404);
  const rows = (await env.DB.prepare(`SELECT r.code, r.course_name, r.created, r.pars, s.hole, s.strokes, s.putts, s.fir
    FROM round_players rp JOIN rounds r ON r.code = rp.code LEFT JOIN scores s ON s.code = rp.code AND s.player = rp.player
    WHERE rp.player = ? ORDER BY r.created DESC LIMIT 2000`).bind(id).all()).results;
  const by = new Map();
  for (const x of rows) {
    if (!by.has(x.code)) by.set(x.code, { code: x.code, course: x.course_name, date: x.created, pars: JSON.parse(x.pars || '[]'), holes: [] });
    if (x.strokes != null) by.get(x.code).holes.push(x);
  }
  const rounds = [];
  let putts = 0, puttHoles = 0, fwHit = 0, fwTry = 0, gir = 0, girTry = 0;
  for (const r of by.values()) {
    if (!r.holes.length) continue;
    let score = 0, par = 0;
    for (const h of r.holes) {
      const hp = r.pars[h.hole - 1] || 4; score += h.strokes; par += hp;
      if (h.putts != null) { putts += h.putts; puttHoles++; girTry++; if (h.strokes - h.putts <= hp - 2) gir++; }
      if (hp > 3 && h.fir) { fwTry++; if (h.fir === 'Hit') fwHit++; }
    }
    rounds.push({ code: r.code, course: r.course, date: r.date, holes: r.holes.length, score, toPar: score - par });
  }
  const full = rounds.filter(r => r.holes >= 18);
  const avg = full.length ? full.reduce((a, r) => a + r.score, 0) / full.length : null;
  return json({
    name: p.name, hcp: p.hcp, rounds: rounds.slice(0, 20), played: rounds.length,
    avg18: avg && Math.round(avg * 10) / 10, best18: full.length ? Math.min(...full.map(r => r.score)) : null,
    puttsPer18: puttHoles ? Math.round(putts / puttHoles * 18 * 10) / 10 : null,
    fir: fwTry ? Math.round(fwHit / fwTry * 100) : null, gir: girTry ? Math.round(gir / girTry * 100) : null,
  });
}

const meters = (a, b) => { const r = Math.PI / 180, x = (b[1] - a[1]) * r * Math.cos((a[0] + b[0]) / 2 * r), y = (b[0] - a[0]) * r; return Math.hypot(x, y) * 6371008; };
// Course outlines (greens, tee boxes, hazards) cached so every phone gets the same map even when the public map servers are busy.
async function getCourse(env, key) {
  const r = await env.DB.prepare('SELECT data, updated FROM courses WHERE key = ?').bind(key).first();
  return r ? new Response(r.data, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }) : json({ error: 'Not cached' }, 404);
}
async function putCourse(req, env, key) {
  const b = await body(req);
  if (!(await auth(env, b))) return json({ error: 'Profile required' }, 401);
  const d = b.data; if (!d || !Array.isArray(d.greens) || !Array.isArray(d.holes)) return json({ error: 'Bad data' }, 400);
  const text = JSON.stringify(d); if (text.length > 1500000) return json({ error: 'Too big' }, 413);
  const greens = d.greens.length, cur = await env.DB.prepare('SELECT greens FROM courses WHERE key = ?').bind(key).first();
  if (cur && cur.greens > greens) return json({ ok: true, kept: true });
  await env.DB.prepare('INSERT INTO courses (key, data, greens, updated) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, greens = excluded.greens, updated = excluded.updated')
    .bind(key, text, greens, Date.now()).run();
  return json({ ok: true });
}
// ---- Course outlines from OpenStreetMap, fetched once by the server and cached for everyone ----
// overpass-api.de refuses Cloudflare Workers (521) and private.coffee answers with an HTML page, so kumi goes first from the server
const OVERPASS = ['https://overpass.kumi.systems/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
async function overpass(q) {
  let last;
  for (const u of OVERPASS) {
    try {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 28000);
      const r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'PinHigh/1.0 (golf GPS; pin-high.workbench-co.workers.dev)' }, signal: ac.signal });
      clearTimeout(t);
      const t2 = await r.text();
      if (r.ok) { try { return JSON.parse(t2); } catch { } }
      last = new Error(u.split('/')[2] + ' ' + r.status + ': ' + t2.replace(/\s+/g, ' ').slice(0, 220));
    } catch (e) { last = e; }
  }
  throw last || new Error('overpass');
}
const KEEP_TAGS = ['golf', 'ref', 'par', 'handicap', 'natural', 'water'];
function compact(el) {
  const t = {}; for (const k of KEEP_TAGS) if (el.tags && el.tags[k] != null) t[k] = el.tags[k];
  const g = a => a.map(p => Array.isArray(p) ? [+(+p[0]).toFixed(7), +(+p[1]).toFixed(7)] : [+p.lat.toFixed(7), +p.lon.toFixed(7)]);
  const o = { type: el.type, tags: t };
  if (el.type === 'node') { o.lat = +el.lat; o.lon = +el.lon; }
  if (el.geometry) o.geometry = g(el.geometry);
  if (el.members) o.members = el.members.filter(m => m.role !== 'inner' && m.geometry).map(m => ({ role: m.role, geometry: g(m.geometry) }));
  return o;
}
async function courseOSM(env, key, url) {
  const fresh = url.searchParams.get('fresh') === '1';
  const row = await env.DB.prepare('SELECT name, bb, data, updated FROM osm WHERE key = ?').bind(key).first();
  if (row && !fresh && Date.now() - row.updated < 30 * 864e5) return new Response(`{"name":${JSON.stringify(row.name)},"bb":${row.bb},"elements":${row.data}}`, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (url.searchParams.get('cache') === '1') return json({ elements: [], cached: false });
  const lat = num(url.searchParams.get('lat'), -90, 90), lon = num(url.searchParams.get('lon'), -180, 180);
  let bb = (url.searchParams.get('bb') || '').split(',').map(Number); if (bb.length !== 4 || bb.some(x => !Number.isFinite(x))) bb = null;
  let name = clip(url.searchParams.get('name'), 120);
  if (!bb) {
    if (lat == null || lon == null) return row ? courseOSM(env, key, new URL(url.origin)) : json({ error: 'Location needed' }, 400);
    let re = null; try { const m = clip(url.searchParams.get('m'), 80); if (m) re = new RegExp(m, 'i'); } catch { }
    let j = { elements: [] };
    try { j = await overpass(`[out:json][timeout:25];(way["leisure"="golf_course"](around:2500,${lat},${lon});relation["leisure"="golf_course"](around:2500,${lat},${lon}););out tags bb;`); } catch { }
    const els = (j.elements || []).filter(e => e.bounds).map(e => ({ ...e, center: { lat: (e.bounds.minlat + e.bounds.maxlat) / 2, lon: (e.bounds.minlon + e.bounds.maxlon) / 2 } }));
    const d = e => meters([lat, lon], [e.center.lat, e.center.lon]);
    let pick = re ? els.filter(e => re.test((e.tags && e.tags.name) || '')).sort((a, b) => d(a) - d(b))[0] : null;
    if (!pick) pick = els.sort((a, b) => d(a) - d(b))[0];
    if (pick) { bb = [pick.bounds.minlat, pick.bounds.minlon, pick.bounds.maxlat, pick.bounds.maxlon]; if (!name && pick.tags && pick.tags.name) name = pick.tags.name; }
    else bb = [lat - .009, lon - .011, lat + .009, lon + .011];
  }
  const p = .0012, b = `${bb[0] - p},${bb[1] - p},${bb[2] + p},${bb[3] + p}`;
  const j = await overpass(`[out:json][timeout:45];(way["golf"](${b});relation["golf"](${b});node["golf"="tee"](${b});way["natural"="water"](${b});relation["natural"="water"](${b}););out geom;`);
  const els = (j.elements || []).map(compact);
  const data = JSON.stringify(els);
  if (data.length < 1800000 && els.length) await env.DB.prepare('INSERT INTO osm (key, name, bb, data, n, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name, bb = excluded.bb, data = excluded.data, n = excluded.n, updated = excluded.updated')
    .bind(key, name, JSON.stringify(bb), data, els.length, Date.now()).run();
  return new Response(`{"name":${JSON.stringify(name)},"bb":${JSON.stringify(bb)},"elements":${data}}`, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

async function putOSM(req, env, key) {
  const b = await body(req);
  if (!(await auth(env, b))) return json({ error: 'Profile required' }, 401);
  if (!Array.isArray(b.elements) || !b.elements.length) return json({ error: 'Bad data' }, 400);
  const els = b.elements.slice(0, 20000).map(compact), data = JSON.stringify(els);
  if (data.length > 1800000) return json({ error: 'Too big' }, 413);
  const cur = await env.DB.prepare('SELECT n FROM osm WHERE key = ?').bind(key).first();
  if (cur && cur.n >= els.length) return json({ ok: true, kept: true });
  const bb = Array.isArray(b.bb) && b.bb.length === 4 && b.bb.every(Number.isFinite) ? b.bb : null;
  await env.DB.prepare('INSERT INTO osm (key, name, bb, data, n, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name, bb = excluded.bb, data = excluded.data, n = excluded.n, updated = excluded.updated')
    .bind(key, clip(b.name, 120), JSON.stringify(bb), data, els.length, Date.now()).run();
  return json({ ok: true });
}

// ---- Usage analytics: phones batch small events; the owner reads them in the admin dashboard ----
const EV_KINDS = new Set(['open', 'signup', 'course', 'round_start', 'round_end', 'glance', 'shot', 'invite', 'join', 'map_edit', 'map_reset', 'feedback', 'tip', 'ghin', 'share', 'north', 'pin', 'radio', 'editor', 'demo', 'demo_exit', 'demo_skip_tour', 'signin', 'pin_set', 'whatsnew', 'community', 'game_set', 'wolf_pick', 'scorecard', 'preview', 'fav', 'rate', 'plan', 'handoff', 'round_reuse', 'battery', 'battery_log', 'card', 'glance_score', 'glance_score_style']);
async function postEvents(req, env) {
  let b = await body(req); if (!b) { try { b = JSON.parse(await req.text()); } catch { } }
  if (!b || !Array.isArray(b.ev)) return json({ error: 'Bad request' }, 400);
  const dev = clip(b.dev, 40) || null, me = await auth(env, b), now = Date.now(), stmts = [];
  for (const e of b.ev.slice(0, 60)) {
    if (!e || !EV_KINDS.has(e.k)) continue;
    const at = Math.max(now - 14 * 864e5, Math.min(now, Number(e.t) || now));
    stmts.push(env.DB.prepare('INSERT INTO events (dev, profile, kind, course, data, at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(dev, me ? me.id : null, e.k, clip(e.c, 40) || null, e.d ? clip(JSON.stringify(e.d), 1500) : null, at));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, n: stmts.length });
}
async function adminSummary(req, env) {
  const b = await body(req); const me = await auth(env, b);
  if (!me || !ADMIN_IDS.includes(me.id)) return json({ error: 'Not allowed' }, 403);
  const now = Date.now(), D = 864e5, TZ = 5 * 3600e3, q = (sql, ...a) => env.DB.prepare(sql).bind(...a), all = async (sql, ...a) => (await q(sql, ...a).all()).results, one = (sql, ...a) => q(sql, ...a).first();
  const [act, prof, newProf, rounds, groups, daily, courses, opens, features, players, recent, platform, fbOpen, versions, referrers] = await Promise.all([
    one(`SELECT count(DISTINCT CASE WHEN at > ? THEN dev END) AS d1, count(DISTINCT CASE WHEN at > ? THEN dev END) AS d7, count(DISTINCT CASE WHEN at > ? THEN dev END) AS d30, count(DISTINCT dev) AS ever FROM events`, now - D, now - 7 * D, now - 30 * D),
    one('SELECT count(*) AS n FROM profiles'),
    one('SELECT count(*) AS n FROM profiles WHERE created > ?', now - 7 * D),
    one(`SELECT count(*) AS total, sum(at > ?) AS d7, sum(at > ?) AS d1, sum(json_extract(data,'$.holes') >= 18) AS full18, sum(json_extract(data,'$.players') > 1) AS grp FROM events WHERE kind = 'round_end'`, now - 7 * D, now - D),
    one(`SELECT count(*) AS n, avg(c) AS size FROM (SELECT code, count(*) AS c FROM round_players GROUP BY code HAVING c > 1)`),
    all(`SELECT CAST((at - ?) / ? AS INTEGER) AS day, count(DISTINCT dev) AS users, sum(kind = 'round_end') AS rounds, sum(kind = 'open') AS opens FROM events WHERE at > ? GROUP BY day ORDER BY day`, TZ, D, now - 30 * D),
    all(`SELECT course, max(json_extract(data,'$.n')) AS name, count(*) AS rounds, count(DISTINCT dev) AS golfers, round(avg(CASE WHEN json_extract(data,'$.holes') >= 18 THEN json_extract(data,'$.score') END), 1) AS avg18, round(avg(json_extract(data,'$.toPar') * 18.0 / json_extract(data,'$.holes')), 1) AS toPar18, max(at) AS last FROM events WHERE kind = 'round_end' GROUP BY course ORDER BY rounds DESC LIMIT 60`),
    all(`SELECT course, max(json_extract(data,'$.n')) AS name, count(*) AS loads, count(DISTINCT dev) AS golfers FROM events WHERE kind = 'course' GROUP BY course ORDER BY loads DESC LIMIT 60`),
    all(`SELECT kind, count(*) AS n, count(DISTINCT dev) AS users FROM events WHERE at > ? GROUP BY kind ORDER BY n DESC`, now - 30 * D),
    all(`SELECT p.id, p.name, p.hcp, p.created, (SELECT max(at) FROM events e WHERE e.profile = p.id) AS last, (SELECT count(*) FROM events e WHERE e.profile = p.id AND e.kind = 'round_end') AS rounds,
          (SELECT round(avg(json_extract(data,'$.score')), 1) FROM events e WHERE e.profile = p.id AND e.kind = 'round_end' AND json_extract(data,'$.holes') >= 18) AS avg18,
          (SELECT min(json_extract(data,'$.score')) FROM events e WHERE e.profile = p.id AND e.kind = 'round_end' AND json_extract(data,'$.holes') >= 18) AS best18,
          (SELECT count(*) FROM events e WHERE e.profile = p.id AND e.kind = 'open') AS opens FROM profiles p ORDER BY coalesce(last, p.created) DESC LIMIT 400`),
    all(`SELECT e.at, e.course, e.data, p.name FROM events e LEFT JOIN profiles p ON p.id = e.profile WHERE e.kind = 'round_end' ORDER BY e.at DESC LIMIT 120`),
    all(`SELECT coalesce(json_extract(data,'$.sa'), 0) AS homescreen, count(DISTINCT dev) AS devices FROM events WHERE kind = 'open' AND at > ? GROUP BY homescreen`, now - 30 * D),
    one('SELECT count(*) AS n FROM feedback WHERE done = 0'),
    all(`SELECT json_extract(data,'$.v') AS v, count(DISTINCT dev) AS devices FROM events WHERE kind = 'open' AND at > ? GROUP BY v ORDER BY v DESC`, now - 7 * D),
    all(`SELECT r.ref, (SELECT name FROM profiles WHERE substr(id,1,8) = r.ref) AS name, r.golfers FROM (SELECT json_extract(data,'$.ref') AS ref, count(DISTINCT dev) AS golfers FROM events WHERE kind = 'open' AND json_extract(data,'$.ref') IS NOT NULL GROUP BY ref) r ORDER BY r.golfers DESC LIMIT 30`)]);
  return json({ at: now, act, profiles: prof.n, newProfiles: newProf.n, rounds, groups, daily, courses, opens, features, players, recent, platform, feedbackOpen: fbOpen.n, versions, referrers });
}

// ---- Scorecards for any course: phones look them up on OpenGolfAPI (ODbL) and share the result here, so each course is fetched once ----
function cleanCard(c) {
  if (!c || !Array.isArray(c.par) || c.par.length < 9 || c.par.length > 36 || !c.par.every(v => Number.isInteger(v) && v >= 3 && v <= 6)) return null;
  const n = c.par.length, out = { src: 'OpenGolfAPI', id: clip(c.id, 60), name: clip(c.name, 120), par: c.par, hcp: null, tees: {}, cr: {} };
  if (Array.isArray(c.hcp) && c.hcp.length === n && c.hcp.every(v => Number.isInteger(v) && v >= 1 && v <= 36)) out.hcp = c.hcp;
  for (const [k, y] of Object.entries(c.tees || {}).slice(0, 16)) { if (!Array.isArray(y) || y.length !== n || !y.every(v => Number.isFinite(v) && v > 40 && v < 800)) continue; const nm = clip(k, 30); out.tees[nm] = y.map(Math.round);
    const r = c.cr && c.cr[k]; if (Array.isArray(r) && r[0] > 50 && r[0] < 85 && r[1] >= 55 && r[1] <= 155) out.cr[nm] = [+r[0], +r[1]]; }
  return out;
}
async function scorecard(req, env, url) {
  if (req.method === 'POST') {
    const b = await body(req); const key = clip(b && b.key, 60); const card = cleanCard(b && b.card);
    if (!key) return json({ error: 'Bad request' }, 400);
    const row = await env.DB.prepare('SELECT data FROM scorecards WHERE key = ?').bind(key).first();
    if (row && row.data && !card) return json({ ok: true, kept: true });
    await env.DB.prepare('INSERT INTO scorecards (key, data, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated = excluded.updated WHERE scorecards.data IS NULL OR excluded.data IS NOT NULL').bind(key, card ? JSON.stringify(card) : null, Date.now()).run();
    return json({ ok: true });
  }
  const key = clip(url.searchParams.get('key'), 60); if (!key) return json({ error: 'key needed' }, 400);
  const row = await env.DB.prepare('SELECT data, updated FROM scorecards WHERE key = ?').bind(key).first();
  if (!row) return json({ card: null, known: false });
  if (!row.data && Date.now() - row.updated > 7 * 864e5) return json({ card: null, known: false });
  return json({ card: row.data ? JSON.parse(row.data) : null, known: true });
}

// ---- Course preview: Pin High play stats and golfer star ratings (numbers only, nothing to moderate) ----
async function courseInfo(env, key) {
  const [r, rt] = await Promise.all([
    env.DB.prepare(`SELECT count(*) AS n, count(DISTINCT coalesce(profile, dev)) AS g, round(avg(CASE WHEN json_extract(data,'$.holes') >= 18 THEN json_extract(data,'$.score') END), 1) AS avg18,
      min(CASE WHEN json_extract(data,'$.holes') >= 18 THEN json_extract(data,'$.score') END) AS best18, max(at) AS last FROM events WHERE kind = 'round_end' AND course = ?`).bind(key).first(),
    env.DB.prepare('SELECT round(avg(stars), 1) AS a, count(*) AS n FROM course_ratings WHERE course = ?').bind(key).first()]);
  return json({ rounds: r.n || 0, golfers: r.g || 0, avg18: r.avg18, best18: r.best18, last: r.last, rating: rt.n ? rt.a : null, ratings: rt.n || 0 });
}
async function rateCourse(req, env, key) {
  const b = await body(req); const stars = num(b && b.stars, 1, 5); if (!stars || !Number.isInteger(stars)) return json({ error: 'Stars 1 to 5' }, 400);
  const me = await auth(env, b); const rater = me ? me.id : (b.dev ? 'd:' + clip(b.dev, 40) : null); if (!rater) return json({ error: 'Who is rating?' }, 400);
  await env.DB.prepare('INSERT INTO course_ratings (course, rater, stars, updated) VALUES (?, ?, ?, ?) ON CONFLICT(course, rater) DO UPDATE SET stars = excluded.stars, updated = excluded.updated').bind(key, rater, stars, Date.now()).run();
  return courseInfo(env, key);
}

// ---- Safari -> home screen: the home-screen app starts at a link that carries a one-device hand-off key ----
const MANIFEST = { name: 'Pin High', short_name: 'Pin High', display: 'standalone', background_color: '#0a130e', theme_color: '#0a130e',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }, { src: '/icon-1024.png', sizes: '1024x1024', type: 'image/png' }, { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] };
function manifest(url) {
  const h = (url.searchParams.get('h') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  return new Response(JSON.stringify({ ...MANIFEST, start_url: h ? '/?h=' + h : '/' }), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' } });
}
async function putHandoff(req, env) {
  const b = await body(req); const me = await auth(env, b); if (!me) return json({ error: 'Profile required' }, 401);
  const key = String(b.key || '').replace(/[^A-Za-z0-9]/g, ''); if (key.length < 16 || key.length > 24) return json({ error: 'Bad key' }, 400);
  await env.DB.prepare('INSERT INTO handoffs (key, profile, created) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET profile = excluded.profile, created = excluded.created WHERE handoffs.profile = excluded.profile').bind(key, me.id, Date.now()).run();
  return json({ ok: true });
}
async function getHandoff(env, key) {
  key = String(key || '').replace(/[^A-Za-z0-9]/g, '');
  const h = await env.DB.prepare('SELECT profile, created FROM handoffs WHERE key = ?').bind(key).first();
  if (!h || Date.now() - h.created > 120 * 864e5) return json({ error: 'Expired' }, 404);
  const p = await env.DB.prepare('SELECT id, token, name, hcp, bag, code, pin, backup FROM profiles WHERE id = ?').bind(h.profile).first(); if (!p) return json({ error: 'Gone' }, 404);
  await env.DB.prepare('UPDATE handoffs SET used = ? WHERE key = ?').bind(Date.now(), key).run();
  const live = await env.DB.prepare(`SELECT r.code FROM rounds r JOIN round_players rp ON rp.code = r.code AND rp.player = ? WHERE r.status = 'live' AND rp.left_at IS NULL AND r.created > ? ORDER BY r.created DESC LIMIT 1`).bind(p.id, Date.now() - 10 * 36e5).first();
  let backup = null, bag = null; try { backup = p.backup ? JSON.parse(p.backup) : null; } catch { } try { bag = p.bag ? JSON.parse(p.bag) : null; } catch { }
  return json({ id: p.id, token: p.token, name: p.name, hcp: p.hcp, code: p.code, pinSet: !!p.pin, bag, backup, round: live ? live.code : null });
}

// ---- Community: Charlotte-wide numbers only, no names, nothing to moderate ----
let commCache = null;
async function community(env, url) {
  const now = Date.now();
  if (!commCache || now - commCache.at > 120000) {
    const D = 864e5, W = now - 7 * D, LIVE = now - 30 * 60000, TZ = 5 * 36e5, q = (sql, ...a) => env.DB.prepare(sql).bind(...a);
    const [prof, act, live, rnd, shots, cw, ca, daily, sc] = await Promise.all([
      q('SELECT count(*) AS n FROM profiles').first(),
      q(`SELECT count(*) AS w FROM (SELECT profile AS u FROM events WHERE at > ? AND profile IS NOT NULL UNION SELECT player FROM scores WHERE updated > ? AND player NOT LIKE 'g-%')`, W, W).first(),
      q(`SELECT count(*) AS n FROM (SELECT coalesce(profile, dev) AS u FROM events WHERE at > ? AND kind IN ('shot','glance','pin','round_start') UNION SELECT player FROM scores WHERE updated > ? AND player NOT LIKE 'g-%')`, LIVE, LIVE).first(),
      q(`SELECT count(*) AS n, sum(at > ?) AS w, sum(json_extract(data,'$.holes')) AS holes, sum(CASE WHEN at > ? THEN json_extract(data,'$.holes') END) AS holesW FROM events WHERE kind = 'round_end'`, W, W).first(),
      q(`SELECT count(*) AS n, max(CASE WHEN at > ? AND json_extract(data,'$.club') = 'Dr' AND json_extract(data,'$.y') BETWEEN 150 AND 400 THEN json_extract(data,'$.y') END) AS longW,
         max(CASE WHEN json_extract(data,'$.club') = 'Dr' AND json_extract(data,'$.y') BETWEEN 150 AND 400 THEN json_extract(data,'$.y') END) AS longAll FROM events WHERE kind = 'shot'`, W).first(),
      q(`SELECT course, max(json_extract(data,'$.n')) AS name, count(*) AS n FROM events WHERE kind = 'round_end' AND at > ? GROUP BY course ORDER BY n DESC LIMIT 5`, W).all(),
      q(`SELECT course, max(json_extract(data,'$.n')) AS name, count(*) AS n FROM events WHERE kind = 'round_end' GROUP BY course ORDER BY n DESC LIMIT 5`).all(),
      q(`SELECT CAST((at - ?) / ? AS INTEGER) AS day, count(*) AS n FROM events WHERE kind = 'round_end' AND at > ? GROUP BY day`, TZ, D, now - 14 * D).all(),
      q(`SELECT s.hole, s.strokes, s.updated, r.pars FROM scores s JOIN rounds r ON r.code = s.code WHERE s.strokes IS NOT NULL LIMIT 200000`).all()
    ]);
    let birdies = 0, birdiesW = 0, eagles = 0, aces = 0; const parsBy = new Map();
    for (const x of sc.results) {
      let pars = parsBy.get(x.pars); if (!pars) { try { pars = JSON.parse(x.pars || '[]'); } catch { pars = []; } parsBy.set(x.pars, pars); }
      const par = pars[x.hole - 1]; if (!par) continue; const d = x.strokes - par;
      if (x.strokes === 1) aces++; else if (d <= -2) eagles++; else if (d === -1) { birdies++; if (x.updated > W) birdiesW++; }
    }
    const today = Math.floor((now - TZ) / D), dm = new Map(daily.results.map(r => [r.day, r.n]));
    commCache = { at: now, data: {
      golfers: prof.n, activeWeek: act.w, live: live.n,
      rounds: rnd.n || 0, roundsWeek: rnd.w || 0, holes: rnd.holes || 0, holesWeek: rnd.holesW || 0,
      shots: shots.n || 0, longDriveWeek: shots.longW || null, longDrive: shots.longAll || null,
      birdies, birdiesWeek: birdiesW, eagles, aces,
      coursesWeek: cw.results, coursesAll: ca.results,
      days: Array.from({ length: 14 }, (_, i) => dm.get(today - 13 + i) || 0)
    } };
  }
  const out = { ...commCache.data, at: commCache.at };
  const id = url.searchParams.get('id');
  if (id) { const r = await env.DB.prepare('SELECT count(*) AS n FROM profiles WHERE created <= (SELECT created FROM profiles WHERE id = ?)').bind(id).first(); if (r && r.n) { out.you = r.n; out.golfers = Math.max(out.golfers, r.n); } }
  return json(out);
}

// ---- Player code + PIN: sign in on another phone and get your profile, bag and history back ----
const PCODE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
async function sha(t) { const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function ensureCode(env, id) {
  const r = await env.DB.prepare('SELECT code FROM profiles WHERE id = ?').bind(id).first(); if (r && r.code) return r.code;
  for (let i = 0; i < 8; i++) { const c = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => PCODE[b % PCODE.length]).join('');
    try { await env.DB.prepare('UPDATE profiles SET code = ? WHERE id = ? AND code IS NULL').bind(c, id).run(); const x = await env.DB.prepare('SELECT code FROM profiles WHERE id = ?').bind(id).first(); if (x && x.code) return x.code; } catch { } }
  throw new Error('Could not make a code');
}
async function setPin(req, env) {
  const b = await body(req); const me = await auth(env, b); if (!me) return json({ error: 'Profile required' }, 401);
  const pin = String(b.pin || ''); if (!/^\d{4,6}$/.test(pin)) return json({ error: 'PIN must be 4 to 6 digits' }, 400);
  const code = await ensureCode(env, me.id);
  await env.DB.prepare('UPDATE profiles SET pin = ?, tries = 0 WHERE id = ?').bind(await sha('pinhigh:' + code + ':' + pin), me.id).run();
  return json({ code });
}
async function saveBackup(req, env) {
  const b = await body(req); const me = await auth(env, b); if (!me) return json({ error: 'Profile required' }, 401);
  const data = JSON.stringify(b.data || {}); if (data.length > 1500000) return json({ error: 'Too big' }, 413);
  await env.DB.prepare('UPDATE profiles SET backup = ?, backup_at = ? WHERE id = ?').bind(data, Date.now(), me.id).run();
  return json({ ok: true, code: await ensureCode(env, me.id) });
}
async function signIn(req, env) {
  const b = await body(req); if (!b) return json({ error: 'Bad request' }, 400);
  const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), pin = String(b.pin || '');
  const p = await env.DB.prepare('SELECT id, token, name, hcp, bag, code, pin, backup, tries, tries_at FROM profiles WHERE code = ?').bind(code).first();
  if (!p || !p.pin) return json({ error: 'That code and PIN don\'t match' }, 403);
  const now = Date.now();
  if (p.tries >= 5 && now - p.tries_at < 15 * 60000) return json({ error: 'Too many tries. Wait 15 minutes and try again.' }, 429);
  if (await sha('pinhigh:' + p.code + ':' + pin) !== p.pin) {
    await env.DB.prepare('UPDATE profiles SET tries = CASE WHEN ? - tries_at > 900000 THEN 1 ELSE tries + 1 END, tries_at = ? WHERE id = ?').bind(now, now, p.id).run();
    return json({ error: 'That code and PIN don\'t match' }, 403);
  }
  await env.DB.prepare('UPDATE profiles SET tries = 0 WHERE id = ?').bind(p.id).run();
  let backup = null, bag = null; try { backup = p.backup ? JSON.parse(p.backup) : null; } catch { } try { bag = p.bag ? JSON.parse(p.bag) : null; } catch { }
  return json({ id: p.id, token: p.token, name: p.name, hcp: p.hcp, code: p.code, bag, backup });
}

// ---- Feedback: bugs and feature ideas, readable by the app owner ----
const ADMIN_IDS = ['4fabca81-fdce-42ff-bf22-28705da40eb4'];
async function postFeedback(req, env) {
  const b = await body(req); if (!b) return json({ error: 'Bad request' }, 400);
  const text = clip(b.text, 4000); if (text.length < 3) return json({ error: 'Tell us a bit more' }, 400);
  const me = await auth(env, b);
  const recent = me ? await env.DB.prepare('SELECT count(*) AS n FROM feedback WHERE profile = ? AND created > ?').bind(me.id, Date.now() - 3600e3).first() : null;
  if (recent && recent.n > 20) return json({ error: 'Thanks! That\'s plenty for this hour.' }, 429);
  await env.DB.prepare('INSERT INTO feedback (profile, name, kind, text, context, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(me ? me.id : null, me ? me.name : clip(b.name, 40) || null, b.kind === 'bug' ? 'bug' : 'idea', text, clip(JSON.stringify(b.context || {}), 2000), Date.now()).run();
  return json({ ok: true });
}
async function listFeedback(req, env) {
  const b = await body(req); const me = await auth(env, b);
  if (!me || !ADMIN_IDS.includes(me.id)) return json({ error: 'Not allowed' }, 403);
  if (b.done) await env.DB.prepare('UPDATE feedback SET done = 1 WHERE id = ?').bind(Number(b.done)).run();
  const rows = (await env.DB.prepare('SELECT id, name, kind, text, context, created, done FROM feedback ORDER BY done, created DESC LIMIT 200').all()).results;
  return json({ items: rows });
}

// Shared hole map per course: tee spot, green center and green outline. Newest edit wins; everyone gets it.
const pt = v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) && Math.abs(v[0]) <= 90 && Math.abs(v[1]) <= 180 ? [+v[0].toFixed(7), +v[1].toFixed(7)] : null;
async function getMap(env, course) {
  const rows = (await env.DB.prepare('SELECT hole, tee, gc, gp, by_name, updated, auto, cleared, tf FROM course_holes WHERE course = ?').bind(course).all()).results;
  return json({ holes: rows.map(r => ({ hole: r.hole, tee: JSON.parse(r.tee || 'null'), gc: JSON.parse(r.gc || 'null'), gp: JSON.parse(r.gp || 'null'), by: r.by_name, updated: r.updated, auto: r.auto ? 1 : 0, cleared: r.cleared || 0, tf: r.tf ? 1 : 0 })) });
}
async function putMap(req, env, course) {
  const b = await body(req);
  const me = await auth(env, b);
  if (!me) return json({ error: 'Profile required' }, 401);
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 40), stmts = [];
  for (const it of items) {
    const hole = num(it.hole, 1, 36); if (!hole) continue;
    if (it.reset) {
      // reset a hole to auto-mapping for everyone
      const now = Date.now();
      stmts.push(env.DB.prepare(`INSERT INTO course_holes (course, hole, tee, gc, gp, by_id, by_name, updated, auto, cleared) VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?, 0, ?)
        ON CONFLICT(course, hole) DO UPDATE SET tee = NULL, gc = NULL, gp = NULL, by_id = excluded.by_id, by_name = excluded.by_name, updated = excluded.updated, auto = 0, cleared = excluded.cleared`)
        .bind(course, hole, me.id, me.name, now, now));
      continue;
    }
    const tee = it.tee ? pt(it.tee) : null, gc = it.gc ? pt(it.gc) : null;
    let gp = Array.isArray(it.gp) ? it.gp.slice(0, 300).map(pt) : null;
    if (gp && (gp.some(x => !x) || gp.length < 3)) gp = null;
    if (!tee && !gc) continue;
    if (tee && gc && meters(tee, gc) < 40) continue; // a green on top of the tee is a mis-tap
    if (it.auto) {
      // auto-matched holes only fill gaps; any hand edit replaces them
      if (!gc) continue;
      stmts.push(env.DB.prepare(`INSERT INTO course_holes (course, hole, tee, gc, gp, by_id, by_name, updated, auto) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)
        ON CONFLICT(course, hole) DO UPDATE SET tee = excluded.tee, gc = excluded.gc, gp = excluded.gp, by_id = excluded.by_id, by_name = excluded.by_name, auto = 1
        WHERE course_holes.gc IS NULL`)
        .bind(course, hole, tee && JSON.stringify(tee), JSON.stringify(gc), gp && JSON.stringify(gp), me.id, me.name));
      continue;
    }
    const up = Math.min(num(it.updated, 0, 9e15) || Date.now(), Date.now() + 60000);
    stmts.push(env.DB.prepare(`INSERT INTO course_holes (course, hole, tee, gc, gp, by_id, by_name, updated, tf) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(course, hole) DO UPDATE SET tee = COALESCE(excluded.tee, course_holes.tee),
        gc = CASE WHEN excluded.gc IS NULL THEN course_holes.gc ELSE excluded.gc END,
        gp = CASE WHEN excluded.gc IS NULL THEN course_holes.gp ELSE excluded.gp END,
        by_id = excluded.by_id, by_name = excluded.by_name, updated = excluded.updated, auto = 0, tf = excluded.tf
      WHERE excluded.updated > course_holes.updated`)
      .bind(course, hole, tee && JSON.stringify(tee), gc && JSON.stringify(gc), gp && JSON.stringify(gp), me.id, me.name, up, it.tf ? 1 : 0));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return getMap(env, course);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    if (p.startsWith('/api/')) {
      try {
        if (p === '/api/profile' && m === 'POST') return await saveProfile(req, env);
        let x;
        if ((x = p.match(/^\/api\/profile\/([\w-]{8,64})\/stats$/)) && m === 'GET') return await stats(env, x[1]);
        if (p === '/api/round' && m === 'POST') return await createRound(req, env);
        if (p === '/api/events' && m === 'POST') return await postEvents(req, env);
        if (p === '/api/profile/pin' && m === 'POST') return await setPin(req, env);
        if (p === '/api/profile/backup' && m === 'POST') return await saveBackup(req, env);
        if (p === '/api/signin' && m === 'POST') return await signIn(req, env);
        if (p === '/api/community' && m === 'GET') return await community(env, url);
        if (p === '/api/manifest' && m === 'GET') return manifest(url);
        if (p === '/api/handoff' && m === 'POST') return await putHandoff(req, env);
        if ((x = p.match(/^\/api\/handoff\/([A-Za-z0-9]{16,24})$/)) && m === 'GET') return await getHandoff(env, x[1]);
        if (p === '/api/scorecard' && (m === 'GET' || m === 'POST')) return await scorecard(req, env, url);
        if (p === '/api/admin' && m === 'POST') return await adminSummary(req, env);
        if (p === '/api/feedback' && m === 'POST') return await postFeedback(req, env);
        if (p === '/api/feedback/list' && m === 'POST') return await listFeedback(req, env);
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/osm$/)) && m === 'GET' && url.searchParams.get('warm') === '1') { const k = x[1]; ctx.waitUntil(courseOSM(env, k, url).catch(() => { })); return json({ warming: k }); }
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/osm$/)) && m === 'GET') { try { return await courseOSM(env, x[1], url); } catch (e) { return json({ elements: [], error: 'Course download failed', detail: String((e && e.message) || e).slice(0, 300) }); } }
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/osm$/)) && m === 'POST') return await putOSM(req, env, x[1]);
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/info$/)) && m === 'GET') return await courseInfo(env, x[1]);
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/rate$/)) && m === 'POST') return await rateCourse(req, env, x[1]);
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/data$/))) {
          if (m === 'GET') return await getCourse(env, x[1]);
          if (m === 'POST') return await putCourse(req, env, x[1]);
        }
        if ((x = p.match(/^\/api\/course\/([\w-]{1,40})\/map$/))) {
          if (m === 'GET') return await getMap(env, x[1]);
          if (m === 'POST') return await putMap(req, env, x[1]);
        }
        if ((x = p.match(/^\/api\/round\/([A-Z0-9]{4,6})(\/(join|scores|finish|game))?$/))) {
          const code = x[1], act = x[3];
          if (act === 'game' && m === 'POST') return await setGame(req, env, code);
          if (!act && m === 'GET') { const d = await roundData(env, code); return d ? json(d) : json({ error: 'No round with that code' }, 404); }
          if (act === 'join' && m === 'POST') return await join(req, env, code);
          if (act === 'scores' && m === 'POST') return await postScores(req, env, code);
          if (act === 'finish' && m === 'POST') return await finish(req, env, code);
        }
        return json({ error: 'Not found' }, 404);
      } catch (e) { return json({ error: 'Server error', detail: String((e && e.message) || e).slice(0, 200) }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
};
