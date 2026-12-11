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
  const pays = db.prepare('SELECT amount, from_drawer, source FROM supplier_payments WHERE supplier_id = ? ORDER BY id').all(s.id).map((x) => ({ ...x }));
  assert.deepEqual(pays, [{ amount: 4700, from_drawer: 0, source: 'month' }, { amount: 8300, from_drawer: 0, source: 'owner' }]);
  const { today } = require('../server/util');
  const r = await (await fetch(base + `/reports/finance?from=${today()}&to=${today()}`, { headers: { cookie } })).json();
  assert.equal(r.money_left.supplier_out, 4700);
});
