'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../server/db');
const { createApp } = require('../server/app');

let server, base, db;
before(async () => {
  db = open(':memory:');
  // Some days had Visa as well as cash: the book's figure is both together
  db.prepare("INSERT INTO sales (user_id, subtotal, total, paid, payment_method, created_at) VALUES (1, 500, 500, 500, 'card', '2026-11-03 13:00:00')").run();
  db.prepare("INSERT INTO sales (user_id, subtotal, total, paid, payment_method, created_at) VALUES (1, 200, 200, 200, 'cash', '2026-11-03 14:00:00')").run();
  db.prepare("INSERT INTO sales (user_id, subtotal, total, paid, payment_method, created_at) VALUES (1, 300, 300, 300, 'instapay', '2026-11-05 14:00:00')").run();
  require('../server/owner-fixes').applyOwnerFixes(db);
  server = createApp(db).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

test('final sheet: 16,750 in (850 on the Visa machine); out 300 + 13,500 + 1,100 + 600 → 400 cash + 850 Visa', async () => {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const r = await (await fetch(base + '/reports/finance?from=2026-11-01&to=2026-11-09', { headers: { cookie } })).json();
  const sum = (k) => r.simple_days.reduce((a, d) => a + d[k], 0);
  assert.equal(sum('sales'), 16750);
  assert.equal(sum('card'), 850);
  assert.equal(r.money_left.spent, 15500);
  assert.equal(r.money_left.cash, 400);
  assert.equal(r.money_left.card, 850);
  assert.ok(!db.prepare("SELECT 1 FROM expenses WHERE amount IN (6300, 8050)").get());
  // The cables come out of the days 1–8 money, not today's
  assert.equal(r.simple_days.find((d) => d.day === '2026-11-08').expenses, 15500);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM expenses WHERE amount = 600").get().n, 1);
});

test('supplier on credit: three unpaid invoices, 24,620 owed', async () => {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const list = await (await fetch(base + '/suppliers', { headers: { cookie } })).json();
  const s = (list.rows || list.suppliers || list).find((x) => x.name === 'المورد');
  assert.ok(s);
  assert.equal(s.balance, 24620 - 13000);
  assert.ok(!String(db.prepare("SELECT value FROM settings WHERE key = 'hidden_modules'").get().value).includes('purchases'));
  // Paid 4,700 from the month's money (comes off what's left) and 8,300 from the owner (doesn't); none from the drawer
  const bySource = (src) => db.prepare('SELECT SUM(amount) AS t FROM supplier_payments WHERE supplier_id = ? AND source = ? AND from_drawer = 0').get(s.id, src).t;
  assert.equal(bySource('month'), 4700);
  assert.equal(bySource('owner'), 8300);
  // Spread over the invoices: the first one paid off, the second one partly
  const inv = db.prepare('SELECT p.total, (SELECT SUM(amount) FROM supplier_payments WHERE purchase_id = p.id) AS paid FROM purchases p WHERE supplier_id = ? ORDER BY p.id').all(s.id).map((x) => [x.total, x.paid || 0]);
  assert.deepEqual(inv, [[6025, 6025], [7745, 6975], [10850, 0]]);
  const { today } = require('../server/util');
  const r = await (await fetch(base + `/reports/finance?from=${today()}&to=${today()}`, { headers: { cookie } })).json();
  assert.equal(r.money_left.supplier_out, 4700);
});

test('supplier renamed: the 13,000 still lands, spread over the invoices oldest first', () => {
  const { open } = require('../server/db');
  const { FIXES } = require('../server/owner-fixes');
  const d = open(':memory:');
  const sid = Number(d.prepare("INSERT INTO suppliers (name) VALUES ('عمرو')").run().lastInsertRowid);
  for (const [i, t] of [[1, 6025], [2, 7745], [3, 10850]]) {
    d.prepare('INSERT INTO purchases (supplier_id, user_id, total, notes, purchase_no) VALUES (?, 1, ?, ?, ?)').run(sid, t, `فاتورة ${i} من 3 — بضاعة بالآجل، لسه ماتدفعش`, `P-${i}`);
  }
  FIXES.find((f) => f.id === '2026-12-supplier-paid-13000-b').run(d, 1);
  const paid = d.prepare('SELECT p.total, (SELECT COALESCE(SUM(amount), 0) FROM supplier_payments WHERE purchase_id = p.id) AS paid FROM purchases p ORDER BY p.id').all().map((x) => [x.total, x.paid]);
  assert.deepEqual(paid, [[6025, 6025], [7745, 6975], [10850, 0]]);
  assert.equal(d.prepare("SELECT SUM(amount) AS t FROM supplier_payments WHERE source = 'month'").get().t, 4700);
  assert.equal(d.prepare("SELECT SUM(amount) AS t FROM supplier_payments WHERE source = 'owner'").get().t, 8300);
  // Running it again adds nothing
  FIXES.find((f) => f.id === '2026-12-supplier-paid-13000-b').run(d, 1);
  assert.equal(d.prepare('SELECT SUM(amount) AS t FROM supplier_payments').get().t, 13000);
});

test('December 1–11 from the sheet: 18,910 in, 3,200 Visa on the machine → 410 cash + 3,200 Visa left', async () => {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const r = await (await fetch(base + '/reports/finance?from=2026-12-01&to=2026-12-11', { headers: { cookie } })).json();
  const sum = (k) => r.simple_days.reduce((a, d) => a + d[k], 0);
  assert.equal(sum('sales'), 18910);
  assert.equal(sum('card'), 3200);
  assert.equal(r.money_left.card, 3200);
  assert.equal(r.money_left.cash, 410);
});
