// Server Node per l'interfaccia, il proxy CardTrader e le notifiche push.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const webpush = require('web-push');
const { neon } = require('@neondatabase/serverless');

const BASE = 'https://api.cardtrader.com/api/v2';
const PUSH_DATA_FILE = path.join(__dirname, 'push-data.json');
const PUSH_POLL_INTERVAL = 60_000;
const CARDTRADER_CACHE_TTL = 30 * 60_000;
const cardTraderCache = new Map();
let marketplaceThrottle = Promise.resolve();
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}
function loadToken() {
  if (process.env.CARDTRADER_TOKEN) return process.env.CARDTRADER_TOKEN.trim();
  const tokenFile = path.join(__dirname, 'token.txt');
  if (fs.existsSync(tokenFile)) return fs.readFileSync(tokenFile, 'utf8').trim();
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) return readEnvValue(fs.readFileSync(envFile, 'utf8'), ['CARDTRADER_TOKEN', 'TOKEN']);
  return null;
}
function readEnvValue(contents, names) {
  for (const line of contents.split(/\r?\n/)) {
    const equals = line.indexOf('=');
    if (equals < 0) continue;
    const key = line.slice(0, equals).trim();
    if (!names.includes(key)) continue;
    return line.slice(equals + 1).trim().replace(/^['"]/, '').replace(/['"]$/, '');
  }
  return null;
}
function loadSetting(name) {
  if (process.env[name]) return process.env[name].trim();
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return null;
  return readEnvValue(fs.readFileSync(envFile, 'utf8'), [name]);
}
const TOKEN = loadToken();
const isMain = require.main === module;
if (!TOKEN) {
  console.error('Token mancante: crea il file token.txt con il token CardTrader, oppure imposta CARDTRADER_TOKEN (anche in .env o nelle variabili d\'ambiente).');
  if (isMain) process.exit(1);
}
const PORT = process.env.PORT || 3000;
const VAPID_PUBLIC_KEY = loadSetting('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE_KEY = loadSetting('VAPID_PRIVATE_KEY');
const VAPID_SUBJECT = loadSetting('VAPID_SUBJECT') || 'mailto:admin@example.com';
const PUSH_ENABLED = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
// Origine del sito su GitHub Pages (es. https://utente.github.io), abilitata via CORS.
const ALLOWED_ORIGIN = stripTrailingSlashes(loadSetting('ALLOWED_ORIGIN') || '') || null;

if (PUSH_ENABLED) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('Notifiche push disabilitate: configura VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY in .env.');
}

// Su Vercel il filesystem e' di sola lettura: con DATABASE_URL (Neon Postgres) i dati vanno nel database.
const DATABASE_URL = loadSetting('DATABASE_URL') || loadSetting('POSTGRES_URL');
const STATE_KEY = 'push-data';
const CRON_SECRET = loadSetting('CRON_SECRET');
let sql = null;
let tableReady = null;

function db() {
  if (!sql) sql = neon(DATABASE_URL);
  if (!tableReady) {
    tableReady = sql`CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value JSONB NOT NULL)`
      .catch(error => { tableReady = null; throw error; });
  }
  return tableReady.then(() => sql);
}

function validPushData(data) {
  return data && Array.isArray(data.subscriptions) &&
    (data.statuses === null || (typeof data.statuses === 'object' && !Array.isArray(data.statuses)));
}

async function loadPushData() {
  let data = null;
  if (DATABASE_URL) {
    const query = await db();
    const rows = await query`SELECT value FROM app_state WHERE key = ${STATE_KEY}`;
    if (rows.length) data = rows[0].value;
  } else if (fs.existsSync(PUSH_DATA_FILE)) {
    data = JSON.parse(fs.readFileSync(PUSH_DATA_FILE, 'utf8'));
  }
  if (!data) return { subscriptions: [], statuses: null };
  if (!validPushData(data)) throw new Error('I dati delle notifiche non hanno un formato valido.');
  return data;
}

let pushData = { subscriptions: [], statuses: null };
let polling = false;

async function savePushData() {
  if (DATABASE_URL) {
    const query = await db();
    const value = JSON.stringify(pushData);
    await query`INSERT INTO app_state (key, value) VALUES (${STATE_KEY}, ${value}::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    return;
  }
  const tempFile = PUSH_DATA_FILE + '.tmp';
  fs.writeFileSync(tempFile, JSON.stringify(pushData, null, 2), { mode: 0o600 });
  fs.renameSync(tempFile, PUSH_DATA_FILE);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function isSameOrigin(req) {
  if (!req.headers.origin || !req.headers.host) return false;
  try {
    const origin = new URL(req.headers.origin);
    return (origin.protocol === 'https:' || origin.protocol === 'http:') &&
      (origin.host.toLowerCase() === req.headers.host.toLowerCase() || origin.origin === ALLOWED_ORIGIN);
  } catch {
    return false;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let oversized = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (oversized) return;
      body += chunk;
      if (body.length > 32_768) {
        oversized = true;
        body = '';
        reject(Object.assign(new Error('Richiesta troppo grande.'), { status: 413 }));
      }
    });
    req.on('end', () => {
      if (oversized) return;
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error('JSON non valido.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function itemStatus(item) {
  if (item.cancelled_at) return 'cancelled';
  if (item.return_to_seller) return 'returned';
  if (item.arrived_at) return 'arrived';
  return item.presale ? 'presale' : 'incoming';
}

const STATUS_LABELS = {
  presale: 'Prevendita',
  incoming: 'In arrivo',
  arrived: 'Arrivato in box',
  returned: 'Reso al venditore',
  cancelled: 'Annullato',
};

async function cardTraderFetch(path, timeout = 65_000) {
  const response = await fetch(BASE + path, {
    headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeout),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = result.error || result.errors || `HTTP ${response.status}`;
    throw new Error(`CardTrader: ${typeof details === 'string' ? details : JSON.stringify(details)}`);
  }
  return result;
}

async function cachedCardTrader(path, ttl = CARDTRADER_CACHE_TTL) {
  const current = cardTraderCache.get(path);
  if (current && current.expiresAt > Date.now()) return current.value;
  const value = await cardTraderFetch(path);
  cardTraderCache.set(path, { value, expiresAt: Date.now() + ttl });
  return value;
}

async function throttledMarketplace(path) {
  let release;
  const previous = marketplaceThrottle;
  marketplaceThrottle = new Promise(resolve => { release = resolve; });
  await previous;
  await new Promise(resolve => setTimeout(resolve, 110));
  release();
  return cachedCardTrader(path);
}

function cheapestAvailableProduct(marketplace, blueprintId) {
  const products = marketplace[String(blueprintId)] || [];
  const available = (Array.isArray(products) ? products : [])
    .filter(product => product.quantity > 0 && product.price && Number.isFinite(Number(product.price.cents)));
  if (!available.length) return null;
  return available.reduce((best, product) =>
    Number(product.price.cents) < Number(best.price.cents) ? product : best, available[0]);
}

async function collectExpansionPrices(setCode, wantedIds, expansionByCode, language, foil, prices, issues) {
  const expansion = expansionByCode.get(setCode);
  if (!expansion) {
    issues.push(`Espansione non trovata su CardTrader: ${setCode.toUpperCase()}`);
    return;
  }
  const marketParams = new URLSearchParams({ expansion_id: String(expansion.id) });
  if (language) marketParams.set('language', language);
  if (foil === true || foil === false) marketParams.set('foil', String(foil));
  try {
    const [blueprints, marketplace] = await Promise.all([
      cachedCardTrader(`/blueprints/export?expansion_id=${encodeURIComponent(expansion.id)}`, 6 * 60 * 60_000),
      throttledMarketplace(`/marketplace/products?${marketParams}`),
    ]);
    const matching = (Array.isArray(blueprints) ? blueprints : [])
      .filter(blueprint => blueprint.scryfall_id && wantedIds.has(blueprint.scryfall_id));
    for (const blueprint of matching) {
      const cheapest = cheapestAvailableProduct(marketplace, blueprint.id);
      if (!cheapest) continue;
      prices[blueprint.scryfall_id] = {
        blueprint_id: blueprint.id,
        product_id: cheapest.id,
        cents: Number(cheapest.price.cents),
        currency: cheapest.price.currency || 'EUR',
        quantity: Number(cheapest.quantity) || 0,
        seller: cheapest.user && cheapest.user.username ? cheapest.user.username : '',
        condition: cheapest.properties_hash && cheapest.properties_hash.condition
          ? cheapest.properties_hash.condition : '',
        foil: Boolean(cheapest.properties_hash && cheapest.properties_hash.mtg_foil),
      };
    }
  } catch (error) {
    issues.push(`${expansion.name || setCode}: ${error.message}`);
  }
}

async function cardTraderPrices(cards, language, foil) {
  const wantedBySet = new Map();
  for (const card of cards) {
    if (!card || typeof card !== 'object') continue;
    const set = String(card.set || '').trim().toLowerCase();
    const id = String(card.id || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[a-z0-9]{1,10}$/i.test(set)) continue;
    if (!wantedBySet.has(set)) wantedBySet.set(set, new Set());
    wantedBySet.get(set).add(id);
  }

  const expansions = await cachedCardTrader('/expansions', 6 * 60 * 60_000);
  const expansionByCode = new Map((Array.isArray(expansions) ? expansions : [])
    .filter(expansion => expansion.game_id === 1 && expansion.code)
    .map(expansion => [String(expansion.code).toLowerCase(), expansion]));
  const prices = {};
  const issues = [];

  await Promise.all([...wantedBySet].map(([setCode, wantedIds]) =>
    collectExpansionPrices(setCode, wantedIds, expansionByCode, language, foil, prices, issues)));

  return { prices, issues };
}

function cardStatuses(items) {
  return Object.fromEntries(items
    .filter(item => item.id != null)
    .map(item => [String(item.id), {
      status: itemStatus(item),
      name: item.name || item.blueprint_name || `Articolo ${item.id}`,
    }]));
}

async function sendPush(subscription, notification, ttl, expiredEndpoints, errorLabel) {
  try {
    await webpush.sendNotification(subscription, notification, { TTL: ttl });
  } catch (error) {
    if (error.statusCode === 404 || error.statusCode === 410) {
      expiredEndpoints.add(subscription.endpoint);
      return;
    }
    console.error(`${errorLabel} (HTTP ${error.statusCode || 'sconosciuto'}):`, error.message);
  }
}

async function sendPushToAll(notification, ttl, expiredEndpoints, errorLabel) {
  await Promise.all(pushData.subscriptions.map(subscription =>
    sendPush(subscription, notification, ttl, expiredEndpoints, errorLabel)));
}

function statusNotification(id, item, previous) {
  return JSON.stringify({
    title: 'Stato ordine aggiornato',
    body: `${item.name}: ${STATUS_LABELS[previous.status] || previous.status} → ${STATUS_LABELS[item.status] || item.status}`,
    url: '/',
    tag: `cardtrader-item-${id}`,
  });
}

async function pollStatusChanges() {
  if (!PUSH_ENABLED || polling) return;
  polling = true;
  try {
    pushData = await loadPushData();
    if (pushData.subscriptions.length === 0) return;
    const response = await fetch(`${BASE}/ct0_box_items`, {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(`CardTrader ha risposto ${response.status}: ${JSON.stringify(result)}`);
    const items = Array.isArray(result) ? result : (result.array || result.ct0_box_items || result.items);
    if (!Array.isArray(items)) throw new Error('Formato della risposta ct0_box_items non riconosciuto.');

    const current = cardStatuses(items);

    if (pushData.statuses === null) {
      pushData.statuses = current;
      await savePushData();
      return;
    }

    const changes = Object.entries(current).filter(([id, item]) =>
      pushData.statuses[id] && pushData.statuses[id].status !== item.status);
    const newItems = Object.keys(current).some(id => !pushData.statuses[id]);
    const expiredEndpoints = new Set();
    await Promise.all(changes.map(([id, item]) => sendPushToAll(
      statusNotification(id, item, pushData.statuses[id]),
      3600,
      expiredEndpoints,
      'Invio notifica push non riuscito')));

    if (expiredEndpoints.size) {
      pushData.subscriptions = pushData.subscriptions.filter(s => !expiredEndpoints.has(s.endpoint));
    }
    if (changes.length || newItems || expiredEndpoints.size) {
      pushData.statuses = current;
      await savePushData();
    }
  } catch (error) {
    console.error('Controllo notifiche CardTrader non riuscito:', error.message);
  } finally {
    polling = false;
  }
}

// Notifica di prova ogni ora, attiva solo con PUSH_TEST_HOURLY=true; serve a verificare la ricezione in background.
async function sendHourlyTest() {
  if (!PUSH_ENABLED || !/^(1|true|yes)$/i.test(loadSetting('PUSH_TEST_HOURLY') || '')) return;
  pushData = await loadPushData();
  if (pushData.subscriptions.length === 0) return;
  const now = Date.now();
  if (now - (pushData.lastTest || 0) < 55 * 60_000) return;
  const notification = JSON.stringify({
    title: 'Notifica di prova',
    body: `Controllo orario delle ${new Date(now).toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit' })}: le notifiche in background funzionano.`,
    tag: 'cardtrader-test',
  });
  const expired = new Set();
  await sendPushToAll(notification, 600, expired, 'Notifica di prova non riuscita');
  pushData.subscriptions = pushData.subscriptions.filter(s => !expired.has(s.endpoint));
  pushData.lastTest = now;
  await savePushData();
}

function applyCors(req, res, pathname) {
  if (!pathname.startsWith('/api/') || !ALLOWED_ORIGIN || req.headers.origin !== ALLOWED_ORIGIN) return false;
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204);
  res.end();
  return true;
}

function validSubscription(subscription) {
  return subscription && typeof subscription === 'object' && !Array.isArray(subscription) &&
    typeof subscription.endpoint === 'string' && subscription.keys?.p256dh && subscription.keys?.auth;
}

function validPushEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    return false;
  }
  const allowedHost = endpoint.hostname === 'fcm.googleapis.com' ||
    endpoint.hostname.endsWith('.push.services.mozilla.com') ||
    endpoint.hostname.endsWith('.notify.windows.com') ||
    endpoint.hostname.endsWith('.push.apple.com');
  return endpoint.protocol === 'https:' && !endpoint.port && allowedHost;
}

