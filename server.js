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
 *   POST /disconnect   ends this browser's connection at Cellarion and forgets the keys
 *
 * What a visitor can make it ask Cellarion has limits of its own: see "Limits of its own".
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 8080;
const CELLARION = (process.env.CELLARION_URL || 'https://cellarion.app').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const { CLIENT_ID, CLIENT_SECRET, COOKIE_SECRET } = process.env;
// The header in which a proxy of your own writes the visitor's address, if there is one.
const ADDRESS_HEADER = (process.env.ADDRESS_HEADER || '').toLowerCase();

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
const MOST_CELLAR_BYTES = 6 * 1024 * 1024; // A cellar of some thousand bottles. A longer answer is not read.
const MOST_PICTURE_BYTES = 2 * 1024 * 1024;
const QUARTER = 15 * 60 * 1000;

/* ---------- Cookies only this server can read ---------- */

// With `__Host-` a browser takes the cookie from this host alone, over https: a page on a
// neighbouring host cannot put one of its own in its place.
const named = (name) => (SECURE ? `__Host-${name}` : name);
const TRY = { name: named('bf_try'), seconds: 10 * 60 }; // while the member is at Cellarion
const KEYS = { name: named('bf_keys'), seconds: 180 * 24 * 60 * 60 };
const cookieKey = canConnect ? crypto.createHash('sha256').update(COOKIE_SECRET).digest() : null;

