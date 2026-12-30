/* Supplier portal — what a supplier's own login can see and do.

   Every query here is filtered by the supplier the account is tied to, read
   from the database on each request. Nothing takes a supplier id from the
   browser, and an order or product that belongs to someone else answers
   exactly like one that does not exist, so ids cannot be probed.

   This replaced live GPS tracking of deliveries. That depended on a driver
   opening a link and sharing their phone's location; here the supplier simply
   tells the shop what it needs to know — when the order will arrive, what is
   actually on it, and the paperwork number to check it against. */
const { noteProblem, RECENT_NOTES_SQL } = require('../utils/notes');
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const PurchaseOrder = require('../models/PurchaseOrder');
const Notification = require('../models/Notification');
const logAudit = require('../services/audit');
const { authenticateToken, authorizeRole } = require('../middleware/auth');
const { autoDeliveryDays, dueDate, promiseProblem, confirmLines, proposalLines, priceProblem, scorecard, starRating, productOfferProblem } = require('../utils/supply');
const { storeImage } = require('../services/imageStore');
const { imageProblem } = require('../utils/image');
const { supplierProblem, phoneForStorage } = require('../utils/supplier');
const SupplierPerformance = require('../models/SupplierPerformance');

const DAY = col => `DATE_FORMAT(CONVERT_TZ(${col},'+00:00','+08:00'), '%Y-%m-%d')`;
const PAYMENTS_SINCE = "(SELECT setting_value FROM app_settings WHERE setting_key = 'payment_tracking_since')";
const shopToday = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

const bad = (res, message, code = 400) => res.status(code).json({ success: false, message });
const notFound = res => bad(res, 'Order not found', 404);
function fail(res, where, e) {
    console.error(`[SupplierPortal] ${where} failed:`, e.message);
    res.status(500).json({ success: false, message: 'That could not be completed. Please try again.' });
}

/** Tell the shop something happened. The wording is ours, never the supplier's.
    The notice carries no user_id: one that does is shown only to that account,
    which here would be the supplier, who cannot open notifications at all. */
function tellShop(title, message, poId) {
    Notification.create({ title, message, type: 'info', related_id: poId || null, related_type: 'purchase_order' })
        .catch(e => console.error('Notif error:', e.message));
}

/** Resolve which supplier this account belongs to, or refuse. */
async function requireSupplier(req, res, next) {
    try {
        const [rows] = await pool.query(
            `SELECT s.id, s.name, s.email, s.phone, s.address, s.city, s.contact_person, s.payment_terms, s.status
             FROM users u JOIN suppliers s ON s.id = u.supplier_id
             WHERE u.id = ? AND s.is_active = TRUE`, [req.user.id]);
        if (!rows.length) return bad(res, 'This account is not linked to a supplier yet. Ask the shop to link it.', 403);
        // the shop turned this supplier off (UAT part 4, A6)
        if (rows[0].status === 'deactivated') return bad(res, 'Your supplier account has been deactivated by the shop. Contact Risha Pet Supplies to turn it back on.', 403);
        req.supplier = rows[0];
        next();
    } catch (e) { fail(res, 'lookup', e); }
}

/** One of this supplier's orders, or null — never someone else's. */
async function ownOrder(req) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    const order = await PurchaseOrder.findById(id);
    return order && Number(order.supplier_id) === Number(req.supplier.id) ? order : null;
}

router.use(authenticateToken, authorizeRole('supplier'), requireSupplier);

// On vacation or Inactive, the portal is read-only (Carlo, 7 Nov 2026): a
// supplier who said they are away confirms, ships, re-dates, notes, prices
// and offers nothing until they are Active again. Only the status itself and
// the contact details in Settings can still be changed.
const LOCKED = { vacation: 'On vacation', inactive: 'Inactive' };
router.use((req, res, next) => {
    if (req.method === 'GET' || !LOCKED[req.supplier.status] || req.path === '/me/status' || req.path === '/me') return next();
    bad(res, `Your status is ${LOCKED[req.supplier.status]}, so the portal is locked. Change Your status to Active: taking orders to use it again.`, 403);
});

/* ---------- Details ---------- */

router.get('/me', (req, res) => res.json({ success: true, data: req.supplier }));

