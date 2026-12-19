'use strict';
/**
 * 제너리 홈페이지 뉴스 게시판 API
 * GET  /api/news?limit=50&offset=0  -> { ok, items, total, source:'db'|'seed' }
 * POST /api/news  (헤더 x-news-token: NEWS_ADMIN_TOKEN 필요)
 *      Body: { items:[{id,title,date,category,summary,tags,perspective,source,url}] }
 *      같은 url/id는 중복 저장하지 않고 누적한다.
 * DATABASE_URL 없으면 data/news.json 시드를 반환한다(로그인 전에도 게시판 동작).
 * DB 연결 후 첫 GET에서 시드 뉴스를 DB에 이관한다.
 */
let seed = { items: [] };
try { seed = require('../data/news.json'); } catch (_) {}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}
function norm(it) {
  return {
    id: String(it.id || ''), title: String(it.title || ''), date: it.date || null,
    category: String(it.category || ''), summary: String(it.summary || ''),
    tags: Array.isArray(it.tags) ? it.tags.map(String) : [],
    perspective: String(it.perspective || ''), source: String(it.source || ''),
    url: String(it.url || ''),
  };
}
async function ensureTable(sql) {
  await sql`CREATE TABLE IF NOT EXISTS news_posts (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, published_at TIMESTAMPTZ,
    category TEXT, summary TEXT, tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    perspective TEXT, source TEXT, url TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
}
async function insertItems(sql, items) {
  let inserted = 0;
  for (const raw of items) {
    const it = norm(raw);
    if (!it.title || !it.url) continue;
    if (!it.id) it.id = Buffer.from(it.url).toString('base64url').slice(0, 32);
    const rows = await sql`INSERT INTO news_posts
      (id,title,published_at,category,summary,tags,perspective,source,url)
      VALUES (${it.id},${it.title},${it.date},${it.category},${it.summary},
              ${JSON.stringify(it.tags)}::jsonb,${it.perspective},${it.source},${it.url})
      ON CONFLICT (url) DO NOTHING RETURNING id`;
    if (rows.length) inserted++;
  }
  return inserted;
}
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) return JSON.parse(req.body);
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}
module.exports = async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET') {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    if (!process.env.DATABASE_URL) {
      const items = (seed.items || []).map(norm);
      return sendJson(res, 200, { ok: true, source: 'seed', total: items.length, items: items.slice(offset, offset + limit) });
    }
    try {
      const { neon } = require('@neondatabase/serverless');
      const sql = neon(process.env.DATABASE_URL);
      await ensureTable(sql);
      await insertItems(sql, seed.items || []); // 기존 뉴스 이관(중복 제외)
      const rows = await sql`SELECT id,title,published_at AS date,category,summary,tags,perspective,source,url
        FROM news_posts ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT ${limit} OFFSET ${offset}`;
      const cnt = await sql`SELECT count(*)::int AS total FROM news_posts`;
      return sendJson(res, 200, { ok: true, source: 'db', total: cnt[0].total, items: rows.map(norm) });
    } catch (err) {
      console.error('news: db read failed:', String(err.code || err.name || 'error'));
      const items = (seed.items || []).map(norm);
      return sendJson(res, 200, { ok: true, source: 'seed-fallback', total: items.length, items: items.slice(offset, offset + limit) });
    }
  }
  if (req.method === 'POST') {
    if (!process.env.DATABASE_URL) return sendJson(res, 503, { ok: false, message: 'DATABASE_URL 미설정' });
    if (!process.env.NEWS_ADMIN_TOKEN) return sendJson(res, 503, { ok: false, message: 'NEWS_ADMIN_TOKEN 미설정' });
    if (req.headers['x-news-token'] !== process.env.NEWS_ADMIN_TOKEN)
      return sendJson(res, 401, { ok: false, message: '인증 실패' });
    try {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [body];
      const { neon } = require('@neondatabase/serverless');
      const sql = neon(process.env.DATABASE_URL);
      await ensureTable(sql);
      const inserted = await insertItems(sql, items);
      return sendJson(res, 200, { ok: true, inserted, received: items.length });
    } catch (err) {
      console.error('news: db write failed:', String(err.code || err.name || 'error'));
      return sendJson(res, 500, { ok: false, message: '저장 실패' });
    }
  }
  return sendJson(res, 405, { ok: false, message: 'GET/POST만 지원합니다.' });
};
