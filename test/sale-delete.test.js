'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../server/db');
const { createApp } = require('../server/app');

let server, base;
before(async () => {
  server = createApp(open(':memory:')).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());
function client() {
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b ?? {}), del: (p) => call('DELETE', p) };
}


const tick = () => new Promise((r) => setTimeout(r, 1100));

test('deleting an invoice puts stock back and takes its money out', async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const p = (await admin.post('/products', { name: 'Cable', sell_price: 100, initial_qty: 10 })).data;
  const s1 = (await admin.post('/sales', { items: [{ product_id: p.id, qty: 3 }], payment_method: 'cash', paid: 300 })).data;
  const s2 = (await admin.post('/sales', { items: [{ product_id: p.id, qty: 2 }], payment_method: 'cash', paid: 200 })).data;
  const sid = s1.id ?? s1.sale?.id;
  // Return 1 of the first sale, then close the drawer counting exactly
  const full = (await admin.get(`/sales/${sid}`)).data;
  await admin.post(`/sales/${sid}/return`, { items: [{ sale_item_id: full.items[0].id, qty: 1 }] });
  assert.equal((await admin.get(`/products/${p.id}`)).data.qty, 6);
  const expected = (await admin.get('/drawer')).data.expected; // 300 + 200 − 100
  assert.equal(expected, 400);
  await admin.post('/drawer/close', { counted: 400 });
  await tick();

  // Staff can't delete
  await admin.post('/users', { username: 'cc', full_name: 'كاشير', role: 'cashier', password: '123456' });
  const c = client(); await c.post('/auth/login', { username: 'cc', password: '123456' });
  assert.equal((await c.del(`/sales/${sid}`)).status, 403);

  const r = await admin.del(`/sales/${sid}?reason=${encodeURIComponent('غلط')}`);
  assert.equal(r.status, 200);
  assert.equal((await admin.get(`/sales/${sid}`)).status, 404);
  // The 2 still out come back (the returned one was back already)
  assert.equal((await admin.get(`/products/${p.id}`)).data.qty, 8);
  // That closing now expected 200 → counted 400 shows 200 extra; the open drawer is untouched
  const d = (await admin.get('/drawer')).data;
  assert.equal(d.closings[0].expected, 200);
  assert.equal(d.closings[0].diff, 200);
  assert.equal(d.expected, 400);
  assert.ok(s2);
});

test('fixing how an invoice was paid moves its money in or out of the drawer', async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const p = (await admin.post('/products', { name: 'Glass', sell_price: 80, initial_qty: 10 })).data;
  const a = (await admin.post('/sales', { items: [{ product_id: p.id, qty: 1 }], payment_method: 'instapay' })).data;
  const b = (await admin.post('/sales', { items: [{ product_id: p.id, qty: 2 }], payment_method: 'cash' })).data;
  const open0 = (await admin.get('/drawer')).data.expected;
  // Open drawer: InstaPay → cash adds 80
  let r = await admin.put(`/sales/${a.id}`, { payment_method: 'cash', customer_name: 'سيد' });
  assert.equal(r.status, 200);
  assert.equal(r.data.payment_method, 'cash');
  assert.equal(r.data.customer_name, 'سيد');
  assert.equal((await admin.get('/drawer')).data.expected, open0 + 80);
  // After closing: cash → InstaPay takes 160 off that closing, the new drawer doesn't move
  await admin.post('/drawer/close', { counted: open0 + 80 });
  await tick();
  const c0 = (await admin.get('/drawer')).data;
  r = await admin.put(`/sales/${b.id}`, { payment_method: 'instapay' });
  const c1 = (await admin.get('/drawer')).data;
  assert.equal(c1.closings[0].expected, c0.closings[0].expected - 160);
  assert.equal(c1.closings[0].diff, c0.closings[0].diff + 160);
  assert.equal(c1.expected, c0.expected);
  assert.equal((await admin.put(`/sales/${b.id}`, { payment_method: 'bitcoin' })).status, 400);
});

test('repair money counts with sales on the home page and in the report', async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const before = (await admin.get('/dashboard')).data.today;
  const r = await admin.post('/repairs', { customer_name: 'أحمد', customer_phone: '01011112222', device: 'iPhone 12', problem: 'شاشة', deposit: 200 });
  assert.equal(r.status, 201);
  const after = (await admin.get('/dashboard')).data.today;
  assert.equal(after.total, before.total + 200);
  assert.equal(after.repairs.count, 1);
  assert.equal(after.by_method.cash.total, (before.by_method.cash?.total || 0) + 200);
  const { today } = require('../server/util');
  const rep = (await admin.get(`/reports/finance?from=${today()}&to=${today()}`)).data;
  const day = rep.simple_days.find((x) => x.day === today());
  assert.equal(day.repairs_total, 200);
  assert.ok(day.sales >= 200);
});