// A supplier may correct how to reach them. The company name, the address
// orders are emailed to and the payment terms stay with the shop: changing
// those changes who gets paid and where orders go.
router.put('/me', async (req, res) => {
    try {
        // cut only far past the limits, so a too-long value is refused with the reason
        const next = {
            contact_person: text(req.body?.contact_person, 1000),
            phone: text(req.body?.phone, 1000),
            address: text(req.body?.address, 1000),
            city: text(req.body?.city, 1000)
        };
        const problem = supplierProblem(next, false, req.supplier);
        if (problem) return bad(res, problem);
        if (phoneForStorage(next.phone)) next.phone = phoneForStorage(next.phone);
        await pool.query('UPDATE suppliers SET contact_person = ?, phone = ?, address = ?, city = ? WHERE id = ?',
            [next.contact_person || null, next.phone || null, next.address || null, next.city || null, req.supplier.id]);
        logAudit(req.user.id, 'update', 'suppliers', req.supplier.id,
            { contact_person: req.supplier.contact_person, phone: req.supplier.phone, address: req.supplier.address, city: req.supplier.city }, next, req.ip);
        res.json({ success: true, message: 'Your details were updated.' });
    } catch (e) { fail(res, 'update details', e); }
});

// The supplier's own status (UAT part 4, A6; Carlo, 3 Nov: not only
// vacation): Active, On vacation or Inactive (not taking orders). The shop
// sees it on the supplier's line and before ordering. Deactivated is the
// shop's alone: it turns the login off, so this page is not reachable then.
const OWN_STATUS = { active: 'Active', vacation: 'On vacation', inactive: 'Inactive' };
router.put('/me/status', async (req, res) => {
    try {
        const next = String(req.body?.status || '');
        if (!OWN_STATUS[next]) return bad(res, 'Choose Active, On vacation or Inactive.');
        if (next === req.supplier.status) return res.json({ success: true, message: `You are already ${OWN_STATUS[next]}.` });
        await pool.query('UPDATE suppliers SET status = ? WHERE id = ?', [next, req.supplier.id]);
        logAudit(req.user.id, 'update', 'suppliers', req.supplier.id, { status: req.supplier.status }, { status: next }, req.ip);
        const told = {
            active: [`Supplier active`, `${req.supplier.name} is active and taking orders again.`],
            vacation: ['Supplier on vacation', `${req.supplier.name} is on vacation. Orders sent to them may wait until they are back.`],
            inactive: ['Supplier inactive', `${req.supplier.name} set themselves as inactive: they are not taking orders for now.`]
        }[next];
        tellShop(told[0], told[1], null);
        res.json({ success: true, message: `Your status is now ${OWN_STATUS[next]}. The shop has been told.` });
    } catch (e) { fail(res, 'status', e); }
});

/* ---------- Products and prices ---------- */

