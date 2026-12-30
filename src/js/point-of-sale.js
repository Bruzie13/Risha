function getUnitLabel(unitType) {
    const labels = { piece: '', kg: ' kg', g: ' g', liter: ' L', ml: ' mL' };
    return labels[unitType] || '';
}

const PAGE_SIZE = 10;
let displayCount = PAGE_SIZE;
let allSales = [];
let viewingSaleId = null;

window.addEventListener('load', async () => {
    if (!isAuthenticated()) { window.location.href = 'login.html'; return; }
    await loadSales();
    setSalesDateBounds();
    // Live refresh: sales made on other terminals appear without a reload
    setInterval(refreshSalesLive, 10000);
});

// Search + date range are applied on the server; allSales only holds the pages
// fetched so far for the current query.
let salesTotal = 0;
let salesSearchDebounce = null;

/* A sale's status as a badge. A completed sale a cashier asked to void says
   so ("Void requested") until a manager decides, instead of "Completed". */
function saleStatusBadge(s) {
    if (s.payment_status === 'voided') return '<span class="status-badge status-expired" title="Voided: its items went back to stock">Voided</span>';
    if (s.payment_status === 'completed' && Number(s.partly_voided)) return '<span class="status-badge status-low-stock" title="Some of its items were voided and went back to stock">Partly voided</span>';
    if (s.payment_status === 'completed' && Number(s.void_requested)) return '<span class="status-badge status-low-stock" title="A cashier asked for this sale to be voided; it waits in Reports, Void requests">Void requested</span>';
    if (s.payment_status === 'completed') return '<span class="status-badge status-in-stock">Completed</span>';
    return '<span class="status-badge status-expired">' + escHtml(s.payment_status || 'N/A') + '</span>';
}

function salesQuery() {
    const params = new URLSearchParams();
    const search = document.getElementById('searchInput')?.value?.trim();
    const from = document.getElementById('dateFrom')?.value;
    const to = document.getElementById('dateTo')?.value;
    if (search) params.set('search', search);
    if (from) params.set('date_from', from);
    if (to) params.set('date_to', to);
    return params;
}

// reset=true refetches page 1 for the current query; reset=false appends the
// next page (Show more).
async function loadSales(reset = true) {
    try {
        if (reset) displayCount = PAGE_SIZE;
        const params = salesQuery();
        params.set('limit', Math.max(displayCount - (reset ? 0 : allSales.length), PAGE_SIZE));
        params.set('offset', reset ? 0 : allSales.length);
        const response = await fetch(`${API_BASE}/sales?${params}`, { headers: getAuthHeaders() });
        const data = await response.json();
        if (data.success) {
            allSales = reset ? (data.data || []) : allSales.concat(data.data || []);
            salesTotal = data.total ?? allSales.length;
            displaySales(allSales);
            updateStats();
        } else if (reset && data.message) {
            showToast(data.message, 'warning');
        }
    } catch (error) {
        console.error('Error loading sales:', error);
        const tbody = document.getElementById('salesTableBody');
        if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="text-center">Failed to load sales</td></tr>';
    }
}

async function showMoreSales() {
    displayCount += PAGE_SIZE;
    if (allSales.length < Math.min(displayCount, salesTotal)) {
        await loadSales(false);
    } else {
        displaySales(allSales);
    }
}

function showLessSales() {
    // one page back, mirroring Show more (it used to jump to the first page)
    displayCount = Math.max(0, displayCount - 2 * PAGE_SIZE);
    showMoreSales();
}

// Poll for new/voided sales; refetch the visible page(s) of the current query
// only when the list actually changed, preserving search and rows shown.
async function refreshSalesLive() {
    if (document.hidden) return;
    try {
        const params = salesQuery();
        params.set('limit', Math.max(allSales.length, PAGE_SIZE));
        params.set('offset', 0);
        const response = await fetch(`${API_BASE}/sales?${params}`, { headers: getAuthHeaders() });
        const data = await response.json();
        if (!data.success || !Array.isArray(data.data)) return;
        const fresh = data.data;
        const fingerprint = list => list.map(s => `${s.id}:${s.payment_status}`).join(',');
        if (fingerprint(fresh) === fingerprint(allSales)) return;
        allSales = fresh;
        salesTotal = data.total ?? allSales.length;
        displaySales(allSales);
        updateStats();
    } catch (e) {
        // Network hiccup — next poll retries.
    }
}

