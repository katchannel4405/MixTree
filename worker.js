// MixTree サーバー（Cloudflare Workers + D1）
// ・/search ……… 曲検索の中継（iTunes、混雑時は Deezer）
// ・/api/… ……… アプリのデータ（曲・つなぎ・★・フォロー・管理者機能）。Googleログイン（Firebase）の本人確認つき
// 必要な設定：D1 データベースを変数名 DB でバインドする

const PROJECT_ID = 'mixtree-780cb';                       // Firebase のプロジェクトID（ログインの確認に使う）
const ALLOWED_ORIGINS = ['https://katchannel4405.github.io'];
const COLORS = ['#ff7a45', '#5ad1c8', '#8f86ff', '#f2c14e', '#ff8fb1', '#7fd67a'];

/* ---------- 共通 ---------- */
function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const fail = (status, code) => { throw new HttpError(status, code); };
const now = () => Date.now();
const str = (v, max) => (typeof v === 'string' ? v : '').trim().slice(0, max);
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const BPM_RE = /^(\d{2,3}(-\d{2,3})?)?$/;
const X_RE = /^[A-Za-z0-9_]{0,15}$/;
const PHOTO_RE = /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//;
const ART_RE = /^https:\/\//;
const checkId = id => { if (typeof id !== 'string' || !ID_RE.test(id)) fail(400, 'bad_id'); return id; };
const intOrNull = v => (Number.isSafeInteger(v) && v > 0 ? v : null);

// D1 は1つの問い合わせで使える値が100個までなので、IN (...) は分けて実行する
async function inQuery(DB, sqlWithIn, ids, before = [], after = []) {
  const out = [];
  const list = [...new Set(ids)];
  for (let i = 0; i < list.length; i += 80) {
    const part = list.slice(i, i + 80);
    const sql = sqlWithIn.replace('(?IN)', '(' + part.map(() => '?').join(',') + ')');
    const r = await DB.prepare(sql).bind(...before, ...part, ...after).all();
    out.push(...(r.results || []));
  }
  return out;
}

/* ---------- Googleログイン（Firebase）の本人確認 ---------- */
let keyCache = null, keyCacheAt = 0;
const b64uBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64uJson = s => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
async function googleKeys(force) {
  if (!force && keyCache && now() - keyCacheAt < 3600e3) return keyCache;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  const j = await r.json();
  const keys = {};
  for (const k of j.keys || []) {
    keys[k.kid] = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  keyCache = keys; keyCacheAt = now();
  return keys;
}
async function verifyToken(token, env) {
  if (env.TEST_AUTH === 'yes' && token.startsWith('test:')) return { uid: token.slice(5) };   // テスト専用（本番では使われない）
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64uJson(parts[0]); payload = b64uJson(parts[1]); } catch { return null; }
  if (header.alg !== 'RS256') return null;
  let keys = await googleKeys(false);
  if (!keys[header.kid]) keys = await googleKeys(true);
  const key = keys[header.kid];
  if (!key) return null;
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  const t = Math.floor(now() / 1000);
  if (!ok || payload.aud !== PROJECT_ID || payload.iss !== 'https://securetoken.google.com/' + PROJECT_ID
      || !(payload.exp > t) || !(payload.iat <= t + 300) || !payload.sub) return null;
  return { uid: payload.sub };
}

/* ---------- 曲検索の中継 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function fromItunes(term) {
  const api = 'https://itunes.apple.com/search?' + new URLSearchParams({ term, country: 'jp', media: 'music', entity: 'song', limit: '12', lang: 'ja_jp' });
  for (let i = 0; i < 3; i++) {
    const r = await fetch(api, { headers: { 'Accept': 'application/json' } });
    if (r.ok) { const d = await r.json(); return { source: 'itunes', results: (d.results || []).map(x => ({ ...x, source: 'itunes' })) }; }
    if (r.status !== 429 && r.status !== 403 && r.status < 500) return null;
    await sleep(400 * (i + 1));
  }
  return null;
}
async function fromDeezer(term) {
  const r = await fetch('https://api.deezer.com/search?' + new URLSearchParams({ q: term, limit: '12' }));
  if (!r.ok) return null;
  const d = await r.json();
  if (d.error || !Array.isArray(d.data)) return null;
  return { source: 'deezer', results: d.data.map(x => ({
    source: 'deezer', trackId: x.id, trackName: x.title, artistName: x.artist && x.artist.name || '',
    collectionName: x.album && x.album.title || '', artworkUrl100: x.album && (x.album.cover_medium || x.album.cover) || '',
  })) };
}
async function search(url, ctx) {
  const term = (url.searchParams.get('term') || '').trim().slice(0, 100);
  if (!term) return { resultCount: 0, results: [] };
  const cache = caches.default;
  const key = new Request('https://mixtree.cache/search?term=' + encodeURIComponent(term));
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  const data = (await fromItunes(term)) || (await fromDeezer(term));
  if (!data) fail(502, 'upstream');
  const body = { source: data.source, resultCount: data.results.length, results: data.results };
  if (data.results.length) {
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' } })));
  }
  return body;
}

/* ---------- データの形を整える ---------- */
const SONG_COLS = 'id, title, artist, bpm, artwork, itunes_id, deezer_id, trans_out, deleted, updated_at';
const songOut = s => ({ id: s.id, title: s.title, artist: s.artist || '', bpm: s.bpm || '', artwork: s.artwork || '',
  itunesId: s.itunes_id || null, deezerId: s.deezer_id || null, n: s.trans_out || 0, deleted: !!s.deleted, u: s.updated_at || 0 });