router.get('/products', async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT p.id, p.name, p.sku, p.brand, c.name AS category,
                    p.stock_quantity, p.reorder_level, p.cost_price,
                    pp.id AS pending_id, pp.proposed_price AS pending_price, pp.note AS pending_note,
                    UNIX_TIMESTAMP(pp.created_at) * 1000 AS pending_at,
                    dp.proposed_price AS declined_price, dp.decline_reason,
                    UNIX_TIMESTAMP(dp.decided_at) * 1000 AS declined_at, UNIX_TIMESTAMP(dp.created_at) * 1000 AS declined_proposed_at,
                    dp.current_price AS declined_was, dp.note AS declined_note, du.full_name AS declined_by,
                    COALESCE(ord.units, 0) AS ordered_units, COALESCE(ord.orders, 0) AS ordered_orders
             FROM products p
             LEFT JOIN categories c ON c.id = p.category_id
             -- everything the shop has ordered of it from this supplier, cancelled orders and offers not yet accepted left out (Ms Mel, 12 Nov)
             LEFT JOIN (
                 SELECT pi.product_id, SUM(COALESCE(pi.confirmed_quantity, pi.quantity)) AS units, COUNT(DISTINCT po.id) AS orders
                 FROM po_items pi JOIN purchase_orders po ON po.id = pi.po_id
                 WHERE po.supplier_id = ? AND po.status NOT IN ('cancelled', 'proposed')
                 GROUP BY pi.product_id) ord ON ord.product_id = p.id
             LEFT JOIN price_proposals pp ON pp.product_id = p.id AND pp.supplier_id = p.supplier_id AND pp.status = 'pending'
             -- the last decision on this product's price, shown when it was a no
             LEFT JOIN (
                 SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d.product_id, d.supplier_id ORDER BY d.decided_at DESC, d.id DESC) AS latest
                 FROM price_proposals d WHERE d.status IN ('approved', 'rejected')
             ) dp ON dp.product_id = p.id AND dp.supplier_id = p.supplier_id AND dp.latest = 1 AND dp.status = 'rejected'
             LEFT JOIN users du ON du.id = dp.decided_by
             WHERE p.supplier_id = ? AND p.is_active = TRUE
             ORDER BY p.name`, [req.supplier.id, req.supplier.id]);
        // The study has the supplier planning deliveries from the shop's
        // demand forecast, so each of their products carries what the shop
        // expects to sell. Only their own products, and only the forecast —
        // not the shop's sales history behind it.
        const forecasts = require('./predictions').peekForecasts();
        rows.forEach(r => {
            const f = forecasts ? forecasts.get(Number(r.id)) : undefined;
            r.expected_30d = forecasts ? (f ? Math.round(Number(f.next_month_prediction) * 10) / 10 : 0) : null;
        });
        res.json({ success: true, data: rows, forecast_ready: !!forecasts });
    } catch (e) { fail(res, 'products', e); }
});

// Propose a new price for one product. Nothing changes until the shop agrees.
router.post('/products/:id/price', async (req, res) => {
    try {
        const productId = Number(req.params.id);
        const problem = priceProblem(req.body?.price);
        if (problem) return bad(res, problem);
        const price = Math.round(Number(req.body.price) * 100) / 100;
        const [own] = await pool.query(
            'SELECT id, name, cost_price FROM products WHERE id = ? AND supplier_id = ? AND is_active = TRUE', [productId, req.supplier.id]);
        if (!own.length) return bad(res, 'Product not found', 404);
        if (Number(own[0].cost_price) === price) return bad(res, 'That is already the current price.');
        // one open proposal per product: a new one replaces the old
        await pool.query("DELETE FROM price_proposals WHERE product_id = ? AND supplier_id = ? AND status = 'pending'", [productId, req.supplier.id]);
        await pool.query(
            `INSERT INTO price_proposals (supplier_id, product_id, current_price, proposed_price, note, proposed_by)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [req.supplier.id, productId, own[0].cost_price, price, text(req.body?.note, 300) || null, req.user.id]);
        logAudit(req.user.id, 'create', 'price_proposals', productId, { price: own[0].cost_price }, { price }, req.ip);
        tellShop('Price change proposed', `${req.supplier.name} proposed a new price for a product. Review it on the Suppliers page.`, null);
        res.json({ success: true, message: 'Sent to the shop for approval. The current price stays until they agree.' });
    } catch (e) { fail(res, 'propose price', e); }
});

// One product's history with the shop (Carlo, 5 Nov): every price change
// proposed for it (with the reason given and the shop's answer) and the
// orders it was on. Only this supplier's own product, and only its own
// proposals and orders.
router.get('/products/:id/history', async (req, res) => {
    try {
        const productId = Number(req.params.id);
        if (!Number.isInteger(productId) || productId <= 0) return bad(res, 'Product not found', 404);
        const [own] = await pool.query('SELECT id, name, cost_price FROM products WHERE id = ? AND supplier_id = ?', [productId, req.supplier.id]);
        if (!own.length) return bad(res, 'Product not found', 404);
        const [proposals] = await pool.query(
            `SELECT pp.status, pp.current_price, pp.proposed_price, pp.note, pp.decline_reason,
                    UNIX_TIMESTAMP(pp.created_at) * 1000 AS sent_at, UNIX_TIMESTAMP(pp.decided_at) * 1000 AS decided_at,
                    u.full_name AS decided_by
             FROM price_proposals pp LEFT JOIN users u ON u.id = pp.decided_by
             WHERE pp.product_id = ? AND pp.supplier_id = ?
             ORDER BY pp.created_at DESC, pp.id DESC LIMIT 30`, [productId, req.supplier.id]);
        const [orders] = await pool.query(
            `SELECT po.id, po.po_number, po.status, po.proposed_by_supplier, pi.quantity, pi.confirmed_quantity, pi.unit_price,
                    DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date, ${DAY('po.received_at')} AS received_day
             FROM po_items pi JOIN purchase_orders po ON po.id = pi.po_id
             WHERE pi.product_id = ? AND po.supplier_id = ?
             ORDER BY po.created_at DESC, po.id DESC LIMIT 30`, [productId, req.supplier.id]);
        orders.forEach(o => { o.proposed_by_supplier = !!o.proposed_by_supplier; });
        res.json({ success: true, data: { product: own[0].name, price_now: own[0].cost_price, proposals, orders } });
    } catch (e) { fail(res, 'product history', e); }
});