function displaySales(sales) {
    const tbody = document.getElementById('salesTableBody');
    if (!tbody) return;
    const viewer = !canManage(); // delete is admin/manager-only
    if (sales.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" class="text-center">No sales found</td></tr>';
        updatePagination('salesPagination', { length: salesTotal }, displayCount, 'showMoreSales', 'showLessSales', PAGE_SIZE);
    if (window.fetchMotion && !fetchMotion.reduced) { tbody.classList.remove('rows-in'); void tbody.offsetWidth; tbody.classList.add('rows-in'); }
        return;
    }
    const shown = sales.slice(0, displayCount);
    tbody.innerHTML = shown.map(s => `
        <tr>
            <td>#${s.id}</td>
            <td>${new Date(s.created_at).toLocaleDateString()}</td>
            <td>${escHtml(s.customer_name || '—')}</td>
            <td>${escHtml(s.staff_name || 'N/A')}</td>
            <td>${s.item_count || 0}</td>
            <td>${formatCurrency(parseFloat(s.final_amount ?? s.total_amount ?? 0))}</td>
            <td style="text-transform:capitalize">${escHtml(s.payment_method || 'N/A')}</td>
            <td>${saleStatusBadge(s)}</td>
            <td>
                <div class="row-actions">
                <button class="btn-view" onclick="viewSaleDetails(${s.id})">View</button>
                ${viewer || s.payment_status === 'voided' ? '' : `<button class="btn-delete" onclick="voidSale(${s.id})">Void</button>`}
                ${getUserRole() === 'admin' ? `<button class="btn-delete row-icon-btn" onclick="deleteSale(${s.id})" title="Delete sale" aria-label="Delete sale #${escAttr(s.sale_number || s.id)}"><span class="material-symbols-outlined" style="font-size:16px;">delete</span></button>` : ''}
                </div>
            </td>
        </tr>
    `).join('');
    updatePagination('salesPagination', { length: salesTotal }, displayCount, 'showMoreSales', 'showLessSales', PAGE_SIZE);
}