test('editing everything on an invoice: lines, discount, date — stock and the drawer follow', async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const a = (await admin.post('/products', { name: 'Edit A', sell_price: 100, initial_qty: 10 })).data;
  const b = (await admin.post('/products', { name: 'Edit B', sell_price: 50, initial_qty: 10 })).data;
  const s = (await admin.post('/sales', { items: [{ product_id: a.id, qty: 2 }], payment_method: 'cash' })).data;
  const qty = async (id) => (await admin.get(`/products/${id}`)).data.qty;
  assert.equal(await qty(a.id), 8);
  const open0 = (await admin.get('/drawer')).data.expected;
  // 1 of A at 120, 3 of B, a 20 discount
  let r = await admin.put(`/sales/${s.id}`, { items: [{ product_id: a.id, qty: 1, unit_price: 120 }, { product_id: b.id, qty: 3 }], discount: 20 });
  assert.equal(r.status, 200);
  assert.equal(r.data.total, 120 + 150 - 20);
  assert.equal(r.data.invoice_no, s.invoice_no);
  assert.equal(r.data.items.length, 2);
  assert.equal(await qty(a.id), 9);
  assert.equal(await qty(b.id), 7);
  assert.equal((await admin.get('/drawer')).data.expected, open0 - 200 + 250);
  // More than in stock: refused, nothing changed
  assert.equal((await admin.put(`/sales/${s.id}`, { items: [{ product_id: b.id, qty: 99 }] })).status, 400);
  assert.equal(await qty(b.id), 7);
  // Move it back into a closed day: that closing gets its 250, the open drawer loses it
  await tick(); await tick(); await tick();
  await admin.post('/drawer/close', { counted: 0 });
  await tick();
  const c0 = (await admin.get('/drawer')).data.closings[0];
  const before = c0.opened_at || '2026-01-01 00:00:00';
  const when = new Date(Date.parse(c0.closed_at.replace(' ', 'T')) - 2000);
  const p = (x) => String(x).padStart(2, '0');
  const stamp = `${when.getFullYear()}-${p(when.getMonth() + 1)}-${p(when.getDate())} ${p(when.getHours())}:${p(when.getMinutes())}:${p(when.getSeconds())}`;
  assert.ok(stamp > before);
  r = await admin.put(`/sales/${s.id}`, { created_at: stamp, payment_method: 'card' });
  assert.equal(r.status, 200);
  const c1 = (await admin.get('/drawer')).data.closings[0];
  assert.equal(c1.expected, c0.expected - 250); // was cash in that closing, now card
});

test("a repair's outside cost comes off the drawer, once (not twice from the profit)", async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const r = (await admin.post('/repairs', { customer_name: 'سيد', customer_phone: '01022223333', device: 'Oppo', problem: 'شاشة' })).data;
  const d0 = (await admin.get('/drawer')).data.expected;
  assert.equal((await admin.put(`/repairs/${r.id}`, { price: 800, extra_cost: 485 })).status, 200);
  assert.equal((await admin.get('/drawer')).data.expected, d0 - 485);
  await admin.put(`/repairs/${r.id}`, { extra_cost: 300 });
  assert.equal((await admin.get('/drawer')).data.expected, d0 - 300);
  const { today } = require('../server/util');
  const day = (await admin.get(`/reports/finance?from=${today()}&to=${today()}`)).data;
  assert.ok(!day.expenses.some((e) => e.category === 'صيانة — تكاليف خارجية'));
  assert.ok(day.simple_days.find((x) => x.day === today()).expenses >= 300);
  await admin.put(`/repairs/${r.id}`, { extra_cost: 0 });
  assert.equal((await admin.get('/drawer')).data.expected, d0);
});

test('a repair payment can be switched to Visa; the drawer follows', async () => {
  const admin = client();
  await admin.post('/auth/login', { username: 'admin', password: 'admin123' });
  const r = (await admin.post('/repairs', { customer_name: 'دعاء', customer_phone: '01206340607', device: 'iPhone 14 Pro', problem: 'ضهر', deposit: 1400 })).data;
  const d0 = (await admin.get('/drawer')).data.expected;
  const pid = r.payments[0].id;
  const x = await admin.put(`/repairs/${r.id}/payments/${pid}`, { method: 'card' });
  assert.equal(x.status, 200);
  assert.equal(x.data.payments[0].method, 'card');
  assert.equal((await admin.get('/drawer')).data.expected, d0 - 1400);
});