// Take back a price change the shop has not decided yet (UAT part 4, SP8).
router.post('/products/:id/price/cancel', async (req, res) => {
    try {
        const productId = Number(req.params.id);
        if (!Number.isInteger(productId) || productId <= 0) return bad(res, 'Product not found', 404);
        const [rows] = await pool.query(
            `SELECT pp.id, pp.proposed_price, p.name FROM price_proposals pp JOIN products p ON p.id = pp.product_id
             WHERE pp.product_id = ? AND pp.supplier_id = ? AND pp.status = 'pending'`, [productId, req.supplier.id]);
        if (!rows.length) return bad(res, 'There is no price change waiting on this product. The shop may have just decided it.');
        const [moved] = await pool.query(
            "UPDATE price_proposals SET status = 'cancelled', decided_at = NOW() WHERE id = ? AND status = 'pending'", [rows[0].id]);
        if (!moved.affectedRows) return bad(res, 'The shop has just decided this price. Reload the page.');
        logAudit(req.user.id, 'update', 'price_proposals', rows[0].id, { status: 'pending', price: rows[0].proposed_price }, { status: 'cancelled' }, req.ip);
        tellShop('Price change withdrawn', `${req.supplier.name} withdrew the price change for ${rows[0].name}. Nothing to decide.`, null);
        res.json({ success: true, message: 'Price change cancelled. Your current price stays.' });
    } catch (e) { fail(res, 'cancel price', e); }
});

/* ---------- Orders ---------- */

router.get('/orders', async (req, res) => {
    try {
        const [orders] = await pool.query(
            `SELECT po.id, po.po_number, po.status, po.total_amount, po.notes,
                    DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date,
                    DATE_FORMAT(po.expected_delivery_date, '%Y-%m-%d') AS expected_delivery_date,
                    DATE_FORMAT(po.promised_date, '%Y-%m-%d') AS promised_date,
                    po.promise_note, po.delivery_ref, po.proposed_by_supplier, po.priority,
                    ${DAY('po.received_at')} AS received_day,
                    ${DAY('po.cancelled_at')} AS cancelled_day, po.cancel_note, po.cancelled_by_supplier,
                    po.paid_at IS NOT NULL AS paid,
                    ${DAY('po.paid_at')} AS paid_day,
                    -- payment is only tracked for orders received since it was switched on
                    (po.status = 'received' AND ${DAY('po.received_at')} >= ${PAYMENTS_SINCE}) AS payment_tracked,
                    (SELECT COUNT(*) FROM po_messages m WHERE m.po_id = po.id) AS message_count
             FROM purchase_orders po
             WHERE po.supplier_id = ?
             ORDER BY po.created_at DESC LIMIT 200`, [req.supplier.id]);
        if (orders.length) {
            const [items] = await pool.query(
                `SELECT pi.id, pi.po_id, p.name, p.sku, pi.quantity, pi.confirmed_quantity, pi.unit_price
                 FROM po_items pi JOIN products p ON p.id = pi.product_id
                 WHERE pi.po_id IN (?)`, [orders.map(o => o.id)]);
            const byOrder = new Map(orders.map(o => [o.id, (o.items = [])]));
            items.forEach(i => byOrder.get(i.po_id)?.push({
                id: i.id, name: i.name, sku: i.sku, quantity: i.quantity,
                confirmed_quantity: i.confirmed_quantity, unit_price: i.unit_price
            }));
        }
        orders.forEach(o => {
            o.paid = !!o.paid;
            o.proposed_by_supplier = !!o.proposed_by_supplier;
            o.priority = Number(o.priority) === 1;
            o.cancelled_by_supplier = !!o.cancelled_by_supplier;
            o.payment_tracked = !!o.payment_tracked;
            o.payment_due = o.payment_tracked && !o.paid ? dueDate(o.received_day, req.supplier.payment_terms) : null;
        });
        res.json({ success: true, data: orders });
    } catch (e) { fail(res, 'orders', e); }
});

