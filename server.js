// Server Node per l'interfaccia, il proxy CardTrader e le notifiche push.
const http = require('http');
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const { neon } = require('@neondatabase/serverless');

const BASE = 'https://api.cardtrader.com/api/v2';
const PUSH_DATA_FILE = path.join(__dirname, 'push-data.json');
const PUSH_POLL_INTERVAL = 60_000;
const CARDTRADER_CACHE_TTL = 30 * 60_000;
const cardTraderCache = new Map();
let marketplaceThrottle = Promise.resolve();
function loadToken() {
  if (process.env.CARDTRADER_TOKEN) return process.env.CARDTRADER_TOKEN.trim();
  const tokenFile = path.join(__dirname, 'token.txt');
  if (fs.existsSync(tokenFile)) return fs.readFileSync(tokenFile, 'utf8').trim();
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^\s*(?:CARDTRADER_TOKEN|TOKEN)\s*=\s*["']?([^"'\r\n]+)/m);
    if (m) return m[1].trim();
  }
  return null;
}
function loadSetting(name) {
  if (process.env[name]) return process.env[name].trim();
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return null;
  const pattern = new RegExp(`^\\s*${name}\\s*=\\s*["']?([^"'\\r\\n]+)`, 'm');
  const match = fs.readFileSync(envFile, 'utf8').match(pattern);
  return match ? match[1].trim() : null;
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
const ALLOWED_ORIGIN = (loadSetting('ALLOWED_ORIGIN') || '').replace(/\/+$/, '') || null;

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
  return item.cancelled_at ? 'cancelled' : item.return_to_seller ? 'returned'
    : item.arrived_at ? 'arrived' : item.presale ? 'presale' : 'incoming';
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

  await Promise.all([...wantedBySet].map(async ([setCode, wantedIds]) => {
    const expansion = expansionByCode.get(setCode);
    if (!expansion) {
      issues.push(`Espansione non trovata su CardTrader: ${setCode.toUpperCase()}`);
      return;
    }
    const blueprintPath = `/blueprints/export?expansion_id=${encodeURIComponent(expansion.id)}`;
    const marketParams = new URLSearchParams({ expansion_id: String(expansion.id) });
    if (language) marketParams.set('language', language);
    if (foil === true || foil === false) marketParams.set('foil', String(foil));
    const marketPath = `/marketplace/products?${marketParams}`;

    try {
      const [blueprints, marketplace] = await Promise.all([
        cachedCardTrader(blueprintPath, 6 * 60 * 60_000),
        throttledMarketplace(marketPath),
      ]);
      const blueprintByScryfall = new Map((Array.isArray(blueprints) ? blueprints : [])
        .filter(blueprint => blueprint.scryfall_id && wantedIds.has(blueprint.scryfall_id))
        .map(blueprint => [blueprint.scryfall_id, blueprint]));

      for (const [scryfallId, blueprint] of blueprintByScryfall) {
        const products = marketplace[String(blueprint.id)] || [];
        const available = (Array.isArray(products) ? products : [])
          .filter(product => product.quantity > 0 && product.price && Number.isFinite(Number(product.price.cents)));
        if (!available.length) continue;
        const cheapest = available.reduce((best, product) =>
          Number(product.price.cents) < Number(best.price.cents) ? product : best);
        prices[scryfallId] = {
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
  }));

  return { prices, issues };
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

    const current = {};
    for (const item of items) {
      if (item.id == null) continue;
      current[String(item.id)] = {
        status: itemStatus(item),
        name: item.name || item.blueprint_name || `Articolo ${item.id}`,
      };
    }

    if (pushData.statuses === null) {
      pushData.statuses = current;
      await savePushData();
      return;
    }

    const changes = Object.entries(current).filter(([id, item]) =>
      pushData.statuses[id] && pushData.statuses[id].status !== item.status);
    const newItems = Object.keys(current).some(id => !pushData.statuses[id]);
    const expiredEndpoints = new Set();
    const subscriptions = [...pushData.subscriptions];

    for (const [id, item] of changes) {
      const previous = pushData.statuses[id];
      const notification = JSON.stringify({
        title: 'Stato ordine aggiornato',
        body: `${item.name}: ${STATUS_LABELS[previous.status] || previous.status} → ${STATUS_LABELS[item.status] || item.status}`,
        url: '/',
        tag: `cardtrader-item-${id}`,
      });
      for (const subscription of subscriptions) {
        try {
          await webpush.sendNotification(subscription, notification, { TTL: 3600 });
        } catch (error) {
          if (error.statusCode === 404 || error.statusCode === 410) {
            expiredEndpoints.add(subscription.endpoint);
          } else {
            console.error(`Invio notifica push non riuscito (HTTP ${error.statusCode || 'sconosciuto'}):`, error.message);
          }
        }
      }
    }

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
  for (const subscription of pushData.subscriptions) {
    try {
      await webpush.sendNotification(subscription, notification, { TTL: 600 });
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) expired.add(subscription.endpoint);
      else console.error(`Notifica di prova non riuscita (HTTP ${error.statusCode || 'sconosciuto'}):`, error.message);
    }
  }
  pushData.subscriptions = pushData.subscriptions.filter(s => !expired.has(s.endpoint));
  pushData.lastTest = now;
  await savePushData();
}

async function handler(req, res) {
  const requestUrl = new URL(req.url, 'http://localhost');
  if (!TOKEN) return sendJson(res, 500, { error: 'Token CardTrader non configurato sul server.' });
  if (requestUrl.pathname.startsWith('/api/') && ALLOWED_ORIGIN && req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
  }
  if (requestUrl.pathname.startsWith('/api/push/')) {
    if (requestUrl.pathname === '/api/push/config' && req.method === 'GET') {
      return sendJson(res, 200, { enabled: PUSH_ENABLED, publicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : null });
    }
    if (requestUrl.pathname === '/api/push/check' && req.method === 'GET') {
      const crypto = require('crypto');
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
    if (requestUrl.pathname === '/api/push/subscribe' && req.method === 'POST') {
      if (!PUSH_ENABLED) return sendJson(res, 503, { error: 'Le notifiche push non sono configurate sul server.' });
      if (!isSameOrigin(req)) {
        req.resume();
        return sendJson(res, 403, { error: 'Richiesta non autorizzata.' });
      }
      try {
        const subscription = await readJson(req);
        if (!subscription || typeof subscription !== 'object' || Array.isArray(subscription) ||
            typeof subscription.endpoint !== 'string' || !subscription.keys?.p256dh || !subscription.keys?.auth) {
          return sendJson(res, 400, { error: 'Sottoscrizione push non valida.' });
        }
        let endpoint;
        try {
          endpoint = new URL(subscription.endpoint);
        } catch {
          return sendJson(res, 400, { error: 'Endpoint push non valido.' });
        }
        const allowedHost = endpoint.hostname === 'fcm.googleapis.com' ||
          endpoint.hostname.endsWith('.push.services.mozilla.com') ||
          endpoint.hostname.endsWith('.notify.windows.com') ||
          endpoint.hostname.endsWith('.push.apple.com');
        if (endpoint.protocol !== 'https:' || endpoint.port || !allowedHost) {
          return sendJson(res, 400, { error: 'Provider notifiche non supportato.' });
        }
        pushData = await loadPushData();
        pushData.subscriptions = pushData.subscriptions.filter(s => s.endpoint !== subscription.endpoint);
        pushData.subscriptions.push(subscription);
        await savePushData();
        if (pushData.statuses === null) await pollStatusChanges();
        return sendJson(res, 201, { ok: true });
      } catch (error) {
        console.error('Salvataggio sottoscrizione push non riuscito:', error.message);
        return sendJson(res, error.status || 500, { error: error.status ? error.message : 'Impossibile salvare la sottoscrizione.' });
      }
    }
    if (requestUrl.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
      if (!isSameOrigin(req)) {
        req.resume();
        return sendJson(res, 403, { error: 'Richiesta non autorizzata.' });
      }
      try {
        const { endpoint } = await readJson(req);
        if (typeof endpoint !== 'string') return sendJson(res, 400, { error: 'Endpoint non valido.' });
        pushData = await loadPushData();
        pushData.subscriptions = pushData.subscriptions.filter(s => s.endpoint !== endpoint);
        await savePushData();
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        console.error('Rimozione sottoscrizione push non riuscita:', error.message);
        return sendJson(res, error.status || 500, { error: error.status ? error.message : 'Impossibile rimuovere la sottoscrizione.' });
      }
    }
    return sendJson(res, 404, { error: 'Endpoint push non trovato.' });
  }
  if (requestUrl.pathname === '/api/cardtrader/prices' && req.method === 'POST') {
    if (!isSameOrigin(req)) {
      req.resume();
      return sendJson(res, 403, { error: 'Richiesta non autorizzata.' });
    }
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
  if (requestUrl.pathname.startsWith('/api/')) {
    try {
      const r = await fetch(BASE + req.url.slice(4), {
        headers: { Authorization: "Bearer " + TOKEN },
      });
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(await r.text());
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
  };
  const name = requestUrl.pathname === '/' ? 'index.html' : path.basename(requestUrl.pathname);
  const ext = path.extname(name);
  const file = path.join(__dirname, name);
  if (!types[ext] || !fs.existsSync(file) || name === 'server.js') {
    res.writeHead(404); return res.end('Not found');
  }
  const headers = { 'Content-Type': types[ext] };
  if (name === 'service-worker.js' || name === 'manifest.webmanifest') headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

module.exports = handler;

// In locale parte come server standalone; su Vercel viene usato solo l'handler esportato.
if (isMain) {
  http.createServer(handler).listen(PORT, () => console.log(`http://localhost:${PORT}`));
  const pushPoll = setInterval(pollStatusChanges, PUSH_POLL_INTERVAL);
  pushPoll.unref();
}
