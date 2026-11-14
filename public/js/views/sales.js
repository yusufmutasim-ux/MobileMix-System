import {
  api, can, icon, esc, money, n, fmtDate, modal, toast, toastErr, busy, debounce, todayStr,
  STATUS_PILLS, PAY_NAMES, COLLECT_METHODS, emptyRow, downloadCsv,
} from '../core.js';
import { printInvoice } from '../print.js';
import { payModal } from '../money-ui.js';

const INST_PILL = {
  paid: '<span class="pill pill-ok">اتدفع</span>',
  late: '<span class="pill pill-bad">متأخر</span>',
  open: '<span class="pill pill-gray">لسه</span>',
};

export const RANGES = {
  today: () => [todayStr(), todayStr()],
  yesterday: () => [todayStr(-1), todayStr(-1)],
  week: () => [todayStr(-6), todayStr()],
  month: () => { const t = todayStr(); return [t.slice(0, 8) + '01', t]; },
};
export const RANGE_NAMES = { today: 'النهارده', yesterday: 'امبارح', week: 'آخر 7 أيام', month: 'الشهر ده' };

export async function render(el, { query, actions }) {
  let [from, to] = RANGES.today();
  let rows = [];
  const users = can('sales.view_all') && can('reports.view') ? await api.get('/users/names') : [];

  actions.innerHTML = `<button class="btn btn-outline btn-sm" id="warranty">${icon('shield')} كشف ضمان</button>
    <button class="btn btn-outline btn-sm" id="csv">${icon('download')} تصدير Excel</button>`;

  el.innerHTML = `
    <div class="card">
      <div class="toolbar">
        <div class="search">${icon('search')}<input class="input" id="q" placeholder="رقم الفاتورة، تليفون العميل أو IMEI…"></div>
        <div class="seg" id="range">${Object.entries(RANGE_NAMES).map(([k, v]) => `<button data-r="${k}" class="${k === 'today' ? 'on' : ''}">${v}</button>`).join('')}</div>
        <input class="input num" type="date" id="from" value="${from}"> <input class="input num" type="date" id="to" value="${to}">
        <select class="input" id="method"><option value="">كل طرق الدفع</option>${Object.entries(PAY_NAMES).map(([k, v]) => `<option value="${k}" ${query.get('method') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        ${users.length ? `<select class="input" id="user"><option value="">كل الموظفين</option>${users.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select>` : ''}
      </div>
      <div class="grid grid-3" id="sum" style="margin-bottom:16px"></div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>الموظف</th><th>الدفع</th><th>القطع</th><th>الحالة</th><th class="end">الإجمالي</th></tr></thead>
        <tbody id="rows"></tbody>
      </table></div>
    </div>`;

  const $ = (s) => el.querySelector(s);

  async function load() {
    const p = new URLSearchParams();
    const q = $('#q').value.trim();
    if (q) p.set('q', q);
    else { p.set('from', from); p.set('to', to); }
    if ($('#user')?.value) p.set('user_id', $('#user').value);
    if ($('#method').value) p.set('method', $('#method').value);
    rows = await api.get('/sales?' + p);
    const total = rows.reduce((s, r) => s + r.total - r.returned_total, 0);
    $('#sum').innerHTML = `
      <div class="kpi bg-mint" style="min-height:0"><div class="label">صافي المبيعات</div><div class="value">${money(total)}</div></div>
      <div class="kpi bg-sky" style="min-height:0"><div class="label">عدد الفواتير</div><div class="value">${rows.length}</div></div>
      <div class="kpi bg-lavender" style="min-height:0"><div class="label">متوسط الفاتورة</div><div class="value">${money(rows.length ? total / rows.length : 0)}</div></div>`;
    $('#rows').innerHTML = rows.length ? rows.map((r) => `
      <tr class="click" data-id="${r.id}">
        <td><b class="num" style="font-weight:500">${esc(r.invoice_no)}</b></td>
        <td class="small">${fmtDate(r.created_at)}</td>
        <td>${esc(r.customer_name || '')}<div class="muted small num">${esc(r.customer_phone || '')}</div></td>
        <td>${esc(r.user_name)}</td>
        <td>${PAY_NAMES[r.payment_method] || r.payment_method}</td>
        <td class="num">${r.items_count}</td>
        <td>${STATUS_PILLS[r.status]}${r.due > 0 ? ' <span class="pill pill-warn">آجل</span>' : ''}</td>
        <td class="end">${money(r.total)}${r.due > 0 ? `<div class="small" style="color:var(--danger)">متبقي ${n(r.due)}</div>` : ''}${r.returned_total ? `<div class="small" style="color:var(--danger)">- ${n(r.returned_total)}</div>` : ''}</td>
      </tr>`).join('') : emptyRow(8, 'مفيش فواتير في الفترة دي');
  }

  $('#rows').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) openSale(tr.dataset.id, load);
  });
  $('#q').addEventListener('input', debounce(() => load().catch(toastErr), 300));
  $('#range').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    [from, to] = RANGES[b.dataset.r]();
    $('#from').value = from; $('#to').value = to;
    $('#range').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    load().catch(toastErr);
  });
  const onDate = () => {
    from = $('#from').value || todayStr(); to = $('#to').value || from;
    $('#range').querySelectorAll('button').forEach((x) => x.classList.remove('on'));
    load().catch(toastErr);
  };
  $('#from').addEventListener('change', onDate);
  $('#to').addEventListener('change', onDate);
  $('#user')?.addEventListener('change', () => load().catch(toastErr));
  $('#method').addEventListener('change', () => load().catch(toastErr));
  actions.querySelector('#warranty').addEventListener('click', () => warrantyModal());
  actions.querySelector('#csv').addEventListener('click', () => downloadCsv(`sales-${from}-${to}.csv`,
    ['الفاتورة', 'التاريخ', 'العميل', 'التليفون', 'الموظف', 'الدفع', 'الحالة', 'الإجمالي', 'مرتجع'],
    rows.map((r) => [r.invoice_no, r.created_at, r.customer_name, r.customer_phone, r.user_name, PAY_NAMES[r.payment_method], r.status, r.total, r.returned_total])));

  await load();
  if (query.get('open')) openSale(query.get('open'), load);
}

export async function openSale(id, onChange) {
  let sale;
  try { sale = await api.get('/sales/' + id); } catch (e) { return toastErr(e); }
  const canReturn = can('sales.return') && sale.status !== 'returned';
  await modal({
    title: `فاتورة <span class="num">${esc(sale.invoice_no)}</span> ${STATUS_PILLS[sale.status]}`,
    wide: true,
    body: `
      <div class="grid grid-3" style="gap:12px;margin-bottom:16px">
        <div><div class="muted small">التاريخ</div>${fmtDate(sale.created_at)}</div>
        <div><div class="muted small">الكاشير</div>${esc(sale.user_name)}</div>
        <div><div class="muted small">العميل</div>${esc(sale.customer_name || '—')} <span class="num">${esc(sale.customer_phone || '')}</span></div>
      </div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th class="end">الإجمالي</th></tr></thead>
        <tbody>${sale.items.map((i) => `<tr>
          <td>${esc(i.name)}${i.serial ? `<div class="muted small num">IMEI: ${esc(i.serial)}</div>` : ''}
              ${i.warranty_until ? `<div class="small">${icon('shield')} ضمان لحد <span class="num">${esc(i.warranty_until)}</span>${i.warranty_until < todayStr() ? ' <span class="pill pill-gray">خلص</span>' : ''}</div>` : ''}
              ${i.returned_qty ? `<span class="pill pill-bad">مرتجع ${i.returned_qty}</span>` : ''}</td>
          <td class="num">${i.qty}</td><td>${money(i.unit_price)}</td><td class="end">${money(i.line_total)}</td></tr>`).join('')}</tbody>
        <tfoot>
          ${sale.discount ? `<tr><td colspan="3">الخصم</td><td class="end">- ${money(sale.discount)}</td></tr>` : ''}
          <tr><td colspan="3">الإجمالي — ${PAY_NAMES[sale.payment_method] || ''}</td><td class="end">${money(sale.total)}</td></tr>
          ${sale.paid !== sale.total ? `<tr><td colspan="3">${sale.paid < sale.total ? 'المقدم' : 'المدفوع'}</td><td class="end">${money(sale.paid)}</td></tr>` : ''}
          ${sale.payments.length ? `<tr><td colspan="3">اتحصّل بعد كده</td><td class="end">${money(sale.payments.reduce((a, p) => a + p.amount, 0))}</td></tr>` : ''}
          ${sale.due > 0 ? `<tr><td colspan="3"><b style="color:var(--danger)">المتبقي على العميل</b></td><td class="end"><b style="color:var(--danger)">${money(sale.due)}</b></td></tr>` : ''}
        </tfoot>
      </table></div>
      ${sale.installments.length ? `<h4 style="margin:16px 0 8px">${icon('calendar')} الأقساط</h4>
        <div class="table-wrap"><table class="table"><thead><tr><th>القسط</th><th>الميعاد</th><th>المبلغ</th><th>المدفوع</th><th class="end">الحالة</th></tr></thead>
        <tbody>${sale.installments.map((i) => `<tr><td class="num">${i.seq}</td><td class="num">${esc(i.due_date)}</td><td>${money(i.amount)}</td><td>${money(i.paid)}</td><td class="end">${INST_PILL[i.state]}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${sale.payments.length ? `<h4 style="margin:16px 0 8px">المدفوعات</h4>
        ${sale.payments.map((p) => `<div class="small" style="padding:4px 0">${fmtDate(p.created_at)} — ${esc(p.user_name || '')} — <b>${money(p.amount)}</b> (${COLLECT_METHODS[p.method] || p.method})</div>`).join('')}` : ''}
      ${sale.notes ? `<p><span class="muted">ملاحظات:</span> ${esc(sale.notes)}</p>` : ''}
      ${sale.returns.length ? `<h4 style="margin:16px 0 8px">المرتجعات</h4>
        ${sale.returns.map((r) => `<div class="small" style="padding:4px 0">${fmtDate(r.created_at)} — ${esc(r.user_name)} — <b>${money(r.amount)}</b> ${r.reason ? `(${esc(r.reason)})` : ''}${r.cash_out != null && r.cash_out < r.amount - 0.004 ? ` <span class="muted">— اترجع كاش ${n(r.cash_out)} والباقي اتخصم من المتبقي</span>` : ''}</div>`).join('')}` : ''}`,
    foot: `${canReturn ? `<button class="btn btn-danger" data-return>${icon('undo')} مرتجع</button>` : ''}
      ${can('sales.return') ? `<button class="btn btn-outline" data-edit>${icon('edit')} تعديل</button>` : ''}
      ${can('sales.delete') ? `<button class="btn btn-ghost" data-delete style="color:var(--danger)">${icon('trash')} امسح الفاتورة</button>` : ''}
      ${sale.due > 0 && can('customers.pay') ? `<button class="btn btn-outline" data-pay>${icon('wallet')} تحصيل</button>` : ''}
      <span style="flex:1"></span>
      <button class="btn btn-outline" data-print="a4">${icon('print')} A4</button>
      <button class="btn btn-primary" data-print="80mm">${icon('print')} طباعة</button>`,
    onMount: (m, close) => {
      m.querySelectorAll('[data-print]').forEach((b) => b.addEventListener('click', () => printInvoice(sale, b.dataset.print)));
      m.querySelector('[data-pay]')?.addEventListener('click', async () => {
        close(null);
        const next = sale.installments.find((i) => i.state !== 'paid');
        if (await payModal({ title: `تحصيل — فاتورة ${esc(sale.invoice_no)}`, due: sale.due, suggest: next?.left, url: `/sales/${sale.id}/payments` })) onChange?.();
        openSale(id, onChange);
      });
      m.querySelector('[data-edit]')?.addEventListener('click', async () => {
        close(null);
        if (await editSaleModal(sale)) { toast('اتعدلت الفاتورة ✓', 'ok'); onChange?.(); }
        openSale(id, onChange);
      });
      m.querySelector('[data-delete]')?.addEventListener('click', async () => {
        const ok = await modal({
          title: `تمسح فاتورة <span class="num">${esc(sale.invoice_no)}</span>؟`,
          body: `<p style="margin-top:0">الفاتورة هتتمسح كأنها ماحصلتش:</p>
            <ul class="small" style="margin:0 0 12px;padding-inline-start:18px;line-height:1.9">
              <li>البضاعة اللي فيها بترجع المخزن${sale.items.some((i) => i.serial) ? ' (والـ IMEI يرجع متاح)' : ''}.</li>
              <li>فلوسها بتتشال من المبيعات والتقارير والدرج${sale.due > 0 ? '، والمتبقي على العميل بيتشال' : ''}.</li>
              <li>مش هتقدر ترجعها تاني.</li></ul>
            <label class="field"><span>السبب (اختياري)</span><input class="input" id="why" placeholder="مثلاً: فاتورة اتعملت غلط"></label>`,
          foot: `<button class="btn btn-outline" data-close>إلغاء</button><button class="btn btn-danger" data-ok>${icon('trash')} امسح</button>`,
          onMount: (mm, done) => mm.querySelector('[data-ok]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            const why = mm.querySelector('#why').value.trim();
            await api.del(`/sales/${sale.id}${why ? `?reason=${encodeURIComponent(why)}` : ''}`);
            done(true);
          })),
        });
        if (!ok) return;
        close(null);
        toast('اتمسحت الفاتورة', 'ok');
        onChange?.();
      });
      m.querySelector('[data-return]')?.addEventListener('click', async () => {
        close(null);
        if (await returnModal(sale)) { onChange?.(); openSale(id, onChange); }
      });
    },
  });
}

/**
 * Edit anything on an invoice: its lines (add / remove / quantity / price), discount, what was paid,
 * how it was paid, its date, the customer and notes. Stock and the drawer follow on the server.
 */
function editSaleModal(sale) {
  const inst = sale.payment_method === 'installment';
  const locked = sale.returns.length > 0 || inst; // lines and amounts can't change then
  let method = sale.payment_method;
  let lines = sale.items.map((i) => ({ product_id: i.product_id, name: i.name, serial: i.serial, qty: i.qty, unit_price: i.unit_price, cost: i.unit_cost, custom: !i.product_id }));
  const wasPaidAll = sale.paid >= sale.total - 0.004;
  return modal({
    title: `تعديل فاتورة <span class="num">${esc(sale.invoice_no)}</span>`,
    wide: true,
    body: `<div class="form-grid">
      ${locked ? `<p class="note-warn full" style="margin:0">${inst ? 'فاتورة تقسيط' : 'الفاتورة دي فيها مرتجع'} — تقدر تعدّل التاريخ والعميل والملاحظات${inst ? '' : ' وطريقة الدفع'} بس.</p>` : `
      <div class="full">
        <div class="search" style="position:relative">${icon('search')}<input class="input" id="eq" placeholder="ضيف منتج للفاتورة — اكتب اسمه أو الباركود…" autocomplete="off">
          <div class="suggest hidden" id="esug"></div></div>
        <div class="table-wrap" style="margin-top:10px"><table class="table edit-lines"><thead><tr><th>الصنف</th><th style="width:90px">الكمية</th><th style="width:120px">السعر</th><th class="end">الإجمالي</th><th></th></tr></thead><tbody id="elines"></tbody></table></div>
      </div>
      <label class="field"><span>خصم (مبلغ)</span><input class="input num" type="number" min="0" step="any" id="edisc" value="${sale.discount || 0}"></label>
      <label class="field"><span>المدفوع</span><input class="input num" type="number" min="0" step="any" id="epaid" value="${wasPaidAll ? '' : sale.paid}" placeholder="= الإجمالي"></label>
      <div class="full edit-total" id="etotal"></div>`}
      ${inst ? '' : `<div class="field full"><span>اتدفعت إزاي؟</span>
        <div class="pay-methods" id="pm">${Object.entries(COLLECT_METHODS).map(([k, v]) => `<button type="button" data-p="${k}" class="${k === method ? 'on' : ''}">${v}</button>`).join('')}</div></div>`}
      <label class="field"><span>التاريخ والوقت</span><input class="input num" type="datetime-local" id="edate" value="${esc(sale.created_at.slice(0, 16).replace(' ', 'T'))}"></label>
      <label class="field"><span>اسم العميل</span><input class="input" id="cname" value="${esc(sale.customer_name || '')}"></label>
      <label class="field"><span>التليفون</span><input class="input ltr" id="cphone" inputmode="tel" value="${esc(sale.customer_phone || '')}"></label>
      <label class="field"><span>ملاحظات</span><input class="input" id="notes" value="${esc(sale.notes || '')}"></label>
      <p class="muted small full" style="margin:0">المخزن والدرج بيتعدلوا لوحدهم. لو التاريخ في يوم اتقفل درجه، التقفيلة بتاعته بتتعدل.</p>
    </div>`,
    foot: `<button class="btn btn-outline" data-close>إلغاء</button><button class="btn btn-primary" data-ok>${icon('check')} حفظ التعديل</button>`,
    onMount: (m, close) => {
      const $ = (q) => m.querySelector(q);
      const draw = () => {
        if (locked) return;
        $('#elines').innerHTML = lines.map((l, i) => `<tr data-i="${i}">
          <td>${esc(l.name)}${l.serial ? `<div class="muted small num">IMEI: ${esc(l.serial)}</div>` : ''}${l.custom ? '<div class="muted small">مش متسجل</div>' : ''}</td>
          <td>${l.serial ? '<span class="num">1</span>' : `<input class="input num" type="number" min="1" data-f="qty" value="${l.qty}">`}</td>
          <td><input class="input num" type="number" min="0" step="any" data-f="unit_price" value="${l.unit_price}"></td>
          <td class="end num">${n(l.qty * l.unit_price)}</td>
          <td class="end"><button type="button" class="btn btn-ghost btn-sm" data-del title="شيل" style="color:var(--danger)">${icon('trash')}</button></td></tr>`).join('')
          || '<tr><td colspan="5" class="muted">الفاتورة فاضية — ضيف منتج</td></tr>';
        const sub = lines.reduce((a, l) => a + l.qty * l.unit_price, 0);
        const total = Math.max(0, sub - (Number($('#edisc').value) || 0));
        $('#etotal').innerHTML = `<div class="line-row"><span>المجموع</span><b class="num">${n(sub)}</b></div>
          <div class="line-row total"><span>الإجمالي بعد التعديل</span><b>${money(total)}</b></div>
          ${Math.abs(total - sale.total) > 0.004 ? `<div class="muted small">كان ${n(sale.total)} — الفرق ${total > sale.total ? '+' : ''}${n(total - sale.total)}</div>` : ''}`;
      };
      draw();
      if (!locked) {
        $('#elines').addEventListener('input', (e) => {
          const tr = e.target.closest('tr[data-i]'); const f = e.target.dataset.f;
          if (!tr || !f) return;
          lines[Number(tr.dataset.i)][f] = Number(e.target.value) || 0;
          const l = lines[Number(tr.dataset.i)];
          tr.querySelector('td:nth-child(4)').textContent = n(l.qty * l.unit_price);
          const sub = lines.reduce((a, x) => a + x.qty * x.unit_price, 0);
          const total = Math.max(0, sub - (Number($('#edisc').value) || 0));
          $('#etotal').querySelector('.total b').innerHTML = money(total);
        });
        $('#elines').addEventListener('click', (e) => {
          const b = e.target.closest('[data-del]');
          if (!b) return;
          lines.splice(Number(b.closest('tr').dataset.i), 1);
          draw();
        });
        $('#edisc').addEventListener('input', draw);
        const sug = $('#esug');
        const search = debounce(async () => {
          const q = $('#eq').value.trim();
          if (!q) { sug.classList.add('hidden'); return; }
          const list = await api.get('/products?' + new URLSearchParams({ q, limit: '8' })).catch(() => []);
          sug.innerHTML = list.length ? list.map((p) => `<button type="button" data-id="${p.id}"><span>${esc(p.name)}</span><span class="muted small">${n(p.sell_price)} • ${p.qty} متاح</span></button>`).join('') : '<div class="muted small" style="padding:8px">مفيش منتج بالاسم ده</div>';
          sug.classList.remove('hidden');
          sug.querySelectorAll('[data-id]').forEach((x) => x.addEventListener('click', () => {
            const p = list.find((y) => y.id === Number(x.dataset.id));
            if (p.has_serial) { toast('الموبايلات بالـ IMEI بتتضاف من شاشة البيع', 'err'); return; }
            const same = lines.find((l) => l.product_id === p.id && !l.serial);
            if (same) same.qty += 1; else lines.push({ product_id: p.id, name: p.name, qty: 1, unit_price: p.sell_price });
            $('#eq').value = ''; sug.classList.add('hidden'); draw();
          }));
        }, 250);
        $('#eq').addEventListener('input', search);
      }
      m.querySelector('#pm')?.addEventListener('click', (e) => {
        const b = e.target.closest('[data-p]');
        if (!b) return;
        method = b.dataset.p;
        m.querySelectorAll('#pm [data-p]').forEach((x) => x.classList.toggle('on', x === b));
      });
      m.querySelector('[data-ok]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const body = { customer_name: $('#cname').value, customer_phone: $('#cphone').value, notes: $('#notes').value };
        if (!inst) body.payment_method = method;
        const d = $('#edate').value;
        if (d && d !== sale.created_at.slice(0, 16).replace(' ', 'T')) body.created_at = d;
        if (!locked) {
          if (!lines.length) throw new Error('الفاتورة فاضية — لو عايز تشيلها كلها استخدم "امسح الفاتورة"');
          body.items = lines.map((l) => (l.custom ? { custom: true, name: l.name, qty: l.qty, unit_price: l.unit_price, cost: l.cost }
            : { product_id: l.product_id, qty: l.serial ? 1 : l.qty, unit_price: l.unit_price, serial: l.serial || undefined }));
          body.discount = Number($('#edisc').value) || 0;
          if ($('#epaid').value !== '') body.paid = Number($('#epaid').value);
        }
        await api.put(`/sales/${sale.id}`, body);
        close(true);
      }));
    },
  });
}

function returnModal(sale) {
  const items = sale.items.filter((i) => i.qty > i.returned_qty);
  return modal({
    title: `مرتجع من فاتورة <span class="num">${esc(sale.invoice_no)}</span>`,
    body: `<p class="muted small" style="margin-top:0">اختار الأصناف اللي راجعة. المبلغ بيتحسب بعد خصم الفاتورة، والبضاعة بترجع المخزن.</p>
      <div class="table-wrap"><table class="table"><tbody>
      ${items.map((i) => `<tr>
        <td><label class="check"><input type="checkbox" data-item="${i.id}"> ${esc(i.name)}</label>${i.serial ? `<div class="muted small num">${esc(i.serial)}</div>` : ''}</td>
        <td style="width:120px">${i.serial ? '' : `<input class="input num" type="number" min="1" max="${i.qty - i.returned_qty}" value="${i.qty - i.returned_qty}" data-qty="${i.id}">`}</td>
        <td class="end">${money(i.unit_price)}</td></tr>`).join('')}
      </tbody></table></div>
      <label class="field" style="margin-top:12px"><span>سبب المرتجع</span><input class="input" id="reason" placeholder="مثلاً: عيب صناعة"></label>`,
    foot: `<button class="btn btn-outline" data-close>إلغاء</button><button class="btn btn-danger" data-ok>${icon('undo')} تأكيد المرتجع</button>`,
    onMount: (m, close) => {
      m.querySelector('[data-ok]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const chosen = [...m.querySelectorAll('[data-item]:checked')].map((c) => ({
          sale_item_id: Number(c.dataset.item),
          qty: Number(m.querySelector(`[data-qty="${c.dataset.item}"]`)?.value || 1),
        }));
        if (!chosen.length) return toast('اختار صنف واحد على الأقل', 'err');
        await api.post(`/sales/${sale.id}/return`, { items: chosen, reason: m.querySelector('#reason').value });
        toast('تم تسجيل المرتجع', 'ok');
        close(true);
      }));
    },
  });
}

const W_STATE = {
  active: (i) => `<span class="pill pill-ok">في الضمان — فاضل ${i.days_left} يوم</span>`,
  expired: () => '<span class="pill pill-bad">الضمان خلص</span>',
  none: () => '<span class="pill pill-gray">من غير ضمان</span>',
  returned: () => '<span class="pill pill-warn">اترجع</span>',
};

/** Is this phone still under warranty? Search by IMEI or invoice number. */
export function warrantyModal(q = '') {
  return modal({
    title: `${icon('shield')} كشف ضمان`,
    body: `<div class="search" style="margin-bottom:12px">${icon('search')}<input class="input" id="wq" placeholder="IMEI أو رقم الفاتورة" value="${esc(q)}" autofocus></div>
      <div id="wres" class="muted small">اكتب الـ IMEI أو رقم الفاتورة واضغط Enter</div>`,
    foot: '<button class="btn btn-outline" data-close>قفل</button>',
    onMount: (m) => {
      const input = m.querySelector('#wq');
      const run = async () => {
        const v = input.value.trim();
        if (!v) return;
        try {
          const r = await api.get('/warranty?q=' + encodeURIComponent(v));
          m.querySelector('#wres').innerHTML = r.items.length ? r.items.map((i) => `
            <div class="card" style="box-shadow:none;background:var(--cloud);padding:14px;margin-bottom:8px">
              <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><b>${esc(i.name)}</b>${W_STATE[i.state](i)}</div>
              ${i.serial ? `<div class="num small muted">IMEI: ${esc(i.serial)}</div>` : ''}
              <div class="small" style="margin-top:6px">فاتورة <a href="#/sales?open=${i.sale_id}" class="num">${esc(i.invoice_no)}</a> — ${fmtDate(i.created_at, false)}
                ${i.customer_name ? ` — ${esc(i.customer_name)} <span class="num">${esc(i.customer_phone || '')}</span>` : ''}</div>
              ${i.until ? `<div class="small">الضمان ${i.warranty_days} يوم — لحد <b class="num">${esc(i.until)}</b></div>` : ''}
            </div>`).join('') : '<div class="empty">مفيش حاجة اتباعت بالرقم ده</div>';
        } catch (e) { toastErr(e); }
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      if (q) run();
    },
  });
}