// Void: the items chosen go back to stock and come off the sale; the record
// stays. Every item of a sale chosen voids it as a whole (Voided badge), some
// only leaves it "Partly voided" (Ms Mel and Carlo, 12 Nov: two products
// ordered, only one voided).
async function voidSale(id) {
    if (!canManage()) { showToast("Your role can't void sales.", 'error'); return; }
    let sale;
    try {
        const res = await fetch(`${API_BASE}/sales/${id}`, { headers: getAuthHeaders() });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        sale = data.data;
    } catch (e) { showToast(couldNot('load the sale', e), 'error'); return; }
    const items = sale.items || [];
    const disc = parseFloat(sale.discount || 0) || 0;
    const { overlay, dialog } = buildDialogShell('confirmDialogOverlay', 'danger', 'undo', 'Void Sale #' + escHtml(String(sale.id)),
        'Choose how many of each item to void. Those go back to stock and come off the sale; the rest of the sale stays.');
    const body = dialog.querySelector('.dialog-body');
    body.insertAdjacentHTML('beforeend', `
        <div class="void-lines">
            <div class="void-line void-head"><span>Item</span><span>Sold</span><span>Void</span></div>
            ${items.map(i => `<label class="void-line">
                <span><b>${escHtml(i.product_name)}</b><small>${formatCurrency(parseFloat(i.unit_price))} each</small></span>
                <span>${parseFloat(i.quantity)}</span>
                <input type="text" inputmode="numeric" maxlength="5" class="form-input void-qty" data-line="${Number(i.id)}" data-sold="${parseFloat(i.quantity)}" data-price="${parseFloat(i.unit_price)}" value="${parseFloat(i.quantity)}" aria-label="How many ${escAttr(i.product_name)} to void">
            </label>`).join('') || '<p class="items-none">No item lines were recorded for this sale.</p>'}
        </div>
        <div class="void-sum" id="voidSum"></div>
        <label class="form-label" for="voidReason" style="display:block;margin-top:12px;text-align:left;">Why is it being voided?</label>
        <input id="voidReason" class="form-input" type="text" maxlength="300" placeholder="For example: customer returned one item">
        <div id="voidError" role="alert" class="void-error"></div>`);
    body.insertAdjacentHTML('afterend', dialogActions('Cancel', 'Void Sale', 'btn-danger'));
    const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    dialog.querySelector('#confirmCancelBtn').addEventListener('click', close);
    const ok = dialog.querySelector('#confirmOkBtn');
    const err = dialog.querySelector('#voidError');
    const boxes = [...dialog.querySelectorAll('.void-qty')];
    const problemOf = box => {
        const t = box.value.trim(), sold = Number(box.dataset.sold);
        if (!/^\d+$/.test(t)) return 'Type a whole number, like 1.';
        if (Number(t) > sold) return `Only ${sold} ${sold === 1 ? 'was' : 'were'} sold.`;
        return null;
    };
    const sum = () => {
        let units = 0, amount = 0, all = true, bad = null;
        boxes.forEach(b => {
            const p = problemOf(b);
            b.classList.toggle('input-invalid', !!p);
            if (p) { bad = bad || p; all = false; return; }
            const q = Number(b.value.trim());
            units += q; amount += q * Number(b.dataset.price);
            if (q < Number(b.dataset.sold)) all = false;
        });
        const before = parseFloat(sale.final_amount ?? sale.total_amount ?? 0);
        const after = Math.max(0, (parseFloat(sale.total_amount || 0) - amount) * (1 - disc / 100));
        dialog.querySelector('#voidSum').innerHTML = bad ? '' : units === 0 ? 'Nothing chosen to void yet.'
            : all ? `<b>The whole sale</b> is voided (${formatNumber(units)} item${units === 1 ? '' : 's'}, ${formatCurrency(before)}).`
            : `<b>${formatNumber(units)} item${units === 1 ? '' : 's'}</b> voided (${formatCurrency(amount * (1 - disc / 100))}). The sale goes from ${formatCurrency(before)} to <b>${formatCurrency(after)}</b>.`;
        ok.textContent = all ? 'Void whole sale' : 'Void selected items';
        return { units, all, bad };
    };
    boxes.forEach(b => b.addEventListener('input', () => { err.textContent = ''; sum(); }));
    dialog.querySelector('#voidReason').addEventListener('input', () => { err.textContent = ''; });
    sum();
    let sending = false;
    ok.addEventListener('click', async () => {
        if (sending) return;
        const { units, all, bad } = sum();
        const reason = dialog.querySelector('#voidReason').value.trim();
        if (bad) { err.textContent = bad; return; }
        if (!units) { err.textContent = 'Set at least one item to void.'; return; }
        if (!reason) { err.textContent = 'A reason is required to void a sale'; dialog.querySelector('#voidReason').focus(); return; }
        sending = true; ok.disabled = true;
        try {
            const res = await fetch(`${API_BASE}/sales/${id}/void`, {
                method: 'POST', headers: getAuthHeaders(),
                body: JSON.stringify(all ? { reason } : { reason, items: boxes.map(b => ({ id: Number(b.dataset.line), quantity: Number(b.value.trim()) })) })
            });
            const data = await res.json();
            if (!data.success) { err.textContent = data.message || 'The sale could not be voided.'; sending = false; ok.disabled = false; return; }
            close();
            showSuccessDialog(all ? 'Sale voided' : 'Items voided', all ? 'The sale was marked voided and its stock has been restored.' : escHtml(data.message), { tone: 'danger', icon: 'undo' });
            await loadSales();
            await updateStats();
        } catch (e) {
            sending = false; ok.disabled = false;
            err.textContent = couldNot('void the sale', e);
        }
    });
    setTimeout(() => (boxes[0] || dialog.querySelector('#voidReason')).focus(), 30);
}

// ---- End-of-day cash reconciliation ----

async function openEodModal() {
    const modal = document.getElementById('eodModal');
    if (!modal) return;
    modal.classList.add('active');
    await loadEod();
    await loadEodHistory();
}

function closeEodModal() {
    document.getElementById('eodModal')?.classList.remove('active');
}

let eodExpected = 0;

async function loadEod() {
    // the count is always for today (the server decides the day, in Philippine
    // time); the date is shown, not picked
    document.getElementById('eodDate').innerHTML = '<span class="material-symbols-outlined" aria-hidden="true" style="font-size:16px;color:var(--text-muted);">calendar_today</span>'
        + escHtml(new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })) + ' <span style="font-weight:500;color:var(--text-muted);">· today</span>';
    try {
        const res = await fetch(`${API_BASE}/sales/eod`, { headers: getAuthHeaders() });
        const data = await res.json();
        if (!data.success) return;
        const d = data.data;
        eodExpected = d.expected_cash;
        document.getElementById('eodExpected').textContent = formatCurrency(d.expected_cash);
        const cashIn = Number(d.cash_in) || 0, cashOut = Number(d.cash_out) || 0, opening = Number(d.opening_cash) || 0;
        // how the expected figure is made up, whenever it is more than the sales alone
        document.getElementById('eodTxns').textContent = `${d.transactions} cash sale${d.transactions === 1 ? '' : 's'}` + (d.voided_sales ? ` · ${d.voided_sales} voided` : '')
            + (opening || cashIn || cashOut ? ` · ${opening ? 'starting cash ' + formatCurrency(opening) + ' + ' : ''}sales ${formatCurrency(d.cash_sales)}${cashIn ? ' + ' + formatCurrency(cashIn) + ' put in' : ''}${cashOut ? ' − ' + formatCurrency(cashOut) + ' taken out' : ''}` : '');
        renderEodMoves(d.cash_moves || [], cashIn, cashOut);
        const counted = document.getElementById('eodCounted');
        const notes = document.getElementById('eodNotes');
        showFieldProblem(counted, null);
        if (d.reconciliation) {
            counted.value = parseFloat(d.reconciliation.counted_cash);
            notes.value = d.reconciliation.notes || '';
            document.getElementById('eodStatus').textContent = 'You already recorded a count for this day. Saving again replaces yours.';
        } else {
            counted.value = '';
            notes.value = '';
            document.getElementById('eodStatus').textContent = '';
        }
        updateEodDiff();
    } catch (e) { console.error('EOD load error:', e); }
}

