// MixTree 用 曲検索の中継（Cloudflare Workers）
// 使い方: https://<このWorkerのURL>/search?term=曲名
// ・iPhone から iTunes に直接問い合わせると Apple Music に転送されてしまうため、ここを経由する
// ・iTunes が混雑（429など）で断ってきたら、少し待って再挑戦し、それでもだめなら Deezer の検索結果を返す
// ・返す形はどちらの場合も iTunes と同じ（results[].trackId / trackName / artistName / collectionName / artworkUrl100）
//   と、どちらから取ったかを示す source（"itunes" または "deezer"）

const ALLOWED_ORIGINS = [
  'https://katchannel4405.github.io',
];

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fromItunes(term) {
  const api = 'https://itunes.apple.com/search?' + new URLSearchParams({
    term, country: 'jp', media: 'music', entity: 'song', limit: '12', lang: 'ja_jp',
  });
  for (let i = 0; i < 3; i++) {
    const r = await fetch(api, { headers: { 'Accept': 'application/json' } });
    if (r.ok) {
      const d = await r.json();
      return { source: 'itunes', results: (d.results || []).map(x => ({ ...x, source: 'itunes' })) };
    }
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
  return {
    source: 'deezer',
    results: d.data.map(x => ({
      source: 'deezer',
      trackId: x.id,
      trackName: x.title,
      artistName: x.artist && x.artist.name || '',
      collectionName: x.album && x.album.title || '',
      artworkUrl100: x.album && (x.album.cover_medium || x.album.cover) || '',
    })),
  };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return json({ error: 'method' }, 405, cors);

    const url = new URL(request.url);
    if (url.pathname !== '/search') return json({ ok: true, usage: '/search?term=曲名' }, 200, cors);

    const term = (url.searchParams.get('term') || '').trim().slice(0, 100);
    if (!term) return json({ resultCount: 0, results: [] }, 400, cors);

    // 同じ検索語は1日キャッシュして、問い合わせ回数を減らす
    const cache = caches.default;
    const key = new Request('https://mixtree.cache/search?term=' + encodeURIComponent(term));
    const hit = await cache.match(key);
    if (hit) {
      const out = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    }

    const data = (await fromItunes(term)) || (await fromDeezer(term));
    if (!data) return json({ error: 'upstream' }, 502, cors);

    const body = JSON.stringify({ source: data.source, resultCount: data.results.length, results: data.results });
    const res = new Response(body, {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
    });
    if (data.results.length) ctx.waitUntil(cache.put(key, res.clone()));

    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
