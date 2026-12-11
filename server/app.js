'use strict';
const path = require('node:path');
const express = require('express');
const { sessionMiddleware } = require('./auth');
const { HttpError } = require('./util');
const hosting = require('./hosting');
const { createNotifier } = require('./notify');

// Bump with every release so it's easy to see which version a shop is running
const BUILD = '2026.12.11-supplier1';

function createApp(db, { dataDir = path.join(__dirname, '..', 'data'), pushSender } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // On a shop PC, remote access comes through a tunnel on localhost; on Railway through its proxy
  app.set('trust proxy', hosting.trustProxy());
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.use(sessionMiddleware(db));

  if (hosting.cloud) {
    app.use((req, res, next) => {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      next();
    });
  }

  const notifier = createNotifier(db, { send: pushSender });
  app.locals.notifier = notifier;

  const api = express.Router();
  api.notifier = notifier;
  api.get('/health', (_req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  });
  // Which build is running (Railway sets the commit), to check a deploy went through
  const version = `${require('../package.json').version}${process.env.RAILWAY_GIT_COMMIT_SHA ? `-${process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7)}` : ''}`;
  api.get('/version', (_req, res) => res.json({ version, build: BUILD }));
  api.use(require('./routes/shifts').shiftLock(db));
  require('./routes/admin')(api, db, { dataDir });
  require('./routes/products')(api, db);
  require('./routes/sales')(api, db);
  require('./routes/stocktakes')(api, db);
  require('./routes/repairs')(api, db);
  require('./routes/reports')(api, db);
  require('./routes/shifts')(api, db);
  require('./routes/notifications')(api, db);
  require('./routes/money')(api, db);
  require('./routes/purchases')(api, db);
  require('./routes/customers')(api, db);
  require('./routes/payroll')(api, db);
  require('./routes/search')(api, db);
  require('./routes/printing')(api, db);
  require('./routes/ai')(api, db);
  require('./routes/store')(api, db, { dataDir });
  api.use((_req, res) => res.status(404).json({ error: 'غير موجود' }));
  app.use('/api', api);

  const root = path.join(__dirname, '..');
  // Online store: product pictures, and the store on the shop's own domain (Settings → online store)
  app.use('/uploads', express.static(path.join(dataDir, 'uploads'), { maxAge: '30d', fallthrough: false }));
  app.get('/', (req, res, next) => {
    const domain = String(db.prepare("SELECT value FROM settings WHERE key = 'store_domain'").get()?.value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const host = String(req.hostname || '').toLowerCase();
    if (domain && (host === domain || host === `www.${domain}`)) return res.redirect('/shop/');
    next();
  });
  // The online store installs as its own app on customers' phones, with the shop's name and icon
  app.get('/shop/manifest.webmanifest', (_req, res) => {
    const st = Object.fromEntries(db.prepare("SELECT key, value FROM settings WHERE key IN ('store_title', 'shop_name')").all().map((r) => [r.key, r.value]));
    const name = st.store_title || st.shop_name || 'Mobile Mix';
    res.type('application/manifest+json').set('Cache-Control', 'no-cache').send(JSON.stringify({
      name, short_name: name.length > 12 ? name.slice(0, 12) : name, id: '/shop/', start_url: '/shop/', scope: '/shop/',
      display: 'standalone', lang: 'ar', dir: 'rtl', background_color: '#141414', theme_color: '#141414',
      icons: [
        { src: '/icons/icon-192.png?v=3', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/maskable-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }));
  });
  app.use('/fonts/plex', express.static(path.join(root, 'node_modules/@fontsource/ibm-plex-sans-arabic/files'), { maxAge: '30d' }));
  app.use('/fonts/poppins', express.static(path.join(root, 'node_modules/@fontsource/poppins/files'), { maxAge: '30d' }));
  app.use('/vendor', express.static(path.join(root, 'node_modules/jsbarcode/dist'), { maxAge: '30d' }));
  app.use('/vendor/zxing', express.static(path.join(root, 'node_modules/@zxing/library/umd'), { maxAge: '30d' }));
  // Free text reading in the browser (product from a photo of its box): the reader, its engine and English
  app.use('/vendor/tesseract', express.static(path.join(root, 'node_modules/tesseract.js/dist'), { maxAge: '30d' }));
  app.use('/vendor/tesseract-core', express.static(path.join(root, 'node_modules/tesseract.js-core'), { maxAge: '30d' }));
  app.use('/vendor/tesseract-lang', express.static(path.join(root, 'node_modules/@tesseract.js-data/eng/4.0.0_best_int'), { maxAge: '30d' }));
  app.use(express.static(path.join(root, 'public'), {
    // Always revalidate app files so updates show up right away (the service worker keeps an offline copy)
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'بيانات غير صحيحة' });
    if (err && /UNIQUE constraint failed: products\.barcode/.test(err.message))
      return res.status(409).json({ error: 'الباركود ده مستخدم لمنتج تاني' });
    if (err && /UNIQUE constraint failed: serials\.serial/.test(err.message))
      return res.status(409).json({ error: 'رقم الـ IMEI / السيريال ده متسجل قبل كده' });
    if (err && /UNIQUE constraint failed/.test(err.message))
      return res.status(409).json({ error: 'القيمة دي موجودة بالفعل' });
    console.error(err);
    res.status(500).json({ error: 'حصل خطأ في السيرفر' });
  });

  return app;
}

module.exports = { createApp };