const transOut = t => ({ id: t.id, from: t.from_id, to: t.to_id, memo: t.memo || '', rating: t.rating || 3, event: t.event || '', author: t.author, at: t.at || 0 });
const userOut = u => ({ id: u.id, name: u.name, color: u.color || '#6b6675', x: u.x || '', photo: u.photo || '', notify: u.notify !== 0 });

async function attach(DB, trans) {
  const songIds = trans.flatMap(t => [t.from_id, t.to_id]);
  const authors = trans.map(t => t.author);
  const songs = await inQuery(DB, `SELECT ${SONG_COLS} FROM songs WHERE id IN (?IN)`, songIds);
  const users = await inQuery(DB, 'SELECT id, name, color, x, photo, notify FROM users WHERE id IN (?IN)', authors);
  const users2 = {};
  users.forEach(u => users2[u.id] = userOut(u));
  return { songs: songs.map(songOut), users: users2 };
}

// つなぎごとの★の数（全ユーザー合計）
async function starCounts(DB, ids) {
  const rows = await inQuery(DB, 'SELECT trans_id, COUNT(*) AS n FROM stars WHERE trans_id IN (?IN) GROUP BY trans_id', ids);
  const m = {};
  rows.forEach(r => m[r.trans_id] = r.n);
  return m;
}