function updateEodDiff() {
    const box = document.getElementById('eodCounted');
    const text = box.value.trim();
    const el = document.getElementById('eodDiff');
    // while typing, a wrong amount is named under the box; an empty box just waits
    const problem = text ? countedCashProblem(text) : null;
    showFieldProblem(box, problem);
    if (!text || problem) { el.textContent = '—'; el.style.color = 'var(--text-muted)'; return; }
    const counted = Number(text);
    const diff = Math.round((counted - eodExpected) * 100) / 100;
    if (diff === 0) { el.textContent = 'Balanced ✓'; el.style.color = 'var(--success)'; }
    else if (diff > 0) { el.textContent = 'Over by ' + formatCurrency(diff); el.style.color = 'var(--warning)'; }
    else { el.textContent = 'Short by ' + formatCurrency(Math.abs(diff)); el.style.color = 'var(--danger)'; }
}

async function saveEod() {
    const box = document.getElementById('eodCounted');
    const counted = box.value.trim();
    const problem = countedCashProblem(counted);
    showFieldProblem(box, problem);
    if (problem) { box.focus(); return; }
    try {
        const res = await fetch(`${API_BASE}/sales/eod`, {
            method: 'POST', headers: getAuthHeaders(),
            body: JSON.stringify({ counted_cash: counted, notes: document.getElementById('eodNotes').value })
        });
        const data = await res.json();
        if (data.success) {
            const d = data.data;
            const msg = d.discrepancy === 0
                ? 'Drawer balanced perfectly with ' + formatCurrency(d.expected_cash) + ' expected.'
                : (d.discrepancy > 0 ? 'Over by ' + formatCurrency(d.discrepancy) : 'Short by ' + formatCurrency(Math.abs(d.discrepancy))) + ' against ' + formatCurrency(d.expected_cash) + ' expected.';
            showSuccessDialog('Day closed', msg, { icon: 'point_of_sale' });
            await loadEodHistory();
        } else {
            showErrorDialog('Could not save', data.message || 'the server gave no reason');
        }
    } catch (e) { showToast(couldNot('save reconciliation', e), 'error'); }
}