// The receipt for a payment the shop made to this supplier (UAT, 31 Oct).
router.get('/orders/:id/receipt', async (req, res) => {
    try {
        const r = await require('../controllers/supplyController')._paymentReceipt(Number(req.params.id), req.supplier.id);
        if (!r) return notFound(res);
        res.json({ success: true, data: r });
    } catch (e) { fail(res, 'receipt', e); }
});

// The receipt of one of this supplier's own orders, at any stage (UAT, 1 Nov).
router.get('/orders/:id/order-receipt', async (req, res) => {
    try {
        const r = await require('../controllers/supplyController')._orderReceipt(Number(req.params.id), req.supplier.id);
        if (!r) return notFound(res);
        res.json({ success: true, data: r });
    } catch (e) { fail(res, 'order receipt', e); }
});

/* The delivery date the system sets for these products from this supplier
   (utils/supply.js autoDeliveryDays): its own usual delivery time from its
   received orders, sooner for a product with an expiration date. */
const niceDay = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
async function autoPromise(supplierId, productIds, priority = false) {
    const ids = [...new Set((productIds || []).map(Number).filter(n => n > 0))];
    const [[lead], sens] = await Promise.all([
        pool.query(
            `SELECT AVG(DATEDIFF(received_at, created_at)) AS days, COUNT(*) AS n
             FROM purchase_orders
             WHERE supplier_id = ? AND status = 'received' AND received_at IS NOT NULL
               AND received_at >= DATE_SUB(NOW(), INTERVAL 12 MONTH)`, [supplierId]),
        ids.length
            ? pool.query('SELECT COUNT(*) AS n FROM products WHERE id IN (?) AND expiration_date IS NOT NULL', [ids])
            : Promise.resolve([[{ n: 0 }]])
    ]);
    const supplierDays = lead && lead[0] && Number(lead[0].n) >= 2 ? Number(lead[0].days) : null;
    const sensRow = sens && sens[0] && sens[0][0];
    return autoDeliveryDays(shopToday(), { sensitive: Number(sensRow && sensRow.n) > 0, supplierDays, priority: !!priority });
}

/* The delivery date the system would set, shown before the supplier confirms
   or sends an offer (Carlo, 12 Nov: the dates, not just "within 7 days").
   ?order=ID for an order of theirs, or ?products=1,2,3 for an offer. */
router.get('/delivery-estimate', async (req, res) => {
    try {
        let ids = [], priority = false;
        if (req.query.order) {
            const [rows] = await pool.query(
                `SELECT pi.product_id, po.priority FROM po_items pi JOIN purchase_orders po ON po.id = pi.po_id
                 WHERE po.id = ? AND po.supplier_id = ?`, [Number(req.query.order), req.supplier.id]);
            ids = rows.map(r => r.product_id);
            priority = rows.some(r => Number(r.priority) === 1);
        } else {
            ids = String(req.query.products || '').split(',').map(Number).filter(n => n > 0).slice(0, 50);
        }
        const auto = await autoPromise(req.supplier.id, ids, priority);
        res.json({ success: true, data: { today: shopToday(), day: auto.day, days: auto.days, sensitive: auto.sensitive, priority: auto.priority } });
    } catch (e) { fail(res, 'delivery estimate', e); }
});

