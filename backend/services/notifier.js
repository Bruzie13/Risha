const Notification = require('../models/Notification');

// Stock arrives from the database as '10.000' and a date as a full timestamp;
// an alert says 10 and Jan 21, 2027.
const qty = n => String(Number(n) || 0);
function shortDate(d) {
    const date = d instanceof Date ? d : new Date(String(d).slice(0, 10) + 'T00:00:00');
    return isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function expiryText(daysLeft, date) {
    const when = daysLeft <= 0 ? 'today' : daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`;
    const day = shortDate(date);
    return `expires ${when}${day ? ` (${day})` : ''}`;
}

async function notifySaleCreated(sale, userId) {
    const itemsCount = (sale.items || []).length;
    await Notification.create({
        title: 'New Sale Completed',
        message: `Sale #${sale.sale_number || sale.id} — ₱${parseFloat(sale.final_amount || sale.total_amount || 0).toFixed(2)} (${itemsCount} item(s))`,
        type: 'info',
        related_id: sale.id,
        related_type: 'sale',
        user_id: userId
    });
}

async function notifyStockAdjusted(product, oldQty, newQty, userId) {
    const diff = newQty - oldQty;
    const direction = diff > 0 ? 'increased' : 'decreased';
    await Notification.create({
        title: 'Stock Adjusted',
        message: `${product.name}: stock ${direction} from ${qty(oldQty)} to ${qty(newQty)}`,
        type: 'info',
        product_id: product.id,
        related_type: 'stock_adjustment',
        user_id: userId
    });

    if (newQty <= 0) {
        await Notification.create({
            title: 'Product Out of Stock',
            message: `${product.name} (${product.sku}) is now out of stock`,
            type: 'stockout',
            product_id: product.id,
            user_id: userId
        });
    } else if (newQty <= product.reorder_level) {
        await Notification.create({
            title: 'Low Stock Alert',
            message: `${product.name} (${product.sku}) is low on stock: ${qty(newQty)} left, reorder at ${qty(product.reorder_level)}`,
            type: 'low_stock',
            product_id: product.id,
            user_id: userId
        });
    }
}

async function notifyLowStock(product) {
    await Notification.create({
        title: 'Low Stock Alert',
        message: `${product.name} (${product.sku}): ${qty(product.stock_quantity)} left, reorder at ${qty(product.reorder_level)}`,
        type: 'low_stock',
        product_id: product.id
    });
}

async function notifyStockout(product) {
    await Notification.create({
        title: 'Out of Stock',
        message: `${product.name} (${product.sku}) is out of stock`,
        type: 'stockout',
        product_id: product.id
    });
}

async function notifyExpiringSoon(product, daysLeft) {
    await Notification.create({
        title: 'Product Expiring Soon',
        message: `${product.name} (${product.sku}) ${expiryText(Number(daysLeft), product.expiration_date)}`,
        type: 'expiration',
        product_id: product.id
    });
}

async function notifyOverstock(product) {
    await Notification.create({
        title: 'Overstock Warning',
        message: `${product.name} (${product.sku}): ${qty(product.stock_quantity)} in stock, over the maximum of ${qty(product.max_stock_level)}`,
        type: 'overstock',
        product_id: product.id
    });
}

async function notifyPOStatusChanged(po, oldStatus, newStatus, userId) {
    const statusIcons = { pending: '⏳', confirmed: '✅', shipped: '🚚', received: '📦', cancelled: '❌' };
    await Notification.create({
        title: 'PO Status Updated',
        message: `${statusIcons[newStatus] || ''} ${po.po_number}: ${oldStatus} → ${newStatus}`,
        type: 'info',
        related_id: po.id,
        related_type: 'purchase_order',
        user_id: userId
    });
}

async function notifyProductCreated(product, userId) {
    await Notification.create({
        title: 'New Product Added',
        message: `${product.name} (${product.sku}) added to inventory`,
        type: 'info',
        product_id: product.id,
        user_id: userId
    });
}

// Nobody approves a password reset, so the administrators are told one was sent.
async function notifyResetLinkSent(user) {
    const admin = user.role === 'admin';
    await Notification.create({
        title: admin ? 'Administrator password reset' : 'Password reset link sent',
        message: admin
            ? `A reset link was emailed to the administrator account ${user.username}. If nobody at the shop asked for this, check the activity log.`
            : `${user.full_name || user.username} (${user.username}) asked to reset their password. The link was emailed to the address on their account. If they did not ask for it, deactivate the account on the Users page.`,
        type: 'info',
        related_id: user.id,
        related_type: admin ? 'admin_password_reset' : 'password_reset_sent'
    });
}

// Any password changed through an emailed link, whoever it belongs to.
async function notifyPasswordChangedByLink(userId) {
    const pool = require('../config/database');
    const [rows] = await pool.query('SELECT username, full_name FROM users WHERE id = ?', [userId]);
    if (!rows.length) return;
    await Notification.create({
        title: 'Password changed',
        message: `${rows[0].full_name || rows[0].username} (${rows[0].username}) set a new password using an emailed reset link.`,
        type: 'info',
        related_id: userId,
        related_type: 'password_changed'
    });
}

module.exports = {
    expiryText,
    notifyResetLinkSent,
    notifyPasswordChangedByLink,
    notifySaleCreated,
    notifyStockAdjusted,
    notifyLowStock,
    notifyStockout,
    notifyExpiringSoon,
    notifyOverstock,
    notifyPOStatusChanged,
    notifyProductCreated
};