// Cash put into or taken out of the drawers that day: who, when and why.
function eodMoveRow(m, withName) {
    const out = m.kind === 'out';
    const time = new Date(Number(m.created_at)).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:7px 12px;border-top:1px solid var(--border-subtle);font-size:12.5px;">
        <span style="min-width:0;overflow-wrap:anywhere;"><span style="color:var(--text-primary);font-weight:600;">${escHtml(m.reason)}</span>
            <span style="display:block;color:var(--text-muted);">${time} · ${out ? 'Taken out' : 'Put in'}${withName && m.cashier_name ? ' · ' + escHtml(m.cashier_name) : ''}</span></span>
        <span style="font-weight:700;white-space:nowrap;color:${out ? 'var(--danger)' : 'var(--success)'};">${out ? '−' : '+'}${formatCurrency(m.amount)}</span>
    </div>`;
}

function renderEodMoves(moves, cashIn, cashOut) {
    const box = document.getElementById('eodMoves');
    if (!box) return;
    box.hidden = !moves.length;
    if (!moves.length) return;
    document.getElementById('eodMovesHead').textContent = 'Cash in and out of the drawers: '
        + formatCurrency(cashIn) + ' put in, ' + formatCurrency(cashOut) + ' taken out';
    document.getElementById('eodMovesList').innerHTML = moves.map(m => eodMoveRow(m, true)).join('');
}

async function loadEodHistory() {
    const list = document.getElementById('eodHistory');
    if (!list) return;
    try {
        const res = await fetch(`${API_BASE}/sales/eod/history`, { headers: getAuthHeaders() });
        const data = await res.json();
        if (!data.success || !data.data.length) { list.innerHTML = '<div style="padding:12px;color:var(--text-muted);font-size:12px;">No reconciliations recorded yet.</div>'; return; }
        list.innerHTML = data.data.map(r => {
            const diff = parseFloat(r.discrepancy);
            const color = diff === 0 ? 'var(--success)' : diff > 0 ? 'var(--warning)' : 'var(--danger)';
            const label = diff === 0 ? 'Balanced' : diff > 0 ? 'Over ' + formatCurrency(diff) : 'Short ' + formatCurrency(Math.abs(diff));
            // business_date arrives as a UTC datetime; read the calendar day in local time
            const d = new Date(r.business_date);
            // only today's count can be done again (a later date is a mistake and may be removed)
            const canReopen = d >= new Date(new Date().toDateString());
            const opening = parseFloat(r.opening_cash) || 0;
            return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid var(--border-subtle);font-size:12.5px;">
                <span style="min-width:0;">
                    <span style="font-weight:600;color:var(--text-primary);">${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${escHtml(r.counted_by_name || 'the server gave no reason')}</span>
                    <span style="display:block;color:var(--text-muted);">counted ${formatCurrency(parseFloat(r.counted_cash))}, expected ${formatCurrency(parseFloat(r.expected_cash))}${opening ? ' (incl. ' + formatCurrency(opening) + ' starting cash)' : ''}${r.notes ? ' — ' + escHtml(r.notes) : ''}</span>
                </span>
                <span style="display:flex;align-items:center;gap:8px;white-space:nowrap;">
                    <span style="font-weight:600;color:${color};">${label}</span>
                    ${canManage() && canReopen ? `<button class="btn-view" onclick="reopenCount(${Number(r.id)})" title="Remove this count so it can be recorded again">Reopen</button>` : ''}
                </span>
            </div>${(r.cash_moves || []).length ? `<div style="background:var(--bg-raised);border-bottom:1px solid var(--border-subtle);">${r.cash_moves.map(m => eodMoveRow(m, false)).join('')}</div>` : ''}`;
        }).join('');
    } catch (e) { console.error(e); }
}