// Accept an order: how much of each line is coming. The delivery date is set
// by the system (autoPromise), not typed by the supplier.
router.post('/orders/:id/confirm', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        if (order.status !== 'pending') return bad(res, 'Only an order waiting for confirmation can be confirmed.');

        const items = await PurchaseOrder.getPOItems(order.id);
        const auto = await autoPromise(req.supplier.id, items.map(i => i.product_id), Number(order.priority) === 1);
        const day = auto.day;
        const result = confirmLines(items, req.body?.items);
        if (result.error) return bad(res, result.error);

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            // only while it is still pending — two clicks cannot confirm twice
            const [moved] = await conn.execute(
                `UPDATE purchase_orders
                 SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, NOW()),
                     promised_date = ?, total_amount = ?
                 WHERE id = ? AND status = 'pending'`, [day, result.total, order.id]);
            if (!moved.affectedRows) { await conn.rollback(); return bad(res, 'That order was already updated. Reload the page.'); }
            for (const line of result.lines) {
                await conn.execute('UPDATE po_items SET confirmed_quantity = ? WHERE id = ? AND po_id = ?', [line.confirmed, line.id, order.id]);
            }
            await conn.commit();
        } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }

        logAudit(req.user.id, 'update', 'purchase_orders', order.id,
            { po_number: order.po_number, status: 'pending' },
            { po_number: order.po_number, status: 'confirmed', promised_date: day, short_lines: result.short, total: result.total }, req.ip);
        tellShop('Order confirmed by supplier',
            `${order.po_number}: ${req.supplier.name} will deliver on ${day}` + (result.short ? `, with ${result.short} line(s) short of what was ordered.` : ', in full.'),
            order.id);
        res.json({ success: true, message: `Order confirmed. Estimated delivery set by the system: by ${niceDay(auto.day)}${auto.sensitive ? ' (sooner, for products with an expiration date)' : ''}.`, data: { promised_date: auto.day, days: auto.days } });
    } catch (e) { fail(res, 'confirm', e); }
});

// The date has moved. Say the new one and why.
router.put('/orders/:id/promise', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        if (!['confirmed', 'shipped'].includes(order.status)) return bad(res, 'The delivery date can only be changed on an order that is confirmed or on its way.');
        const day = String(req.body?.promised_date || '');
        const dateProblem = promiseProblem(day, shopToday());
        if (dateProblem) return bad(res, dateProblem);
        const note = text(req.body?.note, 300);
        if (note.length < 3) return bad(res, 'Say briefly why the date changed.');
        await pool.query('UPDATE purchase_orders SET promised_date = ?, promise_note = ? WHERE id = ? AND supplier_id = ?',
            [day, note, order.id, req.supplier.id]);
        logAudit(req.user.id, 'update', 'purchase_orders', order.id, { po_number: order.po_number }, { promised_date: day }, req.ip);
        tellShop('Delivery date changed', `${order.po_number}: ${req.supplier.name} now expects to deliver on ${day}.`, order.id);
        res.json({ success: true, message: 'Delivery date updated.' });
    } catch (e) { fail(res, 'promise', e); }
});

// It has left. The receipt number lets the shop match the delivery to paper.
router.post('/orders/:id/ship', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        if (order.status !== 'confirmed') return bad(res, 'Only a confirmed order can be marked as shipped.');
        const ref = text(req.body?.delivery_ref, 80);
        if (ref && !/^[A-Za-z0-9 ./#_-]+$/.test(ref)) return bad(res, 'The receipt number can use letters, numbers, spaces and . / # _ - only.');
        const [moved] = await pool.query(
            `UPDATE purchase_orders SET status = 'shipped', shipped_at = COALESCE(shipped_at, NOW()), delivery_ref = ?
             WHERE id = ? AND status = 'confirmed'`, [ref || null, order.id]);
        if (!moved.affectedRows) return bad(res, 'That order was already updated. Reload the page.');
        logAudit(req.user.id, 'update', 'purchase_orders', order.id,
            { po_number: order.po_number, status: 'confirmed' }, { po_number: order.po_number, status: 'shipped', delivery_ref: ref || null }, req.ip);
        tellShop('Order shipped', `${order.po_number}: ${req.supplier.name} has shipped this order.`, order.id);
        res.json({ success: true, message: 'Order marked as shipped.' });
    } catch (e) { fail(res, 'ship', e); }
});

/* ---------- Notes on an order ---------- */

router.get('/orders/:id/messages', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        const [rows] = await pool.query(
            `SELECT m.id, m.body, m.from_supplier, UNIX_TIMESTAMP(m.created_at) * 1000 AS created_at,
                    CASE WHEN m.from_supplier = 1 THEN u.full_name ELSE 'Risha Pet Supplies' END AS author
             FROM po_messages m LEFT JOIN users u ON u.id = m.user_id
             WHERE m.po_id = ? ORDER BY m.created_at, m.id LIMIT 200`, [order.id]);
        res.json({ success: true, data: rows.map(r => ({ ...r, from_supplier: !!r.from_supplier })) });
    } catch (e) { fail(res, 'messages', e); }
});

