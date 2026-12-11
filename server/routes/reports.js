'use strict';
const { requireAuth, requirePerm, can } = require('../auth');
const { round2, dateRange, today } = require('../util');
const { DUE_SQL, drawerNow, lateInstallments, openDays } = require('../money');

/*
 * Money rules used everywhere:
 *  - Net revenue of an item = line_total × (sale.total / sale.subtotal)  (invoice discount spread over items)
 *  - Profit = net revenue − unit_cost × qty
 *  - Returns are counted on the day they happen (amount and cost both reversed).
 */
const NET = 'si.line_total * (CASE WHEN s.subtotal > 0 THEN s.total / s.subtotal ELSE 0 END)';

module.exports = function reportRoutes(api, db) {
  api.get('/reports/sales', requirePerm('reports.view'), (req, res) => {
    const { from, to } = dateRange(req.query);
    const userId = req.query.user_id ? Number(req.query.user_id) : null;
    const userSql = userId ? 'AND s.user_id = ?' : '';
    const base = (extra = []) => (userId ? [from, to, userId, ...extra] : [from, to, ...extra]);
    const inRange = `bday(s.created_at) BETWEEN ? AND ? ${userSql}`;

    const totals = db.prepare(`
      SELECT COUNT(*) AS invoices, COALESCE(SUM(s.total), 0) AS gross, COALESCE(SUM(s.discount), 0) AS discounts
      FROM sales s WHERE ${inRange}`).get(...base());
    const cost = db.prepare(`
      SELECT COALESCE(SUM(si.unit_cost * si.qty), 0) AS cost, COALESCE(SUM(si.qty), 0) AS units
      FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE ${inRange}`).get(...base());
    const rets = db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(r.amount), 0) AS amount, COALESCE(SUM(r.cost), 0) AS cost
      FROM returns r ${userId ? 'JOIN sales s ON s.id = r.sale_id' : ''}
      WHERE bday(r.created_at) BETWEEN ? AND ? ${userId ? 'AND s.user_id = ?' : ''}`).get(...base());

    const net = totals.gross - rets.amount;
    const profit = net - (cost.cost - rets.cost);

    const byDay = db.prepare(`
      SELECT bday(s.created_at) AS day, COUNT(*) AS invoices, SUM(s.total) AS total
      FROM sales s WHERE ${inRange} GROUP BY day ORDER BY day`).all(...base());
    const profitByDay = Object.fromEntries(db.prepare(`
      SELECT bday(s.created_at) AS day, SUM(${NET} - si.unit_cost * si.qty) AS profit
      FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE ${inRange} GROUP BY day`).all(...base())
      .map((r) => [r.day, r.profit]));
    byDay.forEach((d) => { d.profit = round2(profitByDay[d.day] || 0); d.total = round2(d.total); });

    const byUser = db.prepare(`
      SELECT u.id, u.full_name, COUNT(*) AS invoices, SUM(s.total) AS total,
        SUM((SELECT SUM(${NET} - si.unit_cost * si.qty) FROM sale_items si WHERE si.sale_id = s.id)) AS profit
      FROM sales s JOIN users u ON u.id = s.user_id WHERE ${inRange}
      GROUP BY u.id ORDER BY total DESC`).all(...base());

    const byPayment = db.prepare(`
      SELECT s.payment_method AS method, COUNT(*) AS invoices, SUM(s.total) AS total
      FROM sales s WHERE ${inRange} GROUP BY s.payment_method ORDER BY total DESC`).all(...base());

    const topProducts = db.prepare(`
      SELECT si.product_id, si.name, SUM(si.qty) AS qty, SUM(${NET}) AS revenue, SUM(${NET} - si.unit_cost * si.qty) AS profit
      FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE ${inRange}
      GROUP BY COALESCE(si.product_id, 'n:' || LOWER(TRIM(si.name))) ORDER BY revenue DESC LIMIT 20`).all(...base());

    const byCategory = db.prepare(`
      SELECT CASE WHEN si.product_id IS NULL THEN 'منتجات لسه مش متسجلة' ELSE COALESCE(c.name, 'بدون قسم') END AS category, SUM(si.qty) AS qty, SUM(${NET}) AS revenue,
             SUM(${NET} - si.unit_cost * si.qty) AS profit
      FROM sale_items si JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id LEFT JOIN categories c ON c.id = p.category_id
      WHERE ${inRange} GROUP BY (si.product_id IS NULL), c.id ORDER BY revenue DESC`).all(...base());

    const r2 = (rows, keys) => rows.map((r) => { keys.forEach((k) => { r[k] = round2(r[k] || 0); }); return r; });
    res.json({
      from, to,
      totals: {
        invoices: totals.invoices,
        units: cost.units,
        gross: round2(totals.gross),
        discounts: round2(totals.discounts),
        returns: round2(rets.amount),
        returns_count: rets.count,
        net: round2(net),
        cost: round2(cost.cost - rets.cost),
        profit: round2(profit),
        avg_invoice: totals.invoices ? round2(totals.gross / totals.invoices) : 0,
      },
      by_day: byDay,
      by_user: r2(byUser, ['total', 'profit']),
      by_payment: r2(byPayment, ['total']),
      top_products: r2(topProducts, ['revenue', 'profit']),
      by_category: r2(byCategory, ['revenue', 'profit']),
    });
  });

  api.get('/reports/inventory', requirePerm('reports.view'), (_req, res) => {
    const byCategory = db.prepare(`
      SELECT COALESCE(c.name, 'بدون قسم') AS category, COUNT(p.id) AS products, SUM(p.qty) AS qty,
             SUM(p.qty * p.cost_price) AS cost_value, SUM(p.qty * p.sell_price) AS sell_value
      FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.active = 1 GROUP BY c.id ORDER BY cost_value DESC`).all();
    const low = db.prepare(`
      SELECT p.id, p.name, p.brand, p.qty, p.min_qty, c.name AS category_name
      FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.active = 1 AND p.qty <= p.min_qty ORDER BY p.qty, p.name`).all();
    const stale = db.prepare(`
      SELECT p.id, p.name, p.qty, p.qty * p.cost_price AS cost_value,
        (SELECT MAX(s.created_at) FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE si.product_id = p.id) AS last_sold
      FROM products p WHERE p.active = 1 AND p.qty > 0
      AND NOT EXISTS (SELECT 1 FROM sale_items si JOIN sales s ON s.id = si.sale_id
                      WHERE si.product_id = p.id AND s.created_at >= datetime('now','localtime','-60 days'))
      ORDER BY cost_value DESC LIMIT 50`).all();
    const sum = (k) => round2(byCategory.reduce((s, r) => s + (r[k] || 0), 0));
    byCategory.forEach((r) => { r.cost_value = round2(r.cost_value || 0); r.sell_value = round2(r.sell_value || 0); });
    res.json({
      totals: { products: sum('products'), qty: sum('qty'), cost_value: sum('cost_value'), sell_value: sum('sell_value') },
      by_category: byCategory,
      low_stock: low,
      stale: stale.map((r) => ({ ...r, cost_value: round2(r.cost_value) })),
    });
  });

  api.get('/reports/movements', requirePerm('reports.view'), (req, res) => {
    const { from, to } = dateRange(req.query);
    const type = ['purchase', 'sale', 'return', 'adjust', 'stocktake'].includes(req.query.type) ? req.query.type : null;
    res.json(db.prepare(`
      SELECT m.*, p.name AS product_name, u.full_name AS user_name
      FROM stock_movements m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.user_id
      WHERE bday(m.created_at) BETWEEN ? AND ? ${type ? 'AND m.type = ?' : ''}
      ORDER BY m.id DESC LIMIT 1000`).all(...(type ? [from, to, type] : [from, to])));
  });

  /** Maintenance: revenue/profit counted on delivery day; cash counted on payment day. */
  api.get('/reports/repairs', requirePerm('reports.view'), (req, res) => {
    const { from, to } = dateRange(req.query);
    const delivered = `r.status = 'delivered' AND bday(r.delivered_at) BETWEEN ? AND ?`;
    const PARTS = '(SELECT COALESCE(SUM(qty * unit_cost), 0) FROM repair_parts WHERE repair_id = r.id)';
    const t = db.prepare(`
      SELECT COUNT(*) AS delivered,
             SUM(CASE WHEN r.outcome = 'repaired' THEN 1 ELSE 0 END) AS repaired,
             COALESCE(SUM(r.price), 0) AS revenue,
             COALESCE(SUM(${PARTS}), 0) AS parts_cost,
             COALESCE(SUM(r.extra_cost), 0) AS extra_cost
      FROM repairs r WHERE ${delivered}`).get(from, to);
    const received = db.prepare('SELECT COUNT(*) AS n FROM repairs WHERE bday(created_at) BETWEEN ? AND ?').get(from, to).n;
    const cash = db.prepare(`SELECT method, SUM(amount) AS total, COUNT(*) AS count FROM repair_payments
                             WHERE bday(created_at) BETWEEN ? AND ? GROUP BY method ORDER BY total DESC`).all(from, to);
    const byTech = db.prepare(`
      SELECT COALESCE(u.full_name, 'بدون فني') AS full_name, COUNT(*) AS delivered,
             SUM(CASE WHEN r.outcome = 'repaired' THEN 1 ELSE 0 END) AS repaired,
             COALESCE(SUM(r.price), 0) AS revenue,
             COALESCE(SUM(COALESCE(r.price, 0) - ${PARTS} - r.extra_cost), 0) AS profit
      FROM repairs r LEFT JOIN users u ON u.id = r.technician_id WHERE ${delivered}
      GROUP BY r.technician_id ORDER BY revenue DESC`).all(from, to);
    const open = db.prepare("SELECT status, COUNT(*) AS n FROM repairs WHERE status <> 'delivered' GROUP BY status").all();
    const dues = db.prepare(`
      SELECT r.id, r.ticket_no, r.customer_name, r.customer_phone, r.device, r.delivered_at,
             COALESCE(r.price, 0) - COALESCE((SELECT SUM(amount) FROM repair_payments WHERE repair_id = r.id), 0) AS due
      FROM repairs r WHERE r.status = 'delivered' AND due > 0.004 ORDER BY r.delivered_at DESC LIMIT 100`).all();
    const deposits = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM repair_payments p JOIN repairs r ON r.id = p.repair_id
                                 WHERE r.status <> 'delivered'`).get().s;
    res.json({
      from, to,
      totals: {
        received, delivered: t.delivered, repaired: t.repaired || 0,
        revenue: round2(t.revenue), parts_cost: round2(t.parts_cost), extra_cost: round2(t.extra_cost),
        profit: round2(t.revenue - t.parts_cost - t.extra_cost),
        cash_in: round2(cash.reduce((s, c) => s + c.total, 0)),
        deposits_held: round2(deposits),
        dues: round2(dues.reduce((s, d) => s + d.due, 0)),
      },
      cash: cash.map((c) => ({ ...c, total: round2(c.total) })),
      by_technician: byTech.map((x) => ({ ...x, revenue: round2(x.revenue), profit: round2(x.profit) })),
      open,
      dues: dues.map((d) => ({ ...d, due: round2(d.due) })),
    });
  });

  /**
   * The whole picture: profit from sales and repairs, minus expenses = what the shop really made.
   * Plus money owed to us (customers) and by us (suppliers).
   */
  api.get('/reports/finance', requirePerm('reports.view'), (req, res) => {
    const { from, to } = dateRange(req.query);
    const salesProfit = db.prepare(`SELECT COALESCE(SUM(${NET} - si.unit_cost * si.qty), 0) AS p, COALESCE(SUM(${NET}), 0) AS revenue
      FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE bday(s.created_at) BETWEEN ? AND ?`).get(from, to);
    const rets = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(cost), 0) AS cost FROM returns
      WHERE bday(created_at) BETWEEN ? AND ?`).get(from, to);
    const PARTS = '(SELECT COALESCE(SUM(qty * unit_cost), 0) FROM repair_parts WHERE repair_id = r.id)';
    const rep = db.prepare(`SELECT COALESCE(SUM(r.price), 0) AS revenue, COALESCE(SUM(COALESCE(r.price, 0) - ${PARTS} - r.extra_cost), 0) AS p
      FROM repairs r WHERE r.status = 'delivered' AND bday(r.delivered_at) BETWEEN ? AND ?`).get(from, to);
    // A repair's outside cost is already taken off the repair's profit: not counted again here
    const expenses = db.prepare(`SELECT category, SUM(amount) AS total, COUNT(*) AS count FROM expenses
      WHERE bday(created_at) BETWEEN ? AND ? AND repair_id IS NULL GROUP BY category ORDER BY total DESC`).all(from, to);
    const expByDay = Object.fromEntries(db.prepare(`SELECT bday(created_at) AS day, SUM(amount) AS t FROM expenses
      WHERE bday(created_at) BETWEEN ? AND ? AND repair_id IS NULL GROUP BY day`).all(from, to).map((r) => [r.day, r.t]));
    const salesByDay = Object.fromEntries(db.prepare(`SELECT bday(s.created_at) AS day, SUM(${NET} - si.unit_cost * si.qty) AS p
      FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE bday(s.created_at) BETWEEN ? AND ? GROUP BY day`).all(from, to).map((r) => [r.day, r.p]));
    const repByDay = Object.fromEntries(db.prepare(`SELECT bday(r.delivered_at) AS day, SUM(COALESCE(r.price, 0) - ${PARTS} - r.extra_cost) AS p
      FROM repairs r WHERE r.status = 'delivered' AND bday(r.delivered_at) BETWEEN ? AND ? GROUP BY day`).all(from, to).map((r) => [r.day, r.p]));
    const retByDay = Object.fromEntries(db.prepare(`SELECT bday(created_at) AS day, SUM(amount - cost) AS p FROM returns
      WHERE bday(created_at) BETWEEN ? AND ? GROUP BY day`).all(from, to).map((r) => [r.day, r.p]));
    const days = [...new Set([...Object.keys(expByDay), ...Object.keys(salesByDay), ...Object.keys(repByDay), ...Object.keys(retByDay)])].sort();
    const byDay = days.map((day) => {
      const gross = (salesByDay[day] || 0) - (retByDay[day] || 0) + (repByDay[day] || 0);
      return { day, profit: round2(gross), expenses: round2(expByDay[day] || 0), net: round2(gross - (expByDay[day] || 0)) };
    });
    const purchases = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS t FROM purchases WHERE bday(created_at) BETWEEN ? AND ?').get(from, to);
    const collected = db.prepare('SELECT COALESCE(SUM(amount), 0) AS t FROM sale_payments WHERE bday(created_at) BETWEEN ? AND ?').get(from, to).t;
    const receivable = db.prepare(`SELECT COALESCE(SUM(${DUE_SQL}), 0) AS t, COUNT(*) AS n FROM sales s WHERE ${DUE_SQL} > 0`).get();
    const payable = db.prepare(`SELECT COALESCE(SUM(b), 0) AS t, COUNT(*) AS n FROM (
      SELECT (COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id), 0)
            - COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = s.id), 0)) AS b FROM suppliers s) WHERE b > 0.004`).get();
    // Money that came in, by how it was paid (to check against the card machine, InstaPay, wallets)
    const IN = `SELECT CASE WHEN payment_method = 'installment' THEN 'cash' ELSE payment_method END AS method, bday(created_at) AS day, MIN(paid, total) AS amount
        FROM sales WHERE bday(created_at) BETWEEN ? AND ? AND MIN(paid, total) > 0
      UNION ALL SELECT method, bday(created_at), amount FROM sale_payments WHERE bday(created_at) BETWEEN ? AND ?
      UNION ALL SELECT method, bday(created_at), amount FROM repair_payments WHERE bday(created_at) BETWEEN ? AND ?`;
    const rng = [from, to, from, to, from, to];
    const payments = db.prepare(`SELECT method, COUNT(*) AS count, SUM(amount) AS total FROM (${IN}) GROUP BY method ORDER BY total DESC`).all(...rng)
      .map((r) => ({ ...r, total: round2(r.total) }));
    const methodDays = db.prepare(`SELECT method, day, COUNT(*) AS count, SUM(amount) AS total FROM (${IN}) WHERE method <> 'cash' GROUP BY method, day ORDER BY day DESC`).all(...rng)
      .map((r) => ({ ...r, total: round2(r.total) }));
    const refunds = round2(db.prepare('SELECT COALESCE(SUM(COALESCE(cash_out, amount)), 0) AS t FROM returns WHERE bday(created_at) BETWEEN ? AND ?').get(from, to).t);
    const sp = salesProfit.p - (rets.amount - rets.cost);
    const exp = expenses.reduce((a, e) => a + e.total, 0);
    // Simple day-by-day, like the owner's own sheet: sales, how it was paid, expenses, and the cash left
    const simple = {};
    const dayRow = (d) => (simple[d] ||= { day: d, sales: 0, invoices: 0, repairs: 0, repairs_total: 0, cash: 0, card: 0, instapay: 0, wallet: 0, expenses: 0, drawer_out: 0, adjust: 0 });
    for (const r of db.prepare(`SELECT bday(created_at) AS d, SUM(total - returned_total) AS t, COUNT(*) AS n FROM sales WHERE bday(created_at) BETWEEN ? AND ? GROUP BY d`).all(from, to)) {
      Object.assign(dayRow(r.d), { sales: round2(r.t), invoices: r.n });
    }
    for (const r of db.prepare('SELECT bday(created_at) AS d, SUM(amount) AS t, COUNT(DISTINCT repair_id) AS n FROM repair_payments WHERE bday(created_at) BETWEEN ? AND ? GROUP BY d').all(from, to)) {
      const row = dayRow(r.d); row.sales = round2(row.sales + r.t); row.repairs = r.n; row.repairs_total = round2(r.t);
    }
    for (const r of db.prepare(`SELECT method, day, SUM(amount) AS t FROM (${IN}) GROUP BY method, day`).all(...rng)) {
      const row = dayRow(r.day);
      if (r.method in row) row[r.method] = round2(row[r.method] + r.t);
    }
    for (const r of db.prepare(`SELECT bday(r.created_at) AS d, SUM(COALESCE(r.cash_out, r.amount)) AS t FROM returns r JOIN sales s ON s.id = r.sale_id
        WHERE s.payment_method IN ('cash','installment') AND bday(r.created_at) BETWEEN ? AND ? GROUP BY d`).all(from, to)) {
      const row = dayRow(r.d); row.cash = round2(row.cash - r.t);
    }
    for (const r of db.prepare('SELECT bday(created_at) AS d, SUM(amount) AS t, SUM(CASE WHEN from_drawer = 1 THEN amount ELSE 0 END) AS dr FROM expenses WHERE bday(created_at) BETWEEN ? AND ? GROUP BY d').all(from, to)) {
      Object.assign(dayRow(r.d), { expenses: round2(r.t), drawer_out: round2(r.dr) });
    }
    for (const r of db.prepare('SELECT bday(created_at) AS d, SUM(amount) AS t FROM supplier_payments WHERE from_drawer = 1 AND bday(created_at) BETWEEN ? AND ? GROUP BY d').all(from, to)) {
      const row = dayRow(r.d); row.drawer_out = round2(row.drawer_out + r.t);
    }
    // Corrections ("تعديل") the owner made to match the books
    for (const r of db.prepare("SELECT bday(created_at) AS d, SUM(CASE WHEN kind = 'in' THEN amount ELSE -amount END) AS t FROM cash_moves WHERE note LIKE 'تعديل%' AND bday(created_at) BETWEEN ? AND ? GROUP BY d").all(from, to)) {
      dayRow(r.d).adjust = round2(r.t);
    }
    // Days in the owner's book: its figure is the day (cash + Visa, after the day's drawer expenses)
    const bookRows = Object.fromEntries(db.prepare('SELECT day, total, card FROM day_book WHERE day BETWEEN ? AND ?').all(from, to).map((b) => [b.day, b]));
    const book = Object.fromEntries(Object.entries(bookRows).map(([d, b]) => [d, b.total]));
    for (const d of Object.keys(book)) dayRow(d);
    const outsideByDay = Object.fromEntries(db.prepare('SELECT bday(created_at) AS d, SUM(amount) AS t FROM expenses WHERE from_drawer = 0 AND bday(created_at) BETWEEN ? AND ? GROUP BY d')
      .all(from, to).map((r) => [r.d, round2(r.t)]));
    const simpleDays = Object.values(simple).sort((a, b) => a.day.localeCompare(b.day))
      .map((r) => {
        if (book[r.day] === undefined) return { ...r, cash_net: round2(r.cash - r.drawer_out + r.adjust) };
        // Visa: what the book puts on the machine, plus any card payment still recorded that day
        const card = round2(bookRows[r.day].card + r.card + r.wallet + r.instapay);
        const cash = round2(book[r.day] - card);
        return { ...r, book: true, sales: round2(book[r.day]), card, wallet: 0, instapay: 0, cash, expenses: outsideByDay[r.day] || 0, drawer_out: 0, adjust: 0, cash_net: cash };
      });
    // What's left with the owner for the period: the cash the days left, minus month expenses paid in cash;
    // the card (Visa) and InstaPay money, minus what was paid out of them
    const outside = Object.fromEntries(db.prepare(`SELECT paid_with AS w, SUM(amount) AS t FROM expenses WHERE from_drawer = 0 AND bday(created_at) BETWEEN ? AND ? GROUP BY paid_with`)
      .all(from, to).map((r) => [r.w || 'cash', round2(r.t)]));
    const sumDays = (k) => round2(simpleDays.reduce((a, x) => a + (x[k] || 0), 0));
    // Paid to suppliers from the month's money (not the drawer, not the owner's pocket)
    const supMonth = round2(db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM supplier_payments WHERE from_drawer = 0 AND COALESCE(source, 'month') = 'month' AND bday(created_at) BETWEEN ? AND ?").get(from, to).t);
    const moneyLeft = {
      supplier_out: supMonth,
      cash_in: sumDays('cash_net'), cash_out: round2((outside.cash || 0) + supMonth),
      card_in: sumDays('card'), card_out: outside.card || 0,
      instapay_in: round2(sumDays('instapay') + sumDays('wallet')), instapay_out: outside.instapay || 0,
    };
    // Each expense comes out of where it was paid from: the month's cash, or the Visa money
    moneyLeft.spent = round2(moneyLeft.cash_out + moneyLeft.card_out);
    moneyLeft.from_card = moneyLeft.card_out;
    moneyLeft.from_cash = moneyLeft.cash_out;
    moneyLeft.card = round2(moneyLeft.card_in - moneyLeft.card_out);
    moneyLeft.cash = round2(moneyLeft.cash_in - moneyLeft.cash_out);
    moneyLeft.total = round2(moneyLeft.cash + moneyLeft.card);
    moneyLeft.instapay = round2(moneyLeft.instapay_in - moneyLeft.instapay_out);
    res.json({
      from, to,
      totals: {
        sales_revenue: round2(salesProfit.revenue - rets.amount), sales_profit: round2(sp), sales_cost: round2(salesProfit.revenue - rets.amount - sp), refunds,
        repairs_revenue: round2(rep.revenue), repairs_profit: round2(rep.p),
        expenses: round2(exp), net_profit: round2(sp + rep.p - exp),
        purchases: round2(purchases.t), purchases_count: purchases.n, collected: round2(collected),
        receivable: round2(receivable.t), receivable_count: receivable.n,
        payable: round2(payable.t), payable_count: payable.n,
        late_installments: round2(lateInstallments(db).reduce((a, i) => a + i.left, 0)),
      },
      expenses: expenses.map((e) => ({ ...e, total: round2(e.total) })),
      payments, method_days: methodDays, simple_days: simpleDays, money_left: moneyLeft,
      by_day: byDay,
    });
  });

  /** Home screen numbers. Cashiers see only their own sales and no profit. */
  api.get('/dashboard', requireAuth, (req, res) => {
    const all = can(req.user, 'sales.view_all');
    const mine = all ? '' : 'AND s.user_id = ?';
    const args = all ? [today()] : [today(), req.user.id];
    const t = db.prepare(`SELECT COUNT(*) AS invoices, COALESCE(SUM(total), 0) AS total FROM sales s
                          WHERE bday(s.created_at) = ? ${mine}`).get(...args);
    const out = { today: { invoices: t.invoices, total: round2(t.total) } };
    // Today's sales by how they were paid (card money doesn't sit in the drawer)
    out.today.by_method = Object.fromEntries(db.prepare(`SELECT s.payment_method AS m, COUNT(*) AS n, COALESCE(SUM(s.total), 0) AS total FROM sales s
      WHERE bday(s.created_at) = ? ${mine} GROUP BY s.payment_method`).all(...args).map((r) => [r.m, { count: r.n, total: round2(r.total) }]));
    // Repairs count as sales too: money taken on repairs today, by how it was paid
    const rmine = all ? '' : 'AND user_id = ?';
    const rp = db.prepare(`SELECT method AS m, COUNT(DISTINCT repair_id) AS n, COALESCE(SUM(amount), 0) AS total FROM repair_payments
      WHERE bday(created_at) = ? ${rmine} GROUP BY method`).all(...args);
    out.today.repairs = { count: new Set(db.prepare(`SELECT DISTINCT repair_id FROM repair_payments WHERE bday(created_at) = ? ${rmine}`).all(...args).map((r) => r.repair_id)).size,
      total: round2(rp.reduce((a, r) => a + r.total, 0)) };
    out.today.total = round2(out.today.total + out.today.repairs.total);
    for (const r of rp) {
      const cur = out.today.by_method[r.m] || { count: 0, total: 0 };
      out.today.by_method[r.m] = { count: cur.count + r.n, total: round2(cur.total + r.total) };
    }
    if (can(req.user, 'reports.view')) {
      const p = db.prepare(`SELECT COALESCE(SUM(${NET} - si.unit_cost * si.qty), 0) AS profit
                            FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE bday(s.created_at) = ?`).get(today());
      const r = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(cost), 0) AS cost
                            FROM returns WHERE bday(created_at) = ?`).get(today());
      out.today.returns = round2(r.amount);
      const rep = db.prepare(`SELECT COALESCE(SUM(COALESCE(r.price, 0) - (SELECT COALESCE(SUM(qty * unit_cost), 0) FROM repair_parts WHERE repair_id = r.id) - r.extra_cost), 0) AS p FROM repairs r
                              WHERE r.status = 'delivered' AND bday(r.delivered_at) = ?`).get(today()).p;
      out.today.profit = round2(p.profit - (r.amount - r.cost) + rep);
      out.week = db.prepare(`SELECT day, SUM(total) AS total FROM (SELECT bday(created_at) AS day, total FROM sales
                             UNION ALL SELECT bday(created_at), amount FROM repair_payments) WHERE day >= ? GROUP BY day ORDER BY day`).all(new Date(Date.parse(`${today()}T12:00:00Z`) - 6 * 864e5).toISOString().slice(0, 10))
        .map((d) => ({ day: d.day, total: round2(d.total) }));
    }
    if (can(req.user, 'products.view')) {
      out.low_stock = db.prepare('SELECT COUNT(*) AS n FROM products WHERE active = 1 AND qty <= min_qty').get().n;
      out.products = db.prepare('SELECT COUNT(*) AS n FROM products WHERE active = 1').get().n;
    }
    if (can(req.user, 'repairs.view')) {
      const r = db.prepare(`SELECT
          SUM(CASE WHEN status <> 'delivered' THEN 1 ELSE 0 END) AS open,
          SUM(CASE WHEN status IN ('ready','not_repaired') THEN 1 ELSE 0 END) AS ready,
          SUM(CASE WHEN bday(created_at) = ? THEN 1 ELSE 0 END) AS received_today
        FROM repairs`).get(today());
      out.repairs = { open: r.open || 0, ready: r.ready || 0, received_today: r.received_today || 0 };
      if (can(req.user, 'repairs.cash')) {
        out.repairs.cash_today = round2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM repair_payments WHERE bday(created_at) = ?').get(today()).s);
      }
    }
    if (can(req.user, 'expenses.view')) {
      out.expenses_today = round2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE bday(created_at) = ?').get(today()).s);
      const repCost = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE repair_id IS NOT NULL AND bday(created_at) = ?').get(today()).s;
      if (out.today.profit !== undefined) out.today.net = round2(out.today.profit - (out.expenses_today - repCost));
    }
    if (can(req.user, 'drawer.view')) out.drawer = drawerNow(db).expected;
    // Last time the drawer was closed (shown on the home page for whoever closes it)
    if (can(req.user, 'drawer.close')) {
      const c = db.prepare(`SELECT d.closed_at, d.counted, d.diff, u.full_name AS by FROM drawer_closings d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.id DESC LIMIT 1`).get();
      out.open_days = openDays(db);
      out.last_close = c ? { at: c.closed_at, by: c.by, ...(can(req.user, 'drawer.view') ? { counted: round2(c.counted), diff: round2(c.diff) } : {}) } : null;
    }
    if (can(req.user, 'customers.view')) {
      const late = lateInstallments(db);
      out.credit = {
        due: round2(db.prepare(`SELECT COALESCE(SUM(${DUE_SQL}), 0) AS t FROM sales s WHERE ${DUE_SQL} > 0`).get().t),
        late: round2(late.reduce((a, i) => a + i.left, 0)),
        late_count: new Set(late.map((i) => i.phone)).size,
      };
    }
    if (!can(req.user, 'sales.create')) {
      out.recent = [];
      return res.json(out);
    }
    out.recent = db.prepare(`
      SELECT s.id, s.invoice_no, s.total, s.status, s.payment_method, s.created_at, s.customer_name, u.full_name AS user_name
      FROM sales s JOIN users u ON u.id = s.user_id WHERE 1 = 1 ${mine} ORDER BY s.id DESC LIMIT 8`)
      .all(...(all ? [] : [req.user.id]));
    res.json(out);
  });
};
