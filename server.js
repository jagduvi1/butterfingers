'use strict';
/*
 * The server of Butterfingers. It connects a member's Cellarion account and hands their
 * bottles to the game in public/. No dependencies: Node.js 22 or later runs it as it is.
 *
 * It keeps nothing about anybody. The two keys that Cellarion gives for a member go into
 * a cookie in that member's own browser, sealed so that only this server can read them.
 *
 *   GET  /connect      to Cellarion, where the member says yes or no
 *   GET  /callback     back from there, with a code that is traded for the keys
 *   GET  /api/bottles  the member's bottles, as the game wants them
 *   GET  /picture/…    the public picture of a wine
 *   POST /disconnect   ends the connection at Cellarion and forgets the keys
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 8080;
const CELLARION = (process.env.CELLARION_URL || 'https://cellarion.app').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const { CLIENT_ID, CLIENT_SECRET, COOKIE_SECRET } = process.env;

// Without a client id the game runs with its made-up bottles alone.
const canConnect = Boolean(CLIENT_ID);
if (canConnect && !(CLIENT_SECRET && COOKIE_SECRET?.length >= 32)) {
  console.error('CLIENT_ID is set, so CLIENT_SECRET and a COOKIE_SECRET of at least 32 characters are needed too.');
  process.exit(1);
}

const RIGHTS = 'identity cellar_read cellar_details'; // The last one is optional: it brings the prices.
const RETURN_ADDRESS = `${PUBLIC_URL}/callback`;
const SECURE = PUBLIC_URL.startsWith('https://');
const MOST_BOTTLES = 500; // More than enough for the game, and a short answer for a phone.
const DEAREST = 20; // Of those, this many are the dearest: the cat wants a good one for last.

/* ---------- Cookies only this server can read ---------- */

const TRY = { name: 'bf_try', seconds: 10 * 60 }; // while the member is at Cellarion
const KEYS = { name: 'bf_keys', seconds: 180 * 24 * 60 * 60 };
const cookieKey = canConnect ? crypto.createHash('sha256').update(COOKIE_SECRET).digest() : null;