router.post('/orders/:id/messages', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        const body = text(req.body?.body, 1000);
        if (!body) return bad(res, 'Write a note first.');
        const [recent] = await pool.query(RECENT_NOTES_SQL, [order.id, req.user.id]);
        const tooSoon = noteProblem(body, recent);
        if (tooSoon) return res.status(429).json({ success: false, message: tooSoon });
        await pool.query('INSERT INTO po_messages (po_id, user_id, from_supplier, body) VALUES (?, ?, 1, ?)', [order.id, req.user.id, body]);
        tellShop('Note from supplier', `${order.po_number}: ${req.supplier.name} left a note on this order.`, order.id);
        res.json({ success: true });
    } catch (e) { fail(res, 'post message', e); }
});

/* ---------- Offer an order ---------- */

// The supplier can see what is running low at the shop, so let them offer to
// fill it. It becomes a real order only if the shop accepts.
router.post('/offers', async (req, res) => {
    try {
        const [mine] = await pool.query(
            'SELECT id, cost_price FROM products WHERE supplier_id = ? AND is_active = TRUE', [req.supplier.id]);
        const result = proposalLines(req.body?.items, new Map(mine.map(p => [Number(p.id), p.cost_price])));
        if (result.error) return bad(res, result.error);
        const auto = await autoPromise(req.supplier.id, result.lines.map(l => l.product_id));
        const day = auto.day;
        const [open] = await pool.query(
            "SELECT COUNT(*) AS c FROM purchase_orders WHERE supplier_id = ? AND status = 'proposed'", [req.supplier.id]);
        if (Number(open[0].c) >= 5) return bad(res, 'You already have 5 offers waiting for the shop. Wait for an answer before sending more.');

        const order = await PurchaseOrder.create({
            supplier_id: req.supplier.id,
            order_date: shopToday(),
            expected_delivery_date: day,
            total_amount: result.total,
            status: 'proposed',
            notes: text(req.body?.note, 300) || null,
            created_by: req.user.id,
            items: result.lines
        });
        await pool.query('UPDATE purchase_orders SET proposed_by_supplier = 1, promised_date = ? WHERE id = ?', [day, order.id]);
        logAudit(req.user.id, 'create', 'purchase_orders', order.id, null,
            { po_number: order.po_number, proposed_by_supplier: true, total: result.total, lines: result.lines.length }, req.ip);
        tellShop('Order offered by supplier', `${req.supplier.name} offered an order (${order.po_number}). Accept or decline it on the Suppliers page.`, order.id);
        res.status(201).json({ success: true, message: `Offer sent with an estimated delivery by ${niceDay(auto.day)}, set by the system. It becomes an order if the shop accepts it.` });
    } catch (e) { fail(res, 'offer', e); }
});

// Take back an offer the shop has not answered, for example when the stock
// ran out (UAT part 4, SP5). Only offers: an order the shop placed is the
// shop's to cancel.
router.post('/offers/:id/cancel', async (req, res) => {
    try {
        const order = await ownOrder(req);
        if (!order) return notFound(res);
        if (order.status !== 'proposed') return bad(res, 'Only an offer the shop has not answered yet can be cancelled.');
        const why = text(req.body?.reason, 300);
        const [moved] = await pool.query(
            `UPDATE purchase_orders SET status = 'cancelled', cancelled_at = NOW(), cancel_note = ?, cancelled_by_supplier = 1
             WHERE id = ? AND supplier_id = ? AND status = 'proposed'`, [why || null, order.id, req.supplier.id]);
        if (!moved.affectedRows) return bad(res, 'The shop has just answered this offer. Reload the page.');
        logAudit(req.user.id, 'update', 'purchase_orders', order.id,
            { po_number: order.po_number, status: 'proposed' }, { po_number: order.po_number, status: 'cancelled', by_supplier: true, reason: why || null }, req.ip);
        tellShop('Offer cancelled by supplier', `${req.supplier.name} cancelled their offer ${order.po_number}` + (why ? `: ${why}` : '.'), order.id);
        res.json({ success: true, message: 'Offer cancelled. The shop has been told.' });
    } catch (e) { fail(res, 'cancel offer', e); }
});