function reopenCount(id) {
    showConfirmDialog('Reopen this count?', 'The recorded count is removed so it can be done again. The removal is kept in the activity log.', async () => {
        try {
            const res = await fetch(`${API_BASE}/sales/eod/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
            const data = await res.json();
            if (!data.success) { showToast(data.message || 'Could not reopen the count', 'error'); return; }
            showToast('Count removed. It can be recorded again.', 'success');
            await loadEod();
            await loadEodHistory();
        } catch (e) {
            showToast('Could not reopen the count', 'error');
        }
    }, 'Reopen');
}

// Stat cards come from one aggregate that respects the active date/search
// filter, so they stay correct even though only a page of sales is loaded.
async function updateStats() {
    try {
        const params = salesQuery();
        const res = await fetch(`${API_BASE}/sales/stats?${params}`, { headers: getAuthHeaders() });
        const data = await res.json();
        if (!data.success || !data.data) return;
        const s = data.data;
        const revenue = parseFloat(s.revenue) || 0;
        setText('totalSalesAmount', formatCompactCurrency(revenue));
        const el = document.getElementById('totalSalesAmount');
        if (el) el.title = formatCurrency(revenue);
        setText('totalTransactions', formatNumber(Number(s.transactions) || 0));
        const voidedNote = document.getElementById('voidedNote');
        if (voidedNote) { const v = Number(s.voided) || 0; voidedNote.textContent = v ? `${formatNumber(v)} more voided` : ''; voidedNote.style.display = v ? 'block' : 'none'; }
        setText('todaysSales', formatCurrency((parseFloat(s.today_revenue) || 0)));
    } catch (error) {
        console.error('Error updating stats:', error);
    }
}

// Search runs on the server (debounced so each keystroke isn't a query)
document.getElementById('searchInput')?.addEventListener('keyup', () => {
    clearTimeout(salesSearchDebounce);
    salesSearchDebounce = setTimeout(() => loadSales(), 250);
});

async function viewSaleDetails(id) {
    try {
        const response = await fetch(`${API_BASE}/sales/${id}`, { headers: getAuthHeaders() });
        const data = await response.json();
        if (data.success) {
            const sale = data.data;
            viewingSaleId = id;
            document.getElementById('saleDetailsContent').innerHTML = `
                <div class="details-row"><span class="details-label">Sale ID</span><span class="details-value">#${sale.id}</span></div>
                <div class="details-row"><span class="details-label">Date</span><span class="details-value">${new Date(sale.created_at).toLocaleString()}</span></div>
                <div class="details-row"><span class="details-label">Staff</span><span class="details-value">${escHtml(sale.staff_name || 'N/A')}</span></div>
                <div class="details-row"><span class="details-label">Customer</span><span class="details-value">${escHtml(sale.customer_name || 'N/A')}</span></div>
                <div class="details-row"><span class="details-label">Phone</span><span class="details-value">${escHtml(sale.customer_phone || 'N/A')}</span></div>
                <div class="details-row"><span class="details-label">Payment</span><span class="details-value">${escHtml(sale.payment_method)}</span></div>
                <div class="details-row"><span class="details-label">Status</span><span class="details-value">${saleStatusBadge(sale)}</span></div>
                <div class="details-row"><span class="details-label">Discount</span><span class="details-value">${parseFloat(sale.discount || 0)}%</span></div>
                <div class="details-row"><span class="details-label">Notes</span><span class="details-value">${escHtml(sale.notes || 'None')}</span></div>
                <div class="details-items"><h4>Items sold</h4>
                    <div class="items-table-wrap"><table class="items-table">
                        <thead><tr><th>Product</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Total</th></tr></thead>
                        <tbody>${(sale.items || []).map(item => {
                            const ul = getUnitLabel(item.unit_type);
                            return `<tr><td>${escHtml(item.product_name)}</td><td class="num">${parseFloat(item.quantity)}${ul}</td><td class="num">${formatCurrency(parseFloat(item.unit_price))}</td><td class="num strong">${formatCurrency(parseFloat(item.subtotal))}</td></tr>`;
                        }).join('') || '<tr><td colspan="4" class="items-none">No item lines were recorded for this sale.</td></tr>'}</tbody>
                    </table></div>
                </div>
                ${(sale.voids || []).length ? `<div class="details-items"><h4>Voided items</h4>
                    <div class="items-table-wrap"><table class="items-table">
                        <thead><tr><th>Product</th><th class="num">Qty</th><th class="num">Amount</th><th>Why, by whom</th></tr></thead>
                        <tbody>${sale.voids.map(v => `<tr><td>${escHtml(v.product_name || '')}</td><td class="num">${Number(v.quantity)}</td><td class="num">-${formatCurrency(parseFloat(v.amount))}</td><td>${escHtml(v.reason || '')}${v.voided_by ? ' · ' + escHtml(v.voided_by) : ''}</td></tr>`).join('')}</tbody>
                    </table></div></div>` : ''}
                <div class="total-section" style="margin-top:20px;">
                    <div class="total-row"><span>Subtotal:</span><span>${formatCurrency(parseFloat(sale.total_amount || 0))}</span></div>
                    ${parseFloat(sale.discount || 0) > 0 ? `<div class="total-row"><span>Discount (${parseFloat(sale.discount).toFixed(2)}%):</span><span>-${formatCurrency((parseFloat(sale.total_amount || 0) - parseFloat(sale.final_amount || 0)))}</span></div>` : ''}
                    <div class="total-row highlight"><span>Total amount:</span><span>${formatCurrency(parseFloat(sale.final_amount ?? sale.total_amount ?? 0))}</span></div>
                </div>
            `;
            document.getElementById('viewSaleModal').classList.add('active');
        }
    } catch (error) {
        console.error('Error loading sale:', error);
        showToast(couldNot('load sale details', error), 'error');
    }
}

function closeViewSaleModal() {
    document.getElementById('viewSaleModal').classList.remove('active');
    viewingSaleId = null;
}

async function deleteSale(id) {
    if (getUserRole() !== 'admin') { showToast('Only an administrator can delete a sale. To cancel one, void it.', 'error'); return; }
    showConfirmDialog('Delete sale', 'This removes the sale from the records for good, and it will no longer count in any report. The Activity log keeps a copy of it. To cancel a sale and keep it on record, use Void instead. Delete it?', async () => {
        try {
            const response = await fetch(`${API_BASE}/sales/${id}`, {
                method: 'DELETE', headers: getAuthHeaders()
            });
            const data = await response.json();
            if (data.success) {
                showSuccessDialog('Sale deleted', escHtml(data.message || 'The sale record was removed.'), { tone: 'danger' });
                await loadSales();
            } else {
                showToast(data.message || 'The sale was not deleted', 'error');
            }
        } catch (error) {
            console.error('Error deleting sale:', error);
            showToast(couldNot('delete sale', error), 'error');
        }
    }, 'Delete sale', '<span class="material-symbols-outlined" style="font-size:48px;color:var(--danger);">delete</span>');
}

// Printed the same way as at the till (js/receipt-print.js): no dialog where a
// receipt printer is set up, the print window otherwise.
function printReceipt(saleId) { return printSaleReceipt(saleId); }

function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
}

document.addEventListener('click', (e) => {
    if (e.target === document.getElementById('viewSaleModal')) closeViewSaleModal();
});

async function exportSalesExcel() {
    // Only a page is loaded, so pull the whole matching set (current date/search
    // filter, no limit) for the export.
    let sales = [];
    try {
        const res = await fetch(`${API_BASE}/sales?${salesQuery()}`, { headers: getAuthHeaders() });
        const data = await res.json();
        if (!data.success && data.message) { showToast(data.message, 'warning'); return; }
        sales = (data.success && Array.isArray(data.data)) ? data.data : [];
    } catch (e) {
        showToast(couldNot('export sales', e), 'error');
        return;
    }
    if (!sales.length) { showToast('No sales to export', 'error'); return; }
    /* The list gives a sale's time as a number, its item count as item_count
       and its state as payment_status. The file is an Excel table (js/xlsx.js):
       header with filters, peso amounts, real dates, and a TOTAL that leaves
       voided sales out, as the Total sales amount on the page does. */
    const two = n => String(n).padStart(2, '0');
    const columns = [
        { head: 'Sale #', width: 9, type: 'int' }, { head: 'Date', width: 17, type: 'datetime' },
        { head: 'Customer', width: 20, type: 'text' }, { head: 'Cashier', width: 20, type: 'text' },
        { head: 'Items', width: 8, type: 'int' }, { head: 'Subtotal', width: 14, type: 'money' },
        { head: 'Discount %', width: 11, type: 'number' }, { head: 'Total', width: 14, type: 'money' },
        { head: 'Payment', width: 10, type: 'text' }, { head: 'Status', width: 11, type: 'text' }
    ];
    const rows = sales.map(s => [
        s.id,
        new Date(Number(s.created_at)),
        s.customer_name || '',
        s.staff_name || '',
        Number(s.item_count) || 0,
        parseFloat(s.total_amount || 0),
        parseFloat(s.discount || 0),
        parseFloat(s.final_amount ?? s.total_amount ?? 0),
        s.payment_method || 'cash',
        s.payment_status || ''
    ]);
    // today's date where the shop is: toISOString() is UTC, which is still
    // yesterday until 8 in the morning here
    const today = new Date();
    /* A second sheet adds the sales up by day, voided ones left out, with a
       chart of the revenue, oldest day first. */
    const byDay = new Map();
    sales.filter(s => s.payment_status !== 'voided').forEach(s => {
        const d = new Date(Number(s.created_at));
        const key = d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
        const day = byDay.get(key) || { label: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }), sales: 0, items: 0, revenue: 0 };
        day.sales += 1;
        day.items += Number(s.item_count) || 0;
        day.revenue += parseFloat(s.final_amount ?? s.total_amount ?? 0) || 0;
        byDay.set(key, day);
    });
    const days = [...byDay.keys()].sort().map(k => byDay.get(k));
    downloadWorkbook(`sales_${today.getFullYear()}-${two(today.getMonth() + 1)}-${two(today.getDate())}.xlsx`, [
        { name: 'Sales', columns, rows, total: { label: 'TOTAL (voided left out)', sum: [4, 5, 7], skipWhen: { col: 9, equals: 'voided' } } },
        { name: 'By day', columns: [{ head: 'Day', width: 22, type: 'text' }, { head: 'Sales made', width: 12, type: 'int' },
            { head: 'Items sold', width: 12, type: 'int' }, { head: 'Revenue', width: 16, type: 'money' }],
          rows: days.map(d => [d.label, d.sales, d.items, Math.round(d.revenue * 100) / 100]),
          total: { label: 'TOTAL', sum: [1, 2, 3] }, chart: { title: 'Revenue by day (voided left out)', cat: 0, val: 3 } }
    ]);
    showToast('Sales exported successfully', 'success');
}

/* The date boxes run from the first sale recorded in FETCH to today: there
   are no sales before the first one, and none in the future. The first sale
   is the last one in the list (it is newest first). */
let firstSaleDay = '';
const asYmd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const prettyDay = ymd => new Date(ymd + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
async function setSalesDateBounds() {
    try {
        if (salesTotal > 0) {
            const res = await fetch(`${API_BASE}/sales?limit=1&offset=${salesTotal - 1}`, { headers: getAuthHeaders() });
            const data = await res.json();
            const oldest = data.success && data.data && data.data[0];
            if (oldest && !isNaN(new Date(oldest.created_at))) firstSaleDay = asYmd(new Date(oldest.created_at));
        }
    } catch (e) { /* the boxes still stop at today */ }
    ['dateFrom', 'dateTo'].forEach(id => {
        const box = document.getElementById(id);
        if (!box) return;
        box.max = localTodayYmd();
        if (firstSaleDay) box.min = firstSaleDay;
    });
}

/* What is wrong with the dates chosen, or null. */
function salesDateProblem(from, to) {
    if (!from && !to) return 'Select a date range';
    const today = localTodayYmd();
    if ((from && from > today) || (to && to > today)) return 'Choose today or an earlier date: there are no sales in the future.';
    if (firstSaleDay && ((from && from < firstSaleDay) || (to && to < firstSaleDay))) {
        return `The first sale in FETCH was on ${prettyDay(firstSaleDay)}. Choose that day or later.`;
    }
    if (from && to && from > to) return 'The start date is after the end date';
    return null;
}

function filterSalesByDate() {
    const from = document.getElementById('dateFrom')?.value;
    const to = document.getElementById('dateTo')?.value;
    const problem = salesDateProblem(from, to);
    const err = document.getElementById('salesRangeError');
    if (problem) {
        if (err) err.textContent = problem;
        else showToast(problem, 'error');
        return;
    }
    if (err) err.textContent = '';
    showSalesRange();
    closeSalesRange();
    loadSales();
}

function clearDateFilter() {
    document.getElementById('dateFrom').value = '';
    document.getElementById('dateTo').value = '';
    const err = document.getElementById('salesRangeError');
    if (err) err.textContent = '';
    showSalesRange();
    closeSalesRange();
    loadSales();
}

/* ---------- The Dates field ----------
   One field instead of From and To: it shows the range chosen ("Oct 1 –
   Oct 30, 2026") and opens a panel with quick picks and the two dates. */
function showSalesRange() {
    const from = document.getElementById('dateFrom')?.value;
    const to = document.getElementById('dateTo')?.value;
    const el = document.getElementById('salesRangeText');
    if (!el) return;
    const sameYear = from && to && from.slice(0, 4) === to.slice(0, 4);
    const short = ymd => new Date(ymd + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    el.textContent = !from && !to ? 'All dates'
        : from && to && from === to ? prettyDay(from)
        : from && to ? `${sameYear ? short(from) : prettyDay(from)} – ${prettyDay(to)}`
        : from ? `From ${prettyDay(from)}` : `Up to ${prettyDay(to)}`;
    document.getElementById('salesRange')?.classList.toggle('is-set', !!(from || to));
}

function toggleSalesRange() {
    const pop = document.getElementById('salesRangePop');
    if (!pop) return;
    if (pop.hidden) {
        pop.hidden = false;
        document.getElementById('salesRangeBtn').setAttribute('aria-expanded', 'true');
        setTimeout(() => document.addEventListener('click', outsideSalesRange), 0);
        document.addEventListener('keydown', escSalesRange);
    } else closeSalesRange();
}
function closeSalesRange() {
    const pop = document.getElementById('salesRangePop');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    document.getElementById('salesRangeBtn').setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', outsideSalesRange);
    document.removeEventListener('keydown', escSalesRange);
}
function outsideSalesRange(e) { if (!e.target.closest('#salesRange')) closeSalesRange(); }
function escSalesRange(e) { if (e.key === 'Escape') { closeSalesRange(); document.getElementById('salesRangeBtn')?.focus(); } }

// a quick pick fills both dates and shows those sales at once
document.addEventListener('click', e => {
    const b = e.target.closest('#salesRangePop .date-range-quick button');
    if (!b) return;
    const today = localTodayYmd();
    const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return asYmd(d); };
    const clamp = ymd => firstSaleDay && ymd < firstSaleDay ? firstSaleDay : ymd;
    const r = b.dataset.range;
    if (r === 'all') { clearDateFilter(); return; }
    const from = r === 'today' ? today : r === 'month' ? today.slice(0, 8) + '01' : daysAgo(Number(r) - 1);
    document.getElementById('dateFrom').value = clamp(from);
    document.getElementById('dateTo').value = today;
    filterSalesByDate();
});