/** The cookie's name and the time are sealed in with it, so that one cannot be used as the other, or after its time. */
function seal({ name }, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cookieKey, iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(JSON.stringify({ value, at: Date.now() }), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** What a cookie of this name holds, or null for one that is missing, changed or from before a new secret. */
function unseal(req, name) {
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

/** What was sealed, or null: also for a cookie that is older than it may be. */
function open(req, { name, seconds }) {
  const sealed = unseal(req, name);
  return sealed && Number.isFinite(sealed.at) && Date.now() - sealed.at <= seconds * 1000 ? sealed.value : null;
}

const cookie = (name, value, seconds) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${SECURE ? '; Secure' : ''}`;
const keep = (which, value) => cookie(which.name, seal(which, value), which.seconds);
const forget = (which) => cookie(which.name, '', 0);

// TODO: take this out after 2027-06-30. Until 2026-12-30 the cookie was named bf_keys and
// held the two keys with no time; the last of those ends 180 days later.
const OLD_KEYS = 'bf_keys';
function openOldKeys(req) {
  const sealed = unseal(req, OLD_KEYS);
  return sealed && typeof sealed.access === 'string' && typeof sealed.refresh === 'string' ? { access: sealed.access, refresh: sealed.refresh } : null;
}
const forgetOldKeys = () => (KEYS.name === OLD_KEYS ? [] : [cookie(OLD_KEYS, '', 0)]);

const keysIn = (req) => open(req, KEYS) || openOldKeys(req);
const keepKeys = (keys) => [keep(KEYS, keys), ...forgetOldKeys()];
const forgetKeys = () => [forget(KEYS), ...forgetOldKeys()];

/* ---------- Limits of its own ---------- */

// Cellarion counts what an add-on asks for each member where it knows the member, and by
// the address of the add-on's server where it does not: at sign-in, and for a key it does
// not know. All players come from this server's one address. So what a visitor can make
// this server ask has a limit here, for a quarter of an hour, and so have all visitors
// together at sign-in. Without them one visitor could use up what all players share.
const MOST = { signIn: 10, signInOfAll: 300, bottles: 60, pictures: 2000, counters: 50000 };
const counted = new Map(); // what and whose → { from, count }

function within(what, whose, most) {
  const now = Date.now();
  const key = `${what} ${whose}`;
  let counter = counted.get(key);
  if (!counter || now - counter.from >= QUARTER) {
    // Full of counters that are still running: nobody new is let in until some have ended.
    if (!counter && counted.size >= MOST.counters) return false;
    counter = { from: now, count: 0 };
    counted.set(key, counter);
  }
  counter.count += 1;
  return counter.count <= most;
}

/**
 * Whose request it is. Set ADDRESS_HEADER only behind a proxy of your own that writes the
 * header itself (Cloudflare: cf-connecting-ip). Where visitors reach this server
 * directly they would write it themselves, and each request would be a new visitor.
 */
function visitor(req) {
  const address = String((ADDRESS_HEADER && req.headers[ADDRESS_HEADER]) || req.socket.remoteAddress || '').split(',')[0].trim();
  // One home has a whole block of IPv6 addresses: the block is the visitor.
  return address.includes(':') && !address.includes('.') ? address.split(':').slice(0, 4).join(':') : address;
}

/** A call to Cellarion's sign-in for this visitor: within their own allowance, and within that of all. */
const maySignIn = (req) => within('sign-in', visitor(req), MOST.signIn) && within('sign-in', 'all', MOST.signInOfAll);

// A code is traded once: the answer to a question that was answered already is a copy.
const traded = new Map(); // the state of a question → when its code was traded
// Keys that Cellarion has refused for good. Asking again with them changes nothing.
const ended = new Map(); // the fingerprint of an access key → when it was refused
const fingerprint = (key) => crypto.createHash('sha256').update(key).digest('base64url');
const hasEnded = (keys) => Date.now() - (ended.get(fingerprint(keys.access)) ?? -Infinity) < QUARTER;

setInterval(() => {
  const now = Date.now();
  for (const [key, counter] of counted) if (now - counter.from >= QUARTER) counted.delete(key);
  for (const [state, at] of traded) if (now - at >= TRY.seconds * 1000) traded.delete(state);
  for (const [key, at] of ended) if (now - at >= QUARTER) ended.delete(key);
}, 60_000).unref();

/* ---------- Cellarion ---------- */

/** A call to one of the two OAuth addresses that ask who the add-on is. Returns { status, body }. */
async function oauth(address, fields) {
  const answer = await fetch(`${CELLARION}/api/mcp/oauth/${address}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}` },
    body: new URLSearchParams(fields),
    redirect: 'error', // the secret goes to Cellarion and nowhere else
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

/** The body of an answer, or null when it is longer than `most` bytes: the rest is not read then. */
async function bodyUpTo(answer, most) {
  if (!answer.body) return Buffer.alloc(0);
  const parts = [];
  let size = 0;
  for await (const part of answer.body) {
    size += part.length;
    if (size > most) return null; // leaving the loop ends the download
    parts.push(part);
  }
  return Buffer.concat(parts);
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

// Cellarion's answer has a tag that changes when the cellar does. The browser gets it and
// sends it back, and a cellar that is as it was costs Cellarion and the member nothing.
// The tag the browser sees also says which server.js made the list: a new one makes it again.
const MADE_BY = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('base64url').slice(0, 8);
const tagFor = (theirs) => `W/"${MADE_BY}.${Buffer.from(theirs).toString('base64url')}"`;
const theirTag = (ours) => {
  const [, made, theirs] = /^W\/"([\w-]{8})\.([\w-]{1,300})"$/.exec(ours || '') || [];
  return made === MADE_BY ? Buffer.from(theirs, 'base64url').toString() : null;
};

/**
 * One read of a member's cellar. Returns { status } as Cellarion answered, and with 200
 * { cellar, tag }, or { tooLarge: true } for a cellar that is not read to its end; with
 * another status { code } when Cellarion gave one.
 */
async function readCellar(access, tag) {
  const answer = await fetch(`${CELLARION}/api/add-ons/inventory`, {
    headers: { Authorization: `Bearer ${access}`, ...(tag ? { 'If-None-Match': tag } : {}) },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (answer.status === 304) return { status: 304 };
  const body = await bodyUpTo(answer, MOST_CELLAR_BYTES);
  if (!answer.ok) {
    let code = null;
    try { code = JSON.parse(body.toString('utf8')).code; } catch { /* no reason given */ }
    return { status: answer.status, code };
  }
  if (!body) return { status: 200, tooLarge: true };
  const cellar = forTheGame(JSON.parse(body.toString('utf8')));
  // Of a larger cellar the game gets another handful each time: nothing to keep.
  return { status: 200, cellar, tag: cellar.total <= MOST_BOTTLES ? answer.headers.get('etag') : null };
}

// A cellar is read once at a time for a key, and few are read at once: each is held in
// memory while it is cut down to what the game needs.
const MOST_READS = 2;
const reading = new Map();
function readOnce(access, tag) {
  const which = `${access} ${tag || ''}`;
  if (reading.has(which)) return reading.get(which);
  if (reading.size >= MOST_READS) return Promise.resolve({ status: 503 });
  const read = readCellar(access, tag).finally(() => reading.delete(which));
  reading.set(which, read);
  return read;
}

/* ---------- Answers ---------- */

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  ...(SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};

function send(res, status, body = '', headers = {}) {
  res.writeHead(status, { ...HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const json = (res, status, body, headers) => send(res, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
const go = (res, address, cookies = []) => send(res, 303, '', { Location: address, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });

const notConnected = (res, cookies) => json(res, 401, { code: 'not_connected', canConnect }, cookies ? { 'Set-Cookie': cookies } : {});
const slowDown = (res) => json(res, 429, { code: 'slow_down', canConnect }, { 'Retry-After': '300' });
const unavailable = (res) => json(res, 502, { code: 'cellarion_unavailable', canConnect });
/** These keys are refused for good: the browser forgets them, and the next ones to ask with them are told at once. */
function over(res, keys) {
  ended.set(fingerprint(keys.access), Date.now());
  return notConnected(res, forgetKeys());
}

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
  // The browser forgets the question now, but whoever kept a copy could send its answer
  // again and again, and each time this server would ask Cellarion.
  if (traded.has(started.state) || !maySignIn(req)) return go(res, '/?connect=failed', [forget(TRY)]);
  traded.set(started.state, Date.now());
  const { status, body } = await oauth('token', { grant_type: 'authorization_code', code, code_verifier: started.verifier, redirect_uri: RETURN_ADDRESS });
  if (status !== 200) return go(res, '/?connect=failed', [forget(TRY)]);
  // Without the cellar there is nothing to play with, and no reason to hold on to the keys.
  if (!String(body.scope).split(' ').includes('cellar_read')) {
    await oauth('revoke', { token: body.refresh_token });
    return go(res, '/?connect=failed', [forget(TRY)]);
  }
  return go(res, '/', [forget(TRY), ...keepKeys(keysOf(body))]);
}

async function bottles(req, res, url) {
  const keys = keysIn(req);
  if (!keys) return notConnected(res);
  if (!within('bottles', visitor(req), MOST.bottles)) return slowDown(res);
  if (hasEnded(keys)) return notConnected(res, forgetKeys());

  const asked = req.headers['if-none-match'];
  const read = await readOnce(keys.access, theirTag(asked));
  // A cookie of the kind of before is traded for one of today.
  const cookies = open(req, KEYS) ? {} : { 'Set-Cookie': keepKeys(keys) };
  // In the browser's own store and nowhere on the way, and asked about each time.
  const theirs = { 'Cache-Control': 'private, no-cache', ...cookies };
  if (read.status === 304) return send(res, 304, '', { ...theirs, ETag: asked });
  if (read.status === 200 && read.tooLarge) return json(res, 502, { code: 'cellar_too_large', canConnect }, cookies);
  if (read.status === 200) return json(res, 200, read.cellar, { ...theirs, ...(read.tag ? { ETag: tagFor(read.tag) } : {}) });
  if (read.status === 503) return json(res, 503, { code: 'busy', canConnect }, { 'Retry-After': '2' });

  if (read.status === 401 && !url.searchParams.has('refreshed')) {
    if (!maySignIn(req)) return slowDown(res);
    const { status, body } = await refreshOnce(keys.refresh);
    // The browser gets the new keys before anybody uses them, and then asks again. Were
    // they used here and this answer lost on its way, the old ones would end the connection.
    if (status === 200) return go(res, '/api/bottles?refreshed=1', keepKeys(keysOf(body)));
    if (body.error === 'invalid_grant') return over(res, keys);
    return unavailable(res);
  }
  // New keys that are refused: the connection has ended since.
  if (read.status === 401) return over(res, keys);
  // A right the game cannot do without is gone. Only the member can give it back, by connecting again.
  if (read.code === 'addon_right_missing') return notConnected(res, forgetKeys());
  return unavailable(res);
}

async function disconnect(req, res) {
  // Only from our own page: another site must not be able to end the connection.
  if (req.headers['sec-fetch-site'] !== 'same-origin' && req.headers.origin !== PUBLIC_URL) return json(res, 403, { code: 'wrong_origin' });
  const keys = keysIn(req);
  if (keys) {
    if (!maySignIn(req)) return slowDown(res);
    const { status } = await oauth('revoke', { token: keys.refresh });
    if (status !== 200) return unavailable(res);
  }
  return json(res, 200, { disconnected: true }, { 'Set-Cookie': forgetKeys() });
}

/** Cellarion's public picture of a wine, through here: then the page loads nothing from anywhere else. */
async function picture(req, res, url) {
  const address = `/api/uploads/thumbs/${url.pathname.slice('/picture/'.length)}`;
  if (!PICTURE.test(address)) return send(res, 404);
  if (!within('pictures', visitor(req), MOST.pictures)) return send(res, 429, '', { 'Retry-After': '300' });
  const answer = await fetch(`${CELLARION}${address}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!answer.ok || answer.headers.get('content-type') !== 'image/webp') return send(res, 404);
  const body = await bodyUpTo(answer, MOST_PICTURE_BYTES);
  if (!body) return send(res, 404);
  return send(res, 200, body, { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400' });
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
    if (!res.headersSent) unavailable(res);
    else res.end();
  }
});
server.listen(PORT, () => console.log(`Butterfingers is on ${PUBLIC_URL}${canConnect ? `, connected to ${CELLARION}` : ', with made-up bottles only'}`));