/* ---------- Offer a new product (UAT part 4, SP4) ----------
   A product the shop does not sell yet. The shop sees it under Suppliers →
   New products and can add it to Inventory (it then becomes one of this
   supplier's products) or decline it with a reason. */

router.get('/new-products', async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT o.id, o.name, o.brand, o.category, o.species, o.unit_type, o.cost_price, o.description, o.image_url,
                    o.status, o.decline_reason, o.product_id,
                    UNIX_TIMESTAMP(o.created_at) * 1000 AS created_at, UNIX_TIMESTAMP(o.decided_at) * 1000 AS decided_at
             FROM product_offers o WHERE o.supplier_id = ?
             ORDER BY o.status = 'pending' DESC, o.created_at DESC LIMIT 100`, [req.supplier.id]);
        res.json({ success: true, data: rows });
    } catch (e) { fail(res, 'new products', e); }
});

router.post('/new-products', async (req, res) => {
    try {
        const b = req.body || {};
        const problem = productOfferProblem(b) || imageProblem(b.image_url);
        if (problem) return bad(res, problem);
        const name = String(b.name).trim().replace(/\s+/g, ' ');
        const [same] = await pool.query(
            `SELECT (SELECT COUNT(*) FROM products WHERE LOWER(name) = LOWER(?) AND is_active = TRUE) AS sold,
                    (SELECT COUNT(*) FROM product_offers WHERE LOWER(name) = LOWER(?) AND supplier_id = ? AND status = 'pending') AS offered,
                    (SELECT COUNT(*) FROM product_offers WHERE supplier_id = ? AND status = 'pending') AS waiting`,
            [name, name, req.supplier.id, req.supplier.id]);
        if (Number(same[0].sold)) return bad(res, 'The shop already sells a product with this name. Use Offer an order for it, or ask the shop to assign it to you.');
        if (Number(same[0].offered)) return bad(res, 'You already offered a product with this name. Wait for the shop to answer.');
        if (Number(same[0].waiting) >= 10) return bad(res, 'You already have 10 new products waiting for the shop. Wait for an answer before offering more.');
        const image = b.image_url ? await storeImage(b.image_url, 'risha/offers') : null;
        const [r] = await pool.query(
            `INSERT INTO product_offers (supplier_id, name, brand, category, species, unit_type, cost_price, description, image_url, proposed_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [req.supplier.id, name, text(b.brand, 50) || null, text(b.category, 60) || null, b.species || null,
             text(b.unit_type, 20) || null, Math.round(Number(b.cost_price) * 100) / 100, text(b.description, 500) || null, image, req.user.id]);
        logAudit(req.user.id, 'create', 'product_offers', r.insertId, null, { name, cost_price: Number(b.cost_price) }, req.ip);
        tellShop('New product offered', `${req.supplier.name} offered a product the shop does not sell yet: ${name}. See Suppliers → New products.`, null);
        res.status(201).json({ success: true, message: 'Sent to the shop. You will see here whether they add it.' });
    } catch (e) { fail(res, 'offer new product', e); }
});

router.post('/new-products/:id/cancel', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const [moved] = Number.isInteger(id) ? await pool.query(
            "UPDATE product_offers SET status = 'cancelled', decided_at = NOW() WHERE id = ? AND supplier_id = ? AND status = 'pending'",
            [id, req.supplier.id]) : [{ affectedRows: 0 }];
        if (!moved.affectedRows) return bad(res, 'Only an offer the shop has not answered can be cancelled. Reload the page.');
        logAudit(req.user.id, 'update', 'product_offers', id, { status: 'pending' }, { status: 'cancelled' }, req.ip);
        res.json({ success: true, message: 'New product offer cancelled.' });
    } catch (e) { fail(res, 'cancel new product', e); }
});

/* ---------- Scorecard ---------- */

router.get('/scorecard', async (req, res) => {
    try {
        // the same orders and the same rule as the shop's Performance window
        const score = scorecard(await SupplierPerformance.scorecardOrders(req.supplier.id));
        res.json({ success: true, data: { ...score, stars: starRating(score) } });
    } catch (e) { fail(res, 'scorecard', e); }
});

module.exports = router;