function rejectUntrusted(req, res) {
  if (isSameOrigin(req)) return false;
  req.resume();
  sendJson(res, 403, { error: 'Richiesta non autorizzata.' });
  return true;
}

async function handlePushCheck(req, res) {
  const given = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${CRON_SECRET}`);
  if (!CRON_SECRET || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return sendJson(res, 401, { error: 'Non autorizzato.' });
  }
  await pollStatusChanges();
  try {
    await sendHourlyTest();
  } catch (error) {
    console.error('Notifica di prova non riuscita:', error.message);
  }
  return sendJson(res, 200, { ok: true });
}

async function handlePushSubscribe(req, res) {
  if (!PUSH_ENABLED) return sendJson(res, 503, { error: 'Le notifiche push non sono configurate sul server.' });
  if (rejectUntrusted(req, res)) return;
  try {
    const subscription = await readJson(req);
    if (!validSubscription(subscription)) return sendJson(res, 400, { error: 'Sottoscrizione push non valida.' });
    if (!validPushEndpoint(subscription.endpoint)) return sendJson(res, 400, { error: 'Provider notifiche non supportato.' });
    pushData = await loadPushData();
    pushData.subscriptions = pushData.subscriptions.filter(item => item.endpoint !== subscription.endpoint);
    pushData.subscriptions.push(subscription);
    await savePushData();
    if (pushData.statuses === null) await pollStatusChanges();
    return sendJson(res, 201, { ok: true });
  } catch (error) {
    console.error('Salvataggio sottoscrizione push non riuscito:', error.message);
    return sendJson(res, error.status || 500, {
      error: error.status ? error.message : 'Impossibile salvare la sottoscrizione.',
    });
  }
}

async function handlePushUnsubscribe(req, res) {
  if (rejectUntrusted(req, res)) return;
  try {
    const { endpoint } = await readJson(req);
    if (typeof endpoint !== 'string') return sendJson(res, 400, { error: 'Endpoint non valido.' });
    pushData = await loadPushData();
    pushData.subscriptions = pushData.subscriptions.filter(item => item.endpoint !== endpoint);
    await savePushData();
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    console.error('Rimozione sottoscrizione push non riuscita:', error.message);
    return sendJson(res, error.status || 500, {
      error: error.status ? error.message : 'Impossibile rimuovere la sottoscrizione.',
    });
  }
}

async function handlePush(req, res, pathname) {
  if (pathname === '/api/push/config' && req.method === 'GET') {
    return sendJson(res, 200, { enabled: PUSH_ENABLED, publicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : null });
  }
  if (pathname === '/api/push/check' && req.method === 'GET') return handlePushCheck(req, res);
  if (pathname === '/api/push/subscribe' && req.method === 'POST') return handlePushSubscribe(req, res);
  if (pathname === '/api/push/unsubscribe' && req.method === 'POST') return handlePushUnsubscribe(req, res);
  return sendJson(res, 404, { error: 'Endpoint push non trovato.' });
}

async function handleCardTraderPriceRequest(req, res) {
  if (rejectUntrusted(req, res)) return;
  try {
    const body = await readJson(req);
    if (!Array.isArray(body.cards) || body.cards.length === 0 || body.cards.length > 30) {
      return sendJson(res, 400, { error: 'Sono richieste da 1 a 30 stampe.' });
    }
    if (body.cards.some(card => !card || typeof card !== 'object')) {
      return sendJson(res, 400, { error: 'Una o più stampe non hanno un formato valido.' });
    }
    const language = /^[a-z]{2}$/i.test(body.language || '') ? body.language.toLowerCase() : '';
    const foil = body.foil === true || body.foil === false ? body.foil : null;
    return sendJson(res, 200, await cardTraderPrices(body.cards, language, foil));
  } catch (error) {
    console.error('Recupero prezzi CardTrader non riuscito:', error.message);
    return sendJson(res, error.status || 502, {
      error: error.status ? error.message : 'Impossibile recuperare i prezzi da CardTrader.',
    });
  }
}

async function proxyCardTrader(req, res) {
  try {
    const response = await fetch(BASE + req.url.slice(4), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    res.writeHead(response.status, { 'Content-Type': 'application/json' });
    res.end(await response.text());
  } catch (error) {
    sendJson(res, 502, { error: error.message });
  }
}

function serveStatic(pathname, res) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
  };
  const name = pathname === '/' ? 'index.html' : path.basename(pathname);
  const ext = path.extname(name);
  const folder = ['pokemonEnergyIcon', 'pokemonTrainerIcon'].find(dir => pathname.startsWith(`/${dir}/`)) || '';
  const file = path.join(__dirname, folder, name);
  if (!types[ext] || !fs.existsSync(file) || name === 'server.js') {
    res.writeHead(404); return res.end('Not found');
  }
  const headers = { 'Content-Type': types[ext] };
  if (name === 'service-worker.js' || name === 'manifest.webmanifest') headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

async function handler(req, res) {
  const requestUrl = new URL(req.url, 'http://localhost');
  if (!TOKEN) return sendJson(res, 500, { error: 'Token CardTrader non configurato sul server.' });
  if (applyCors(req, res, requestUrl.pathname)) return;
  if (requestUrl.pathname.startsWith('/api/push/')) return handlePush(req, res, requestUrl.pathname);
  if (requestUrl.pathname === '/api/cardtrader/prices' && req.method === 'POST') {
    return handleCardTraderPriceRequest(req, res);
  }
  if (requestUrl.pathname.startsWith('/api/')) return proxyCardTrader(req, res);
  return serveStatic(requestUrl.pathname, res);
}

module.exports = handler;

// In locale parte come server standalone; su Vercel viene usato solo l'handler esportato.
if (isMain) {
  http.createServer(handler).listen(PORT, () => console.log(`http://localhost:${PORT}`));
  const pushPoll = setInterval(pollStatusChanges, PUSH_POLL_INTERVAL);
  pushPoll.unref();
}
