// src/index.js — Baiscopes.lk scraper API
//   /api/search?q=&page=  → search results
//   /api/info?url=|id=    → movie / TV metadata + resolved download links
const BASE = 'https://baiscopes.lk';
const BS_URL = /^https?:\/\/(?:[a-z0-9-]+\.)*baiscopes\.lk\//i;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
  });

const decode = (s) =>
  String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const clean = (s) => {
  if (s == null) return null;
  const t = decode(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  return t || null;
};

const first = (html, re) => {
  const m = html.match(re);
  return m ? m[1] : null;
};

const abs = (p) =>
  p ? (p.startsWith('http') ? p : BASE + (p.startsWith('/') ? p : `/${p}`)) : null;

const stripSuffix = (t) =>
  t
    ? t
        .replace(/\s*\|\s*ඔන්ලයින් බලන්න\s*$/u, '')
        .replace(/\s*Watch Online Free\s*/i, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
    : null;

async function getPage(path, cacheTtl = 300) {
  const res = await fetch(`${BASE}${path}`, {
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
      referer: `${BASE}/`,
    },
    cf: { cacheTtl, cacheEverything: true },
  });

  if (!res.ok) throw new Error(`upstream ${res.status}`);
  return res.text();
}

async function resolveTarget(rawUrl, rawId) {
  let target = (rawUrl || '').trim();

  if (!target && /^\d+$/.test((rawId || '').trim())) {
    target = `${BASE}/?p=${rawId.trim()}`;
  }
  if (!BS_URL.test(target)) {
    throw Object.assign(new Error('valid baiscopes.lk url or numeric id required'), { status: 400 });
  }

  const u = new URL(target);
  const html = await getPage(u.pathname + u.search);

  if (!/postid-\d+/.test(html) && !/class=["']dtsingle["']/.test(html)) {
    throw new Error('not a movie or tv page');
  }

  return { target, html };
}

// ══════════════ search ══════════════
const CARD = /<div class="result-item">([\s\S]*?)<\/article><\/div>/g;

async function search(q, page) {
  const path = page > 1
    ? `/page/${page}/?s=${encodeURIComponent(q)}`
    : `/?s=${encodeURIComponent(q)}`;

  const html = await getPage(path);

  const totalPages = Number(first(html, /<span>Page \d+ of (\d+)<\/span>/)) || 1;
  const results = [];

  for (const m of html.matchAll(CARD)) {
    const card = m[1];

    const link = card.match(
      /<div class="thumbnail[^"]*">\s*<a href="([^"]+)">\s*<img src="([^"]+)" alt="([^"]*)"/,
    );
    if (!link) continue;

    results.push({
      title: clean(link[3]),
      cleanTitle: stripSuffix(clean(link[3])),
      url: link[1],
      thumb: link[2],
      type: /\/tvshows\//.test(link[1]) ? 'tv' : 'movie',
      imdb: Number(first(card, /class="rating">IMDb ([\d.]+)</)) || null,
      year: Number(first(card, /class="year">(\d{4})</)) || null,
      countries: [...new Set([...card.matchAll(/flags\/([a-z]{2})\.png/g)].map((x) => x[1]))],
      snippet: clean(first(card, /<div class="contenido">\s*<p>([\s\S]*?)<\/p>/)),
    });
  }

  return { totalPages, results };
}

// ══════════════ people / seasons ══════════════
function people(html, kind) {
  const out = [];

  for (const part of html.split(/<div class=["']person["']/).slice(1)) {
    if (!new RegExp(`itemprop=["']${kind}["']`).test(part)) continue;

    const cut = part.indexOf('</div></div></div>');
    const chunk = cut >= 0 ? part.slice(0, cut) : part;

    const name = clean(first(chunk, /itemprop=["']name["'][^>]*content=["']([^"']*)["']/));
    if (!name) continue;

    out.push({
      name,
      character: clean(first(chunk, /class=["']caracter["']>([\s\S]*?)<\/div>/)),
      url: abs(first(chunk, /href=["']([^"']+)["']/)),
    });
  }

  return out;
}

function seasons(html) {
  const out = [];

  for (const part of html.split(/<div class=["']se-c["']/).slice(1)) {
    const eps = [];

    for (const m of part.matchAll(
      /<div class=["']episodiotitle["']>\s*<a href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/g,
    )) {
      eps.push({ title: clean(m[2]), url: abs(m[1]) });
    }

    const num =
      Number(first(part, /<div class=["']numerando["']>\s*\d+x(\d+)/)) ||
      Number(first(part, /<span class=["']se-o["']>(\d+)</)) ||
      Number(first(part, /<div class=["']se-q["']>[\s\S]*?<span[^>]*>(\d+)</)) ||
      out.length + 1;

    if (eps.length) out.push({ season: num, episodes: eps });
  }

  return out;
}

// ══════════════ links ══════════════
const LINK_PAGE = /^https?:\/\/baiscopes\.lk\/links\/[a-z0-9]+\/?$/i;

function section(html, id) {
  const at = html.search(new RegExp(`<div[^>]*id=['"]${id}['"]`, 'i'));
  if (at < 0) return '';

  const rest = html.slice(at + 12);
  const next = rest.search(/<div[^>]*id=['"](?:download|telegram|subtitle|videos)['"]/i);

  return next >= 0 ? rest.slice(0, next + 12) : rest.slice(0, 40000);
}

function links(html) {
  const out = [];

  for (const [id, type] of [
    ['download', 'download'],
    ['telegram', 'telegram'],
    ['subtitle', 'subtitle'],
    ['videos', 'watch'],
  ]) {
    const block = section(html, id);

    for (const m of block.matchAll(/<tr[^>]*id=["']link-(\d+)["'][\s\S]*?<\/tr>/gi)) {
      const row = m[0];
      const href = first(row, /href=["']([^"']+)["']/);
      if (!href) continue;

      out.push({
        id: m[1],
        type,
        host: first(row, /favicons\?domain=([^'"]+)/),
        quality: clean(first(row, /class=["']quality["']>([\s\S]*?)</)),
        size: clean(first(row, />(\d+(?:[.,]\d+)?\s*(?:GB|MB|KB))</i)),
        clicks: Number(first(row, /<td[^>]*>\s*(\d{1,7})\s*<\/td>/)) || null,
        url: decode(href),
      });
    }
  }

  return out;
}

async function resolveLink(linkUrl) {
  const u = new URL(linkUrl);
  const html = await getPage(u.pathname + u.search, 60);

  const target =
    first(html, /<a[^>]*id=["']link["'][^>]*href=["']([^"']+)["']/i) ||
    first(html, /<a[^>]*href=["']([^"']+)["'][^>]*id=["']link["']/i) ||
    first(html, /<a[^>]*class=["']btn["'][^>]*href=["']([^"']+)["']/i);

  if (!target) throw new Error('target link not found on interstitial');

  const out = decode(target).trim();
  if (/baiscopes\.lk\/links\//i.test(out)) throw new Error('interstitial loop');

  return out;
}

// ══════════════ info ══════════════
function parseInfo(html, url) {
  const desc = (() => {
    const at = html.search(/itemprop=["']description["']/);
    if (at < 0) return null;

    const block = html.slice(at, at + 30000);
    const ps = [...block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
      .map((m) => clean(m[1]))
      .filter((t) => t && t.length > 60 && !/Baiscopes\.lk/i.test(t));

    return ps.sort((a, b) => b.length - a.length)[0] || null;
  })();

  const genresBlock = first(html, /<div class=["']sgeneros["']>([\s\S]*?)<\/div>/);

  return {
    id: Number(first(html, /postid-(\d+)/)) || null,
    url,
    kind: /\/tvshows\//.test(url) ? 'tv' : 'movie',
    title: clean(first(html, /<h1[^>]*>([\s\S]*?)<\/h1>/)),
    originalTitle: clean(first(html, /Original title<\/b>\s*<span[^>]*>([\s\S]*?)<\/span>/)),
    year: Number(first(html, /<h1[^>]*>[\s\S]*?\((\d{4})\)/)) || null,
    tagline: clean(first(html, /class=["']tagline["']>([\s\S]*?)<\/span>/)),
    released: clean(first(html, /itemprop=["']dateCreated["'][^>]*>([\s\S]*?)</)),
    country: clean(first(html, /class=["']country["']>([\s\S]*?)</)),
    runtime: clean(first(html, /class=["']runtime["'][^>]*>([\s\S]*?)</)),
    certification: clean(first(html, /class=["'][^"']*rated["']>([\s\S]*?)</)),
    rating: Number(first(html, /itemprop=["']ratingValue["'][^>]*>([\d.]+)</)) || null,
    votes: Number(first(html, /itemprop=["']ratingCount["'][^>]*>(\d+)</)) || null,
    imdb: {
      rating: Number(first(html, /id=["']repimdb["']>\s*<strong>([\d.]+)</)) || null,
      votes:
        Number(String(first(html, /id=["']repimdb["']>[\s\S]*?([\d,]+) votes/) || '').replace(/,/g, '')) ||
        null,
    },
    tmdb: {
      rating: Number(first(html, /TMDb Rating<\/b>\s*<span[^>]*><strong>([\d.]+)</)) || null,
      votes:
        Number(String(first(html, /TMDb Rating<\/b>[\s\S]*?([\d,]+) votes/) || '').replace(/,/g, '')) ||
        null,
    },
    genres: genresBlock
      ? [...genresBlock.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)].map((m) => clean(m[1])).filter(Boolean)
      : [],
    poster: abs(first(html, /class=["']poster["']>\s*<img[^>]*src=["']([^"']+)["']/)),
    backdrop: abs(first(html, /#dt_contenedor\{background-image:url\(([^)]+)\)/)),
    gallery: [
      ...new Set(
        [...html.matchAll(/<div class=["']g-item["']>\s*<a href=["']([^"']+)["']/g)].map((m) => m[1]),
      ),
    ],
    director: people(html, 'director'),
    cast: people(html, 'actor'),
    players: [
      ...html.matchAll(
        /<li id=["']player-option-([a-z0-9]+)["'][^>]*>[\s\S]*?<span class=["']title["']>([\s\S]*?)<\/span>/gi,
      ),
    ].map((m) => ({ nume: m[1], label: clean(m[2]) })),
    views: Number(String(first(html, /data-text=["']([\d,]+) Views["']/) || '').replace(/,/g, '')) || null,
    tmdbId: Number(first(html, /themoviedb\.org\/movie\/(\d+)/)) || null,
    imdbId: first(html, /imdb\.com\/title\/(tt\d+)/),
    synopsis: desc,
    seasons: seasons(html),
  };
}

async function withFiles(list) {
  const resolved = await Promise.allSettled(
    list.map(async (l) => {
      if (!LINK_PAGE.test(l.url)) return { ...l, file: l.url };

      try {
        return { ...l, file: await resolveLink(l.url) };
      } catch (e) {
        return { ...l, file: null, error: e.message };
      }
    }),
  );

  return resolved.map((r) => (r.status === 'fulfilled' ? r.value : null)).filter(Boolean);
}

// ══════════════ router ══════════════
export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method !== 'GET') {
      return json({ ok: false, error: 'GET only' }, 405);
    }

    try {
      if (url.pathname === '/') {
        return json({
          ok: true,
          endpoints: {
            search: '/api/search?q=<term>&page=1',
            info: '/api/info?url=<baiscopes url>  |  /api/info?id=<post id>',
          },
        });
      }

      // ── search ──────────────────────────────────────────────
      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        const page = Math.max(1, Math.min(500, Number(url.searchParams.get('page')) || 1));

        if (!q) return json({ ok: false, error: 'q required' }, 400);
        if (q.length > 100) return json({ ok: false, error: 'q too long' }, 400);

        const { totalPages, results } = await search(q, page);
        if (!results.length) return json({ ok: false, query: q, page, count: 0 }, 404);

        return json({
          ok: true,
          query: q,
          page,
          totalPages,
          count: results.length,
          next: page < totalPages ? `/api/search?q=${encodeURIComponent(q)}&page=${page + 1}` : null,
          prev: page > 1 ? `/api/search?q=${encodeURIComponent(q)}&page=${page - 1}` : null,
          results,
        });
      }

      // ── info ────────────────────────────────────────────────
      if (url.pathname === '/api/info') {
        const { target, html } = await resolveTarget(
          url.searchParams.get('url'),
          url.searchParams.get('id'),
        );

        const data = parseInfo(html, target);
        if (!data.title) throw new Error('title not found');

        const raw = links(html);
        data.links = raw.length ? await withFiles(raw) : [];
        data.hasLinks = data.links.some((l) => l.file);

        return json({ ok: true, ...data });
      }

      return json({ ok: false, error: 'not found' }, 404);
    } catch (err) {
      return json({ ok: false, error: err.message }, err.status || 502);
    }
  },
};