/* ---------- API ---------- */
async function api(request, env, url) {
  const DB = env.DB;
  if (!DB) fail(500, 'no_db');
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const who = token ? await verifyToken(token, env) : null;
  if (!who) fail(401, 'login_required');
  const uid = who.uid;
  const me = await DB.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  const path = url.pathname.replace(/^\/api/, '');
  const seg = path.split('/').filter(Boolean);
  const method = request.method;
  const body = method === 'POST' ? await request.json().catch(() => ({})) : {};
  const isAdmin = !!(me && me.admin);

  // 自分の情報（BANされていても見られる）
  if (path === '/me' && method === 'GET') {
    if (!me) return { uid, profile: null, admin: false, banned: false, follows: [], stars: [] };
    if (me.banned_at) return { uid, profile: userOut(me), admin: false, banned: true, follows: [], stars: [] };
    const f = await DB.prepare('SELECT target FROM follows WHERE uid = ?').bind(uid).all();
    const s = await DB.prepare('SELECT trans_id FROM stars WHERE uid = ?').bind(uid).all();
    const h = await DB.prepare('SELECT trans_id FROM hides WHERE uid = ?').bind(uid).all();
    const m = await DB.prepare('SELECT song_id, into_id FROM merges WHERE uid = ?').bind(uid).all();
    const n = await DB.prepare('SELECT COUNT(*) AS n FROM notifs WHERE uid = ? AND read = 0').bind(uid).first();
    const merges = {};
    (m.results || []).forEach(r => merges[r.song_id] = r.into_id);
    return { uid, profile: userOut(me), admin: isAdmin, banned: false,
      settings: { notify: me.notify !== 0, followersPublic: me.followers_public !== 0 },
      follows: (f.results || []).map(r => r.target), stars: (s.results || []).map(r => r.trans_id),
      hides: (h.results || []).map(r => r.trans_id), merges, unread: n ? n.n : 0 };
  }
  if (me && me.banned_at) fail(403, 'banned');

  if (path === '/me' && method === 'POST') {
    const name = str(body.name, 20), x = str(body.x, 15), photo = str(body.photo, 500);
    if (!name) fail(400, 'name_required');
    if (!X_RE.test(x)) fail(400, 'bad_x');
    if (photo && !PHOTO_RE.test(photo)) fail(400, 'bad_photo');
    const color = me && me.color || COLORS[Math.floor(Math.random() * COLORS.length)];
    const notify = body.notify === false ? 0 : 1, fpub = body.followersPublic === false ? 0 : 1;
    await DB.prepare(`INSERT INTO users (id, name, color, x, photo, created_at, notify, followers_public) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, x = excluded.x, photo = excluded.photo, notify = excluded.notify, followers_public = excluded.followers_public`)
      .bind(uid, name, color, x, photo, now(), notify, fpub).run();
    return { ok: true, profile: { id: uid, name, color, x, photo, notify: !!notify }, settings: { notify: !!notify, followersPublic: !!fpub } };
  }
  if (!me) fail(403, 'profile_required');

  // 曲の一覧（前回からの差分だけ）
  if (path === '/songs' && method === 'GET') {
    const since = Number(url.searchParams.get('since')) || 0;
    const r = await DB.prepare(`SELECT ${SONG_COLS} FROM songs WHERE updated_at > ? ORDER BY updated_at LIMIT 3000`).bind(since).all();
    const rows = r.results || [];
    return { songs: rows.map(songOut), until: rows.length ? rows[rows.length - 1].updated_at : since, more: rows.length === 3000 };
  }

  const songValues = s => {
    const id = checkId(s.id), title = str(s.title, 200), artist = str(s.artist, 100) || '不明';
    const bpm = str(s.bpm, 20);
    if (!title) fail(400, 'title_required');
    if (!BPM_RE.test(bpm)) fail(400, 'bad_bpm');
    const art = str(s.artwork, 400);
    return { id, title, artist, bpm, itunes: intOrNull(s.itunesId), deezer: intOrNull(s.deezerId), art: ART_RE.test(art) ? art : '' };
  };
  const insertSong = v => DB.prepare(`INSERT OR IGNORE INTO songs (id, title, artist, bpm, bpm_by, bpm_at, created_by, created_at, itunes_id, deezer_id, artwork, trans_out, deleted, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`)
    .bind(v.id, v.title, v.artist, v.bpm, v.bpm ? uid : null, v.bpm ? now() : null, uid, now(), v.itunes, v.deezer, v.art, now());

  if (path === '/songs' && method === 'POST') {
    const v = songValues(body);
    for (const [col, val] of [['itunes_id', v.itunes], ['deezer_id', v.deezer]]) {
      if (!val) continue;
      const ex = await DB.prepare(`SELECT ${SONG_COLS} FROM songs WHERE ${col} = ? AND deleted = 0`).bind(val).first();
      if (ex) return { song: songOut(ex), existed: true };
    }
    await insertSong(v).run();
    const s = await DB.prepare(`SELECT ${SONG_COLS} FROM songs WHERE id = ?`).bind(v.id).first();
    if (!s) fail(409, 'conflict');
    return { song: songOut(s), existed: s.id !== v.id };
  }
  if (path === '/songs/bulk' && method === 'POST') {
    const list = Array.isArray(body.songs) ? body.songs.slice(0, 500) : [];
    const vals = list.map(songValues);
    if (vals.length) await DB.batch(vals.map(insertSong));
    const found = await inQuery(DB, 'SELECT id FROM songs WHERE id IN (?IN)', vals.map(v => v.id));
    return { added: found.length };
  }
  if (seg[0] === 'songs' && seg[2] === 'bpm' && method === 'POST') {
    const id = checkId(seg[1]), bpm = str(body.bpm, 20);
    if (!BPM_RE.test(bpm)) fail(400, 'bad_bpm');
    await DB.prepare('UPDATE songs SET bpm = ?, bpm_by = ?, bpm_at = ?, updated_at = ? WHERE id = ? AND deleted = 0').bind(bpm, uid, now(), now(), id).run();
    return { ok: true };
  }

  // 樹形図：ある曲からのつなぎと、その一手先
  if (seg[0] === 'tree' && method === 'GET') {
    const id = checkId(seg[1]);
    const group = [id, ...(url.searchParams.get('also') || '').split(',').filter(Boolean).slice(0, 20).map(checkId)];
    const gph = group.map(() => '?').join(',');
    const dir = url.searchParams.get('dir') === 'prev' ? 'prev' : 'next';
    const mode = ['follow', 'mine'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'all';
    let authors = null;
    if (mode === 'mine') authors = [uid];
    if (mode === 'follow') {
      const f = await DB.prepare('SELECT target FROM follows WHERE uid = ?').bind(uid).all();
      authors = [uid, ...(f.results || []).map(r => r.target)];
    }
    const col = dir === 'next' ? 'from_id' : 'to_id', other = dir === 'next' ? 'to_id' : 'from_id';
    const byAuthor = async (sql, binds) => {      // モードに合わせて記録者で絞る
      if (!authors) return (await DB.prepare(sql.replace('{A}', '')).bind(...binds).all()).results || [];
      const out = [];
      for (let i = 0; i < authors.length; i += 80) {
        const part = authors.slice(i, i + 80);
        const q = sql.replace('{A}', ' AND author IN (' + part.map(() => '?').join(',') + ')');
        out.push(...((await DB.prepare(q).bind(...binds, ...part).all()).results || []));
      }
      return out;
    };
    const items = await byAuthor(`SELECT * FROM trans WHERE ${col} IN (${gph}){A} ORDER BY at DESC LIMIT 300`, group);
    const cnt = async c => (await byAuthor(`SELECT COUNT(*) AS n FROM trans WHERE ${c} IN (${gph}){A}`, group)).reduce((a, r) => a + r.n, 0);
    const counts = { next: await cnt('from_id'), prev: await cnt('to_id') };
    const children = [...new Set(items.map(t => t[other]))];
    let kidsRows = [];
    for (let i = 0; i < children.length; i += 40) {
      const part = children.slice(i, i + 40);
      kidsRows.push(...await byAuthor(`SELECT * FROM trans WHERE ${col} IN (${part.map(() => '?').join(',')}){A} ORDER BY at DESC LIMIT 2000`, part));
    }
    const kids = {};
    kidsRows.forEach(t => (kids[t[col]] = kids[t[col]] || []).push(transOut(t)));
    const extra = await attach(DB, [...items, ...kidsRows]);
    extra.starCounts = await starCounts(DB, [...items, ...kidsRows].map(t => t.id));
    const rootSong = await DB.prepare(`SELECT ${SONG_COLS} FROM songs WHERE id = ?`).bind(id).first();
    return { root: rootSong ? songOut(rootSong) : null, items: items.map(transOut), kids, counts, ...extra };
  }

  // タイムライン：つなぎの記録と曲の登録を新しい順に混ぜて返す（scope=follow はフォロー中＋自分）
  if (path === '/feed' && method === 'GET') {
    const before = Number(url.searchParams.get('before')) || 9e15;
    let authors = null;
    if (url.searchParams.get('scope') === 'follow') {
      const f = await DB.prepare('SELECT target FROM follows WHERE uid = ?').bind(uid).all();
      authors = [uid, ...(f.results || []).map(r => r.target)];
    }
    const LIM = 40;
    const pick = async (sql, col, binds) => {
      if (!authors) return (await DB.prepare(sql.replace('{A}', '')).bind(...binds, LIM).all()).results || [];
      const out = [];
      for (let i = 0; i < authors.length; i += 80) {
        const part = authors.slice(i, i + 80);
        const q = sql.replace('{A}', ` AND ${col} IN (` + part.map(() => '?').join(',') + ')');
        out.push(...((await DB.prepare(q).bind(...binds, ...part, LIM).all()).results || []));
      }
      return out;
    };
    const tr = await pick('SELECT * FROM trans WHERE at < ?{A} ORDER BY at DESC LIMIT ?', 'author', [before]);
    const sg = await pick(`SELECT ${SONG_COLS}, created_by, created_at FROM songs WHERE deleted = 0 AND created_at < ?{A} ORDER BY created_at DESC LIMIT ?`, 'created_by', [before]);
    const events = [
      ...tr.map(t => ({ type: 'trans', at: t.at || 0, by: t.author, trans: transOut(t) })),
      ...sg.map(x => ({ type: 'song', at: x.created_at || 0, by: x.created_by, song: x.id })),
    ].sort((a, b) => b.at - a.at).slice(0, LIM);
    const extra = await attach(DB, tr);
    extra.starCounts = await starCounts(DB, tr.map(t => t.id));
    const more = await inQuery(DB, `SELECT ${SONG_COLS} FROM songs WHERE id IN (?IN)`, sg.map(x => x.id));
    extra.songs.push(...more.map(songOut));
    const creators = await inQuery(DB, 'SELECT id, name, color, x, photo, notify FROM users WHERE id IN (?IN)', sg.map(x => x.created_by).filter(Boolean));
    creators.forEach(u => extra.users[u.id] = userOut(u));
    return { items: events, before: events.length ? events[events.length - 1].at : 0, done: events.length < LIM, ...extra };
  }
  if (path === '/recent' && method === 'GET') {
    const r = await DB.prepare('SELECT * FROM trans ORDER BY at DESC LIMIT 6').all();
    const rows = r.results || [];
    return { items: rows.map(transOut), ...(await attach(DB, rows)) };
  }

  // ユーザーページ
  if (seg[0] === 'users' && seg[1] && method === 'GET') {
    const id = checkId(seg[1]);
    const u = await DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    if (!u) fail(404, 'not_found');
    const r = await DB.prepare('SELECT * FROM trans WHERE author = ? ORDER BY at DESC LIMIT 30').bind(id).all();
    const c = await DB.prepare('SELECT COUNT(*) AS n FROM trans WHERE author = ?').bind(id).first();
    const rows = r.results || [];
    const out = { profile: userOut(u), count: c ? c.n : 0, items: rows.map(transOut), ...(await attach(DB, rows)) };
    if (u.followers_public !== 0 || id === uid || isAdmin) {
      const fc = await DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE target = ?').bind(id).first();
      out.followers = fc ? fc.n : 0;
      out.followersHidden = u.followers_public === 0;
    }
    if (isAdmin) out.admin = { bannedAt: u.banned_at || null, plan: u.banned_at ? null : await banPlan(DB, id) };
    return out;
  }

  // つなぎ
  if (path === '/trans' && method === 'POST') {
    const id = checkId(body.id), from = checkId(body.from), to = checkId(body.to);
    if (from === to) fail(400, 'same_song');
    const memo = str(body.memo, 300), event = str(body.event, 100);
    const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating) || 3)));
    const ok = await DB.prepare('SELECT COUNT(*) AS n FROM songs WHERE id IN (?, ?) AND deleted = 0').bind(from, to).first();
    if (!ok || ok.n !== 2) fail(400, 'song_missing');
    await DB.batch([
      DB.prepare('INSERT INTO trans (id, from_id, to_id, memo, rating, event, author, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, from, to, memo, rating, event, uid, now()),
      DB.prepare('UPDATE songs SET trans_out = trans_out + 1, updated_at = ? WHERE id = ?').bind(now(), from),
    ]);
    return { ok: true };
  }
  if (seg[0] === 'trans' && seg[1] && seg[2] === 'edit' && method === 'POST') {
    const id = checkId(seg[1]);
    const t = await DB.prepare('SELECT * FROM trans WHERE id = ?').bind(id).first();
    if (!t) fail(404, 'not_found');
    if (t.author !== uid) fail(403, 'forbidden');
    const memo = str(body.memo, 300), event = str(body.event, 100);
    const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating) || 3)));
    const st = [DB.prepare('UPDATE trans SET memo = ?, rating = ?, event = ? WHERE id = ?').bind(memo, rating, event, id)];
    // 指摘の通知から編集したときだけ、指摘した人に「修正されました」と知らせる
    if (body.notifId) {
      const nt = await DB.prepare("SELECT * FROM notifs WHERE id = ? AND uid = ? AND kind = 'report' AND trans_id = ?").bind(checkId(body.notifId), uid, id).first();
      if (nt) {
        st.push(DB.prepare("UPDATE notifs SET done = 'edited', read = 1 WHERE id = ?").bind(nt.id));
        if (nt.reporter) st.push(DB.prepare("INSERT INTO notifs (id, uid, kind, trans_id, from_uid, reporter, memo, at) VALUES (?, ?, 'fixed', ?, NULL, NULL, ?, ?)")
          .bind(crypto.randomUUID().replace(/-/g, ''), nt.reporter, id, memo, now()));
      }
    }
    await DB.batch(st);
    return { ok: true };
  }
  if (seg[0] === 'trans' && seg[1] && method === 'DELETE') {
    const id = checkId(seg[1]);
    const t = await DB.prepare('SELECT * FROM trans WHERE id = ?').bind(id).first();
    if (!t) return { ok: true };
    if (t.author !== uid && !isAdmin) fail(403, 'forbidden');
    await DB.batch([
      DB.prepare('DELETE FROM trans WHERE id = ?').bind(id),
      DB.prepare('DELETE FROM stars WHERE trans_id = ?').bind(id),
      DB.prepare('DELETE FROM hides WHERE trans_id = ?').bind(id),
      DB.prepare('DELETE FROM notifs WHERE trans_id = ?').bind(id),
      DB.prepare('UPDATE songs SET trans_out = MAX(trans_out - 1, 0), updated_at = ? WHERE id = ?').bind(now(), t.from_id),
    ]);
    return { ok: true };
  }

  // 非表示（自分の画面でだけ隠す）と、記録者への通知
  if (path === '/hides' && method === 'POST') {
    const id = checkId(body.transId);
    if (!body.on) { await DB.prepare('DELETE FROM hides WHERE uid = ? AND trans_id = ?').bind(uid, id).run(); return { ok: true }; }
    const t = await DB.prepare('SELECT * FROM trans WHERE id = ?').bind(id).first();
    if (!t) fail(404, 'not_found');
    if (t.author === uid) fail(400, 'own');
    const reason = str(body.reason, 300);
    const st = [
      DB.prepare('INSERT OR REPLACE INTO hides (uid, trans_id, reason, at) VALUES (?, ?, ?, ?)').bind(uid, id, reason, now()),
      DB.prepare('DELETE FROM stars WHERE uid = ? AND trans_id = ?').bind(uid, id),
    ];
    let notified = false;
    if (reason && (body.notify === 'anon' || body.notify === 'named')) {
      const a = await DB.prepare('SELECT notify, banned_at FROM users WHERE id = ?').bind(t.author).first();
      if (a && a.notify !== 0 && !a.banned_at) {
        st.push(DB.prepare("INSERT INTO notifs (id, uid, kind, trans_id, from_uid, reporter, memo, at) VALUES (?, ?, 'report', ?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID().replace(/-/g, ''), t.author, id, body.notify === 'named' ? uid : null, uid, reason, now()));
        notified = true;
      }
    }
    await DB.batch(st);
    return { ok: true, notified };
  }
  if (path === '/hides' && method === 'GET') {
    const r = await DB.prepare('SELECT h.reason, h.at AS hidden_at, t.* FROM hides h JOIN trans t ON t.id = h.trans_id WHERE h.uid = ? ORDER BY h.at DESC LIMIT 500').bind(uid).all();
    const rows = r.results || [];
    return { items: rows.map(x => ({ ...transOut(x), reason: x.reason || '', hiddenAt: x.hidden_at })), ...(await attach(DB, rows)) };
  }

  // 通知
  if (path === '/notifs' && method === 'GET') {
    const r = await DB.prepare('SELECT n.*, t.from_id, t.to_id, t.memo AS t_memo, t.rating, t.event, t.author, t.at AS t_at FROM notifs n LEFT JOIN trans t ON t.id = n.trans_id WHERE n.uid = ? ORDER BY n.at DESC LIMIT 100').bind(uid).all();
    const rows = r.results || [];
    const transRows = rows.filter(x => x.from_id).map(x => ({ id: x.trans_id, from_id: x.from_id, to_id: x.to_id, memo: x.t_memo, rating: x.rating, event: x.event, author: x.author, at: x.t_at }));
    const extra = await attach(DB, transRows);
    const senders = await inQuery(DB, 'SELECT id, name, color, x, photo, notify FROM users WHERE id IN (?IN)', rows.map(x => x.from_uid).filter(Boolean));
    senders.forEach(u => extra.users[u.id] = userOut(u));
    const hidden = new Set(((await DB.prepare('SELECT trans_id FROM hides WHERE uid = ?').bind(uid).all()).results || []).map(x => x.trans_id));
    return { items: rows.map(x => ({ id: x.id, kind: x.kind, memo: x.memo || '', from: x.from_uid || null, at: x.at, read: !!x.read, done: x.done || '',
      trans: x.from_id ? transOut({ id: x.trans_id, from_id: x.from_id, to_id: x.to_id, memo: x.t_memo, rating: x.rating, event: x.event, author: x.author, at: x.t_at }) : null,
      hidden: hidden.has(x.trans_id) })), ...extra };
  }
  if (path === '/notifs/read' && method === 'POST') {
    await DB.prepare('UPDATE notifs SET read = 1 WHERE uid = ? AND read = 0').bind(uid).run();
    return { ok: true };
  }
  if (seg[0] === 'notifs' && seg[1] && seg[2] === 'done' && method === 'POST') {
    const done = ['ignored', 'deleted'].includes(body.done) ? body.done : 'ignored';
    await DB.prepare('UPDATE notifs SET done = ?, read = 1 WHERE id = ? AND uid = ?').bind(done, checkId(seg[1]), uid).run();
    return { ok: true };
  }

  // 曲の個人統合（自分の画面でだけ、複数の曲を1曲として扱う）
  if (path === '/merges' && method === 'POST') {
    const song = checkId(body.songId);
    if (!body.on) { await DB.prepare('DELETE FROM merges WHERE uid = ? AND song_id = ?').bind(uid, song).run(); return { ok: true }; }
    let into = checkId(body.into);
    const up = await DB.prepare('SELECT into_id FROM merges WHERE uid = ? AND song_id = ?').bind(uid, into).first();
    if (up) into = up.into_id;                 // まとめ先がすでに誰かの仲間なら、その代表にまとめる
    if (song === into) fail(400, 'same_song');
    const cnt = await DB.prepare('SELECT COUNT(*) AS n FROM merges WHERE uid = ?').bind(uid).first();
    if (cnt && cnt.n >= 2000) fail(400, 'too_many');
    await DB.batch([
      // まとめる曲が代表になっていた場合は、その仲間ごと新しい代表に移す
      DB.prepare('UPDATE merges SET into_id = ? WHERE uid = ? AND into_id = ?').bind(into, uid, song),
      DB.prepare('DELETE FROM merges WHERE uid = ? AND song_id = ?').bind(uid, into),
      DB.prepare('INSERT OR REPLACE INTO merges (uid, song_id, into_id) VALUES (?, ?, ?)').bind(uid, song, into),
    ]);
    return { ok: true };
  }

  // ★とフォロー
  if (path === '/stars' && method === 'POST') {
    const id = checkId(body.transId);
    await DB.prepare(body.on ? 'INSERT OR IGNORE INTO stars (uid, trans_id) VALUES (?, ?)' : 'DELETE FROM stars WHERE uid = ? AND trans_id = ?').bind(uid, id).run();
    return { ok: true };
  }
  if (path === '/follows' && method === 'POST') {
    const id = checkId(body.uid);
    if (id === uid) fail(400, 'self');
    await DB.prepare(body.on ? 'INSERT OR IGNORE INTO follows (uid, target) VALUES (?, ?)' : 'DELETE FROM follows WHERE uid = ? AND target = ?').bind(uid, id).run();
    return { ok: true };
  }

  // 管理者
  if (seg[0] === 'admin') {
    if (!isAdmin) fail(403, 'admin_only');
    if (path === '/admin/bans' && method === 'GET') {
      const r = await DB.prepare('SELECT id, name, banned_at FROM users WHERE banned_at IS NOT NULL ORDER BY banned_at DESC').all();
      return { bans: (r.results || []).map(u => ({ id: u.id, name: u.name, at: u.banned_at })) };
    }
    // 全体のアナリティクス：期間ごとの新規ユーザー・曲・つなぎ・投稿した人
    if (path === '/admin/stats' && method === 'GET') {
      const DAYS = [1, 7, 30, 90, 365];
      const t = now();
      const since = DAYS.map(d => t - d * 86400000);
      const cases = col => since.map((v, i) => `SUM(CASE WHEN ${col} >= ${v} THEN 1 ELSE 0 END) AS p${i}`).join(', ');
      const [u, s, tr, act] = await DB.batch([
        DB.prepare(`SELECT COUNT(*) AS total, ${cases('created_at')} FROM users WHERE banned_at IS NULL`),
        DB.prepare(`SELECT COUNT(*) AS total, ${cases('created_at')} FROM songs WHERE deleted = 0`),
        DB.prepare(`SELECT COUNT(*) AS total, ${cases('at')} FROM trans`),
        // 期間内に曲かつなぎを投稿したユーザー（BAN中を除く）
        DB.prepare(`SELECT ${since.map((v, i) => `(SELECT COUNT(*) FROM (SELECT author AS a FROM trans WHERE at >= ${v} UNION SELECT created_by FROM songs WHERE deleted = 0 AND created_at >= ${v}) x
            WHERE x.a IN (SELECT id FROM users WHERE banned_at IS NULL)) AS p${i}`).join(', ')}`),
      ]);
      const row = r => (r.results && r.results[0]) || {};
      const pack = r => ({ total: Number(row(r).total) || 0, periods: DAYS.map((_, i) => Number(row(r)['p' + i]) || 0) });
      return { at: t, days: DAYS, users: pack(u), songs: pack(s), trans: pack(tr),
        active: { periods: DAYS.map((_, i) => Number(row(act)['p' + i]) || 0) } };
    }
    if (path === '/admin/ban' && method === 'POST') {
      const id = checkId(body.uid);
      if (id === uid) fail(400, 'self');
      const plan = await banPlan(DB, id);
      const t = now();
      await DB.batch([
        // つなぎを消す前に、各曲のつなぎ件数を減らしておく
        DB.prepare(`UPDATE songs SET trans_out = MAX(trans_out - (SELECT COUNT(*) FROM trans WHERE trans.from_id = songs.id AND trans.author = ?), 0), updated_at = ?
          WHERE id IN (SELECT from_id FROM trans WHERE author = ?)`).bind(id, t, id),
        DB.prepare('DELETE FROM stars WHERE trans_id IN (SELECT id FROM trans WHERE author = ?)').bind(id),
        DB.prepare('DELETE FROM hides WHERE trans_id IN (SELECT id FROM trans WHERE author = ?) OR uid = ?').bind(id, id),
        DB.prepare('DELETE FROM notifs WHERE trans_id IN (SELECT id FROM trans WHERE author = ?) OR uid = ? OR reporter = ?').bind(id, id, id),
        DB.prepare('DELETE FROM merges WHERE uid = ?').bind(id),
        DB.prepare('DELETE FROM trans WHERE author = ?').bind(id),
        // 他の人のつなぎで使われていない、この人が登録した曲を消す
        DB.prepare(`UPDATE songs SET deleted = 1, itunes_id = NULL, deezer_id = NULL, updated_at = ?
          WHERE created_by = ? AND deleted = 0 AND id NOT IN (SELECT from_id FROM trans UNION SELECT to_id FROM trans)`).bind(t, id),
        DB.prepare(`UPDATE songs SET bpm = '', bpm_by = ?, bpm_at = ?, updated_at = ? WHERE bpm_by = ? AND deleted = 0`).bind(uid, t, t, id),
        DB.prepare('DELETE FROM follows WHERE uid = ? OR target = ?').bind(id, id),
        DB.prepare('DELETE FROM stars WHERE uid = ?').bind(id),
        DB.prepare('UPDATE users SET banned_at = ?, banned_by = ? WHERE id = ?').bind(t, uid, id),
      ]);
      return { ok: true, plan };
    }
    if (path === '/admin/unban' && method === 'POST') {
      await DB.prepare('UPDATE users SET banned_at = NULL, banned_by = NULL WHERE id = ?').bind(checkId(body.uid)).run();
      return { ok: true };
    }
    // 旧データ（Firebase）の取り込み。何度実行しても同じデータは重複しない
    if (path === '/admin/import' && method === 'POST') {
      const st = [];
      for (const u of (body.users || []).slice(0, 2000)) {
        if (!ID_RE.test(u.id || '') || !str(u.name, 20)) continue;
        st.push(DB.prepare('INSERT OR IGNORE INTO users (id, name, color, x, photo, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(u.id, str(u.name, 20), str(u.color, 20) || COLORS[0], X_RE.test(str(u.x, 15)) ? str(u.x, 15) : '',
            PHOTO_RE.test(str(u.photo, 500)) ? str(u.photo, 500) : '', Number(u.createdAt) || now()));
      }
      for (const s of (body.songs || []).slice(0, 20000)) {
        if (!ID_RE.test(s.id || '') || !str(s.title, 200)) continue;
        const bpm = BPM_RE.test(str(s.bpm, 20)) ? str(s.bpm, 20) : '';
        st.push(DB.prepare(`INSERT OR IGNORE INTO songs (id, title, artist, bpm, bpm_by, created_by, created_at, itunes_id, deezer_id, artwork, trans_out, deleted, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`)
          .bind(s.id, str(s.title, 200), str(s.artist, 100) || '不明', bpm, bpm ? str(s.bpmBy, 64) || null : null, str(s.createdBy, 64) || uid,
            Number(s.createdAt) || now(), intOrNull(s.itunesId), intOrNull(s.deezerId), ART_RE.test(str(s.artwork, 400)) ? str(s.artwork, 400) : '', now()));
      }
      for (const t of (body.trans || []).slice(0, 50000)) {
        if (![t.id, t.from, t.to, t.author].every(v => ID_RE.test(v || ''))) continue;
        st.push(DB.prepare('INSERT OR IGNORE INTO trans (id, from_id, to_id, memo, rating, event, author, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(t.id, t.from, t.to, str(t.memo, 300), Math.min(5, Math.max(1, Math.round(Number(t.rating) || 3))), str(t.event, 100), t.author, Number(t.at) || now()));
      }
      st.push(DB.prepare('UPDATE songs SET trans_out = (SELECT COUNT(*) FROM trans WHERE trans.from_id = songs.id), updated_at = ?').bind(now() + 1));
      for (let i = 0; i < st.length; i += 400) await DB.batch(st.slice(i, i + 400));
      return { ok: true, statements: st.length };
    }
  }
  fail(404, 'not_found');
}

async function banPlan(DB, id) {
  const t = await DB.prepare('SELECT COUNT(*) AS n FROM trans WHERE author = ?').bind(id).first();
  const s = await DB.prepare(`SELECT COUNT(*) AS n FROM songs WHERE created_by = ? AND deleted = 0
    AND id NOT IN (SELECT from_id FROM trans WHERE author <> ? UNION SELECT to_id FROM trans WHERE author <> ?)`).bind(id, id, id).first();
  const b = await DB.prepare(`SELECT COUNT(*) AS n FROM songs WHERE bpm_by = ? AND deleted = 0 AND bpm <> ''`).bind(id).first();
  return { trans: t ? t.n : 0, songs: s ? s.n : 0, bpm: b ? b.n : 0 };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(request.url);
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors } });
    try {
      if (url.pathname === '/search' && request.method === 'GET') return reply(await search(url, ctx));
      if (url.pathname.startsWith('/api/')) return reply(await api(request, env, url));
      return reply({ ok: true, name: 'MixTree' });
    } catch (e) {
      if (e instanceof HttpError) return reply({ error: e.code }, e.status);
      console.error(e);
      return reply({ error: 'server_error' }, 500);
    }
  },
};