/** The cookie's name is sealed in with it, so that one cannot be used as the other. */
function seal({ name }, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cookieKey, iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** What was sealed, or null for a cookie that is missing, changed or from before a new secret. */
function open(req, { name }) {
  const found = (req.headers.cookie || '').split(/; */).find((one) => one.startsWith(`${name}=`));
  if (!found || !canConnect) return null;
  try {
    const raw = Buffer.from(found.slice(name.length + 1), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', cookieKey, raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(name)).setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

const cookie = ({ name }, value, seconds) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${SECURE ? '; Secure' : ''}`;
const keep = (which, value) => cookie(which, seal(which, value), which.seconds);
const forget = (which) => cookie(which, '', 0);

/* ---------- Cellarion ---------- */

/** A call to one of the two OAuth addresses that ask who the add-on is. Returns { status, body }. */
async function oauth(address, fields) {
  const answer = await fetch(`${CELLARION}/api/mcp/oauth/${address}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}` },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: answer.status, body: await answer.json().catch(() => ({})) };
}

const keysOf = ({ access_token: access, refresh_token: refresh }) => ({ access, refresh });

// A refresh token is good for one refresh, so two requests that arrive together share one.
const refreshing = new Map();
function refreshOnce(token) {
  if (!refreshing.has(token)) {
    const answer = oauth('token', { grant_type: 'refresh_token', refresh_token: token });
    refreshing.set(token, answer);
    answer.catch(() => {}).finally(() => setTimeout(() => refreshing.delete(token), 10_000).unref());
  }
  return refreshing.get(token);
}

const PICTURE = /^\/api\/uploads\/thumbs\/((?:processed|originals)\/[A-Za-z0-9_-]+\.(?:png|jpe?g|webp)\.webp)$/;

/** The bottles as the game wants them: public/game.js says how. What it does not need stays here. */
function forTheGame({ wines, bottles }) {
  const inCellar = bottles.filter((bottle) => bottle.status === 'active').map((bottle) => {
    const wine = wines[bottle.wine] || bottle.pending || {};
    const picture = PICTURE.exec(bottle.image || wine.image || '');
    return {
      producer: wine.producer || '',
      name: wine.name || '',
      vintage: /^\d{4}$/.test(bottle.vintage) ? bottle.vintage : null,
      type: wine.type || null,
      // Only there when the member allowed cellar_details.
      price: bottle.price > 0 ? bottle.price : null,
      currency: bottle.currency || null,
      picture: picture ? `/picture/${picture[1]}` : null,
    };
  }).filter((bottle) => bottle.producer || bottle.name);

  if (inCellar.length <= MOST_BOTTLES) return { total: inCellar.length, bottles: inCellar };
  const byPrice = [...inCellar].sort((a, b) => (b.price || 0) - (a.price || 0));
  const rest = byPrice.slice(DEAREST);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return { total: inCellar.length, bottles: [...byPrice.slice(0, DEAREST), ...rest].slice(0, MOST_BOTTLES) };
}

/* ---------- Answers ---------- */

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function send(res, status, body = '', headers = {}) {
  res.writeHead(status, { ...HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const json = (res, status, body, headers) => send(res, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
const go = (res, address, cookies = []) => send(res, 303, '', { Location: address, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });

function connect(req, res) {
  if (!canConnect) return go(res, '/');
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const question = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: RETURN_ADDRESS,
    scope: RIGHTS,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return go(res, `${CELLARION}/api/mcp/oauth/authorize?${question}`, [keep(TRY, { state, verifier })]);
}

async function callback(req, res, url) {
  const started = open(req, TRY);
  const code = url.searchParams.get('code');
  // An answer to a question this browser did not ask is somebody else's: leave it.
  if (!started || url.searchParams.get('state') !== started.state) return go(res, '/?connect=failed', [forget(TRY)]);
  if (!code) return go(res, url.searchParams.get('error') === 'access_denied' ? '/' : '/?connect=failed', [forget(TRY)]);
  const { status, body } = await oauth('token', { grant_type: 'authorization_code', code, code_verifier: started.verifier, redirect_uri: RETURN_ADDRESS });
  if (status !== 200) return go(res, '/?connect=failed', [forget(TRY)]);
  // Without the cellar there is nothing to play with, and no reason to hold on to the keys.
  if (!String(body.scope).split(' ').includes('cellar_read')) {
    await oauth('revoke', { token: body.refresh_token });
    return go(res, '/?connect=failed', [forget(TRY)]);
  }
  return go(res, '/', [forget(TRY), keep(KEYS, keysOf(body))]);
}

async function bottles(req, res, url) {
  const keys = open(req, KEYS);
  if (!keys) return json(res, 401, { code: 'not_connected', canConnect });

  const answer = await fetch(`${CELLARION}/api/add-ons/inventory`, {
    headers: { Authorization: `Bearer ${keys.access}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (answer.ok) return json(res, 200, forTheGame(await answer.json()));

  if (answer.status === 401 && !url.searchParams.has('refreshed')) {
    const { status, body } = await refreshOnce(keys.refresh);
    // The browser gets the new keys before anybody uses them, and then asks again. Were
    // they used here and this answer lost on its way, the old ones would end the connection.
    if (status === 200) return go(res, '/api/bottles?refreshed=1', [keep(KEYS, keysOf(body))]);
    if (body.error === 'invalid_grant') return json(res, 401, { code: 'not_connected', canConnect }, { 'Set-Cookie': forget(KEYS) });
  }
  // A right the game cannot do without is gone. Only the member can give it back, by connecting again.
  const { code } = await answer.json().catch(() => ({}));
  if (code === 'addon_right_missing') return json(res, 401, { code: 'not_connected', canConnect }, { 'Set-Cookie': forget(KEYS) });
  return json(res, 502, { code: 'cellarion_unavailable', canConnect });
}

async function disconnect(req, res) {
  // Only from our own page: another site must not be able to end the connection.
  if (req.headers['sec-fetch-site'] !== 'same-origin' && req.headers.origin !== PUBLIC_URL) return json(res, 403, { code: 'wrong_origin' });
  const keys = open(req, KEYS);
  if (keys) {
    const { status } = await oauth('revoke', { token: keys.refresh });
    if (status !== 200) return json(res, 502, { code: 'cellarion_unavailable' });
  }
  return json(res, 200, { disconnected: true }, { 'Set-Cookie': forget(KEYS) });
}

/** Cellarion's public picture of a wine, through here: then the page loads nothing from anywhere else. */
async function picture(req, res, url) {
  const address = `/api/uploads/thumbs/${url.pathname.slice('/picture/'.length)}`;
  if (!PICTURE.test(address)) return send(res, 404);
  const answer = await fetch(`${CELLARION}${address}`, { signal: AbortSignal.timeout(15_000) });
  if (!answer.ok || answer.headers.get('content-type') !== 'image/webp') return send(res, 404);
  return send(res, 200, Buffer.from(await answer.arrayBuffer()), { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400' });
}

/* ---------- The files of the game ---------- */

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const FOLDER = path.join(__dirname, 'public');
// Read once at the start, so an address can only ever name one of these files.
const files = new Map(fs.readdirSync(FOLDER).map((name) => {
  const body = fs.readFileSync(path.join(FOLDER, name));
  return [`/${name}`, { body, type: TYPES[path.extname(name)] || 'application/octet-stream', tag: `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` }];
}));
files.set('/', files.get('/index.html'));
files.set('/privacy', files.get('/privacy.html'));

function file(req, res, url) {
  const found = files.get(url.pathname);
  if (!found) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  const headers = { 'Cache-Control': 'no-cache', ETag: found.tag };
  if (req.headers['if-none-match'] === found.tag) return send(res, 304, '', headers);
  return send(res, 200, found.body, { ...headers, 'Content-Type': found.type });
}

const ROUTES = { 'GET /connect': connect, 'GET /callback': callback, 'GET /api/bottles': bottles, 'POST /disconnect': disconnect };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = ROUTES[`${method} ${url.pathname}`];
    if (route) await route(req, res, url);
    else if (method !== 'GET') send(res, 405, '', { Allow: 'GET' });
    else if (url.pathname.startsWith('/picture/')) await picture(req, res, url);
    else file(req, res, url);
  } catch (error) {
    // The address is left out: the one of /callback has a code in it.
    console.error(`${req.method} failed: ${error.name}: ${error.message}`);
    if (!res.headersSent) json(res, 502, { code: 'cellarion_unavailable', canConnect });
    else res.end();
  }
});
server.listen(PORT, () => console.log(`Butterfingers is on ${PUBLIC_URL}${canConnect ? `, connected to ${CELLARION}` : ', with made-up bottles only'}`));
