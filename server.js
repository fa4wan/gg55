const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const EGYPT_POST_URL = 'https://egyptpost.gov.eg/ar-EG/TrackTrace/GetShipmentDetails?barcode=';

const DB_FILE = path.join(__dirname, 'data', 'orders.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const sseClients = new Set();

const statusLabels = {
  1: 'تم إنشاء الشحنة',
  2: 'تم استلام الشحنة من الراسل',
  3: 'في المعالجة البريدية / نقل بين الهَبّات',
  4: 'تم التسليم للمندوب',
  5: 'تم التسليم بنجاح'
};

function ensureDb() {
  if (!fs.existsSync(path.dirname(DB_FILE))) fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({ orders: [] }, null, 2), 'utf8');
}

function loadDb() {
  ensureDb();
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { orders: [] };
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
}

function isValidBarcode(barcode) {
  return /^[A-Za-z0-9]{8,30}$/.test(barcode || '');
}

function hashShipmentData(payload) {
  return JSON.stringify(payload?.data?.data || []);
}

function getCurrentEvent(payload) {
  const rows = payload?.data?.data || [];
  return rows.find((item) => item.isCurrent) || rows.filter((item) => item.itemStatus).slice(-1)[0] || null;
}

async function fetchShipmentDetails(barcode) {
  const response = await fetch(`${EGYPT_POST_URL}${encodeURIComponent(barcode)}`, {
    headers: { Accept: 'application/json, text/plain, */*' }
  });
  if (!response.ok) throw new Error(`Egypt Post API failed: HTTP ${response.status}`);
  return response.json();
}

function simplifyOrder(order) {
  const current = getCurrentEvent(order.lastPayload);
  return {
    barcode: order.barcode,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    lastCheckedAt: order.lastCheckedAt,
    latestMainStatus: current?.mainStatus || null,
    latestItemStatus: current?.itemStatus || null,
    latestLocation: current?.location || null,
    latestCity: current?.city || null,
    latestCountry: current?.country || null,
    currentStep: current?.status || null,
    currentStepLabel: current?.status ? statusLabels[current.status] || `Stage ${current.status}` : null,
    lastPayload: order.lastPayload
  };
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function broadcastSse(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) client.write(payload);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function checkOrderAndUpdate(db, order) {
  const data = await fetchShipmentDetails(order.barcode);
  if (!data?.success) throw new Error((data?.errorMessages || []).join(' | ') || 'Unknown API error');

  const newHash = hashShipmentData(data);
  const changed = newHash !== order.lastHash;
  const current = getCurrentEvent(data);
  const now = new Date().toISOString();

  order.lastPayload = data;
  order.lastHash = newHash;
  order.lastCheckedAt = now;
  order.updatedAt = now;

  if (changed) {
    order.events = order.events || [];
    order.events.unshift({
      at: now,
      mainStatus: current?.mainStatus || null,
      itemStatus: current?.itemStatus || null,
      status: current?.status || null,
      location: current?.location || null,
      city: current?.city || null,
      country: current?.country || null
    });
    order.events = order.events.slice(0, 50);
    broadcastSse('shipment-updated', { barcode: order.barcode, current });
  }

  saveDb(db);
  return { changed, order };
}

async function checkAllOrders() {
  const db = loadDb();
  for (const order of db.orders) {
    try {
      await checkOrderAndUpdate(db, order);
    } catch (err) {
      console.error(`[Background Check] ${order.barcode} => ${err.message}`);
    }
  }
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath);
  const contentType =
    ext === '.html'
      ? 'text/html; charset=utf-8'
      : ext === '.css'
        ? 'text/css; charset=utf-8'
        : ext === '.js'
          ? 'application/javascript; charset=utf-8'
          : 'text/plain; charset=utf-8';

  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  const method = req.method;

  try {
    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/orders' && method === 'GET') {
      const db = loadDb();
      return sendJson(res, 200, {
        orders: db.orders.map(simplifyOrder),
        count: db.orders.length,
        checkIntervalMs: CHECK_INTERVAL_MS
      });
    }

    if (pathname === '/api/orders' && method === 'POST') {
      const body = await parseBody(req);
      const barcode = String(body?.barcode || '').trim().toUpperCase();

      if (!isValidBarcode(barcode)) {
        return sendJson(res, 400, { message: 'Barcode must be 8-30 alphanumeric characters.' });
      }

      const db = loadDb();
      const exists = db.orders.find((item) => item.barcode === barcode);
      if (exists) return sendJson(res, 200, { message: 'Order already tracked', order: simplifyOrder(exists) });

      try {
        const payload = await fetchShipmentDetails(barcode);
        if (!payload?.success) {
          return sendJson(res, 400, { message: (payload?.errorMessages || []).join(' | ') || 'Could not fetch this barcode' });
        }
        const current = getCurrentEvent(payload);
        const now = new Date().toISOString();

        const order = {
          barcode,
          createdAt: now,
          updatedAt: now,
          lastCheckedAt: now,
          lastHash: hashShipmentData(payload),
          lastPayload: payload,
          events: [
            {
              at: now,
              mainStatus: current?.mainStatus || null,
              itemStatus: current?.itemStatus || null,
              status: current?.status || null,
              location: current?.location || null,
              city: current?.city || null,
              country: current?.country || null
            }
          ]
        };

        db.orders.unshift(order);
        saveDb(db);
        return sendJson(res, 201, { message: 'Order added', order: simplifyOrder(order) });
      } catch (err) {
        return sendJson(res, 500, { message: err.message });
      }
    }

    const singleOrderMatch = pathname.match(/^\/api\/orders\/([A-Za-z0-9]+)$/);
    const checkMatch = pathname.match(/^\/api\/orders\/([A-Za-z0-9]+)\/check$/);

    if (singleOrderMatch && method === 'GET') {
      const barcode = singleOrderMatch[1].toUpperCase();
      const db = loadDb();
      const found = db.orders.find((item) => item.barcode === barcode);
      if (!found) return sendJson(res, 404, { message: 'Order not found' });
      return sendJson(res, 200, { order: simplifyOrder(found), events: found.events || [] });
    }

    if (checkMatch && method === 'POST') {
      const barcode = checkMatch[1].toUpperCase();
      const db = loadDb();
      const order = db.orders.find((item) => item.barcode === barcode);
      if (!order) return sendJson(res, 404, { message: 'Order not found' });
      try {
        const result = await checkOrderAndUpdate(db, order);
        return sendJson(res, 200, { message: 'Checked successfully', changed: result.changed, order: simplifyOrder(order) });
      } catch (err) {
        return sendJson(res, 500, { message: err.message });
      }
    }

    if (singleOrderMatch && method === 'DELETE') {
      const barcode = singleOrderMatch[1].toUpperCase();
      const db = loadDb();
      const before = db.orders.length;
      db.orders = db.orders.filter((item) => item.barcode !== barcode);
      if (before === db.orders.length) return sendJson(res, 404, { message: 'Order not found' });
      saveDb(db);
      return sendJson(res, 200, { message: 'Order deleted' });
    }

    serveStatic(pathname, res);
  } catch (err) {
    sendJson(res, 500, { message: err.message });
  }
});

server.listen(PORT, () => {
  ensureDb();
  console.log(`Tracker dashboard running on http://localhost:${PORT}`);
  setTimeout(checkAllOrders, 10_000);
  setInterval(checkAllOrders, CHECK_INTERVAL_MS);
});
