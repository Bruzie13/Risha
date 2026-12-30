const pool = require('../config/database');
const { LIKE_ESCAPE, containsPattern } = require('../utils/query');

// Stock/expiry status as SQL, mirroring the inventory page's statusMatches():
// a product can be both low-stock AND expiring, so each filter is a plain fact.
/* Can it be sold today? Not once its expiry date has passed (it can still be
   sold on the date itself), and not with nothing in stock. The same rule the
   point of sale applies tile by tile (unavailableReason in src/js/pos.js). */
/* An expiration date is a day, with no time and no time zone. Read as a DATE
   it becomes a JavaScript Date at the server's local midnight, and JSON then
   writes it in UTC: on a server east of UTC (a laptop in Manila) every date
   reached the page one day early, and saving the edit form moved the stored
   date back a day each time. Selected as text after p.*, it replaces that
   column and arrives as the same day everywhere. */
const EXPIRY_AS_TEXT = "DATE_FORMAT(p.expiration_date, '%Y-%m-%d') AS expiration_date";

const UNSELLABLE_SQL = `((p.expiration_date IS NOT NULL AND DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) < 0) OR p.stock_quantity <= 0)`;

const STATUS_SQL = {
    sellable: `NOT ${UNSELLABLE_SQL}`,
    unsellable: UNSELLABLE_SQL,
    low: 'p.stock_quantity > 0 AND p.stock_quantity <= COALESCE(p.reorder_level, 10)',
    out: 'p.stock_quantity <= 0',
    reorder: 'p.stock_quantity <= COALESCE(p.reorder_level, 10)',
    expiring: `p.expiration_date IS NOT NULL AND DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) BETWEEN 0 AND 30`,
    expired: `p.expiration_date IS NOT NULL AND DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) < 0`,
    in: `(p.expiration_date IS NULL OR DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) > 30)
         AND p.stock_quantity > 0 AND p.stock_quantity > COALESCE(p.reorder_level, 10)`
};

// Badge priority rank (expired > expiring > out > low > in) for status sorting
const STATUS_RANK_SQL = `CASE
    WHEN p.expiration_date IS NOT NULL AND DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) < 0 THEN 0
    WHEN p.expiration_date IS NOT NULL AND DATEDIFF(DATE(p.expiration_date), DATE(CONVERT_TZ(NOW(),'+00:00','+08:00'))) <= 30 THEN 2
    WHEN p.stock_quantity <= 0 THEN 1
    WHEN p.stock_quantity <= COALESCE(p.reorder_level, 10) THEN 3
    ELSE 4
END`;

const SORT_SQL = {
    name: 'p.name',
    category: 'category_name',
    price: 'p.unit_price',
    stock: 'p.stock_quantity'
};

// Appends the shared WHERE conditions (category/species/search/status) used by
// both getAll and countAll so the paged list and its total always agree.
function applyProductFilters(sql, params, filters) {
    if (filters.category_id) {
        sql += ' AND p.category_id = ?';
        params.push(filters.category_id);
    }
    if (filters.species) {
        sql += ' AND p.species = ?';
        params.push(filters.species);
    }
    if (filters.search) {
        // % and _ in what was typed are looked for as themselves
        sql += ` AND (p.name LIKE ? ${LIKE_ESCAPE} OR p.sku LIKE ? ${LIKE_ESCAPE} OR p.brand LIKE ? ${LIKE_ESCAPE} OR p.barcode LIKE ? ${LIKE_ESCAPE})`;
        const like = containsPattern(filters.search);
        params.push(like, like, like, like);
    }
    if (filters.status && STATUS_SQL[filters.status]) {
        sql += ` AND (${STATUS_SQL[filters.status]})`;
    }
    return sql;
}

// Replace the heavy image_url (base64 data URLs) with a tiny has_image flag.
function stripImages(rows) {
    return rows.map(({ image_url, ...rest }) => ({
        ...rest,
        has_image: !!(image_url && String(image_url).trim())
    }));
}

class Product {
    static async getAll(filters = {}) {
        const connection = await pool.getConnection();
        try {
            let sql = `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name, s.name as supplier_name
                       FROM products p
                       LEFT JOIN categories c ON p.category_id = c.id
                       LEFT JOIN suppliers s ON p.supplier_id = s.id AND s.is_active = TRUE
                       WHERE p.is_active = TRUE`;
            const params = [];
            sql = applyProductFilters(sql, params, filters);
            if (filters.sort && SORT_SQL[filters.sort]) {
                const dir = filters.dir === 'desc' ? 'DESC' : 'ASC';
                sql += ` ORDER BY ${SORT_SQL[filters.sort]} ${dir}, p.id`;
            } else if (filters.sort === 'expiry') {
                // Products without an expiry date always sink to the bottom
                const dir = filters.dir === 'desc' ? 'DESC' : 'ASC';
                sql += ` ORDER BY p.expiration_date IS NULL ASC, DATE(p.expiration_date) ${dir}, p.id`;
            } else if (filters.sort === 'sellable') {
                // What can be sold first, then by name: the order a cashier wants
                sql += ` ORDER BY ${UNSELLABLE_SQL} ASC, p.name, p.id`;
            } else if (filters.sort === 'status') {
                const dir = filters.dir === 'desc' ? 'DESC' : 'ASC';
                sql += ` ORDER BY ${STATUS_RANK_SQL} ${dir}, p.id`;
            } else {
                // p.id breaks ties. Many products share a created_at (they were
                // imported together), and without a tiebreaker MySQL may return
                // them in a different order for each page — so "Show more"
                // repeated some products and never reached others.
                sql += ' ORDER BY p.created_at DESC, p.id';
            }
            // Pagination: values are parseInt-sanitized in the controller.
            // mysql2 execute() rejects placeholders in LIMIT, so inline them
            // (same pattern as AuditLog).
            if (filters.limit !== undefined || filters.offset !== undefined) {
                const lim = Number.isInteger(filters.limit) && filters.limit > 0 ? filters.limit : 100000;
                const off = Number.isInteger(filters.offset) && filters.offset > 0 ? filters.offset : 0;
                sql += ` LIMIT ${lim} OFFSET ${off}`;
            }
            const [rows] = await connection.execute(sql, params);
            return filters.light ? stripImages(rows) : rows;
        } finally {
            connection.release();
        }
    }

    static async getStockLevels() {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                'SELECT id, stock_quantity FROM products WHERE is_active = TRUE'
            );
            return rows;
        } finally {
            connection.release();
        }
    }

    static async countAll(filters = {}) {
        const connection = await pool.getConnection();
        try {
            let sql = 'SELECT COUNT(*) as total FROM products p WHERE p.is_active = TRUE';
            const params = [];
            sql = applyProductFilters(sql, params, filters);
            const [rows] = await connection.execute(sql, params);
            return rows[0].total;
        } finally {
            connection.release();
        }
    }

    // One aggregate row for the inventory stat cards + status chip counts,
    // so the frontend never needs the whole catalog just to show numbers.
    static async getStats() {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT COUNT(*) AS total,
                        COALESCE(SUM(p.unit_price * p.stock_quantity), 0) AS total_value,
                        COALESCE(SUM(${STATUS_SQL.low}), 0) AS low_count,
                        COALESCE(SUM(${STATUS_SQL.out}), 0) AS out_count,
                        COALESCE(SUM(${STATUS_SQL.reorder}), 0) AS reorder_count,
                        COALESCE(SUM(${STATUS_SQL.expiring}), 0) AS expiring_count,
                        COALESCE(SUM(${STATUS_SQL.expired}), 0) AS expired_count,
                        COALESCE(SUM(${STATUS_SQL.in}), 0) AS in_count,
                        COALESCE(SUM(p.max_stock_level IS NOT NULL AND p.max_stock_level > 0
                            AND p.stock_quantity > p.max_stock_level * 1.5), 0) AS overstock_count
                 FROM products p WHERE p.is_active = TRUE`
            );
            return rows[0];
        } finally {
            connection.release();
        }
    }

    static async findById(id) {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name, s.name as supplier_name 
                 FROM products p 
                 LEFT JOIN categories c ON p.category_id = c.id 
                 LEFT JOIN suppliers s ON p.supplier_id = s.id AND s.is_active = TRUE
                 WHERE p.id = ?`,
                [id]
            );
            return rows[0] || null;
        } finally {
            connection.release();
        }
    }

    /** Another current product with this name (capitals and spacing aside), or null. */
    /* Another active product that already carries this barcode, if any. A
       barcode has to point at one product, or the till adds the wrong one. */
    static async findByBarcode(barcode, exceptId = null) {
        const code = String(barcode == null ? '' : barcode).trim();
        if (!code) return null;
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                'SELECT id, sku, name FROM products WHERE is_active = TRUE AND barcode = ? AND id <> ? LIMIT 1',
                [code, exceptId == null ? 0 : exceptId]
            );
            return rows[0] || null;
        } finally {
            connection.release();
        }
    }

    static async findByName(name, exceptId = null) {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT id, sku, name FROM products
                 WHERE is_active = TRUE
                   AND LOWER(TRIM(REGEXP_REPLACE(name, '[[:space:]]+', ' '))) = LOWER(TRIM(REGEXP_REPLACE(?, '[[:space:]]+', ' ')))
                   AND id <> ? LIMIT 1`,
                [String(name == null ? '' : name), exceptId == null ? 0 : exceptId]
            );
            return rows[0] || null;
        } finally {
            connection.release();
        }
    }

    /* The highest running number in a SKU of the pattern (DRY-121 → 121),
       counting every product ever saved: the SKU column is unique, so a
       deleted product's number is not given out again. */
    static async highestSkuNumber() {
        const [rows] = await pool.query(
            "SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(sku, '-', -1) AS UNSIGNED)), 0) AS n FROM products WHERE sku REGEXP '^[A-Z]{3}-[0-9]{3,}$'"
        );
        return Number(rows[0].n) || 0;
    }

    static async findBySku(sku) {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name, s.name as supplier_name 
                 FROM products p 
                 LEFT JOIN categories c ON p.category_id = c.id 
                 LEFT JOIN suppliers s ON p.supplier_id = s.id AND s.is_active = TRUE
                 WHERE p.sku = ?`,
                [sku]
            );
            return rows[0] || null;
        } finally {
            connection.release();
        }
    }

    static async create(productData) {
        const connection = await pool.getConnection();
        try {
            const [result] = await connection.execute(
                `INSERT INTO products 
                 (sku, name, description, brand, species, breed_size, age_group, health_category,
                  category_id, unit_price, cost_price, 
                   stock_quantity, reorder_level, max_stock_level, unit_type, batch_number, expiration_date, 
                   barcode, image_url, supplier_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    productData.sku,
                    productData.name,
                    productData.description || null,
                    productData.brand || null,
                    productData.species || null,
                    productData.breed_size || null,
                    productData.age_group || null,
                    productData.health_category || null,
                    productData.category_id || null,
                    productData.unit_price,
                    productData.cost_price || null,
                    productData.stock_quantity || 0,
                    productData.reorder_level || 10,
                    productData.max_stock_level || null,
                    productData.unit_type || 'piece',
                    productData.batch_number || null,
                    productData.expiration_date || null,
                    productData.barcode || null,
                    productData.image_url || null,
                    productData.supplier_id || null
                ]
            );
            return await this.findById(result.insertId);
        } finally {
            connection.release();
        }
    }

    static async update(id, productData) {
        const connection = await pool.getConnection();
        try {
            const fields = [];
            const params = [];
            const allowedFields = [
                'sku', 'name', 'description', 'brand', 'species', 'breed_size',
                'age_group', 'health_category', 'category_id',
                'unit_price', 'cost_price', 'stock_quantity', 'reorder_level',
                'max_stock_level', 'unit_type', 'batch_number', 'expiration_date', 'barcode',
                'image_url', 'supplier_id', 'is_active'
            ];

            for (const field of allowedFields) {
                if (productData[field] !== undefined) {
                    fields.push(`${field} = ?`);
                    params.push(productData[field]);
                }
            }

            if (fields.length === 0) return null;

            params.push(id);
            await connection.execute(
                `UPDATE products SET ${fields.join(', ')} WHERE id = ?`,
                params
            );
            return await this.findById(id);
        } finally {
            connection.release();
        }
    }

    static async delete(id) {
        const connection = await pool.getConnection();
        try {
            await connection.execute(
                'UPDATE products SET is_active = FALSE WHERE id = ?',
                [id]
            );
            return true;
        } finally {
            connection.release();
        }
    }

    /* Products in the Trash: deleted (hidden, not erased), newest first, with
       when and by whom from the Activity log. */
    static async getDeleted() {
        const [rows] = await pool.execute(
            `SELECT p.id, p.sku, p.name, p.brand, p.barcode, p.stock_quantity, p.unit_type, p.unit_price, p.image_url IS NOT NULL AND p.image_url <> '' AS has_image,
                    c.name AS category_name, s.name AS supplier_name,
                    UNIX_TIMESTAMP(COALESCE(d.created_at, p.updated_at)) * 1000 AS deleted_at, u.full_name AS deleted_by
             FROM products p
             LEFT JOIN categories c ON c.id = p.category_id
             LEFT JOIN suppliers s ON s.id = p.supplier_id
             LEFT JOIN (SELECT a.record_id, MAX(a.id) AS id FROM audit_logs a WHERE a.table_name = 'products' AND a.action = 'delete' GROUP BY a.record_id) ld ON ld.record_id = p.id
             LEFT JOIN audit_logs d ON d.id = ld.id
             LEFT JOIN users u ON u.id = d.user_id
             WHERE p.is_active = FALSE AND p.purged_at IS NULL
             ORDER BY deleted_at DESC
             LIMIT 500`);
        return rows;
    }

    /** Bring a deleted product back. */
    static async restore(id) {
        const [r] = await pool.execute('UPDATE products SET is_active = TRUE WHERE id = ? AND is_active = FALSE AND purged_at IS NULL', [id]);
        return r.affectedRows > 0;
    }

    static async getCategories() {
        const connection = await pool.getConnection();
        try {
            // sellable_count: how many of its products can be sold today — the
            // number the till shows beside each category.
            const [rows] = await connection.execute(
                `SELECT c.*,
                        (SELECT COUNT(*) FROM products p
                          WHERE p.category_id = c.id AND p.is_active = TRUE AND NOT ${UNSELLABLE_SQL}) AS sellable_count
                   FROM categories c ORDER BY c.name`
            );
            return rows;
        } finally {
            connection.release();
        }
    }

    static async getLowStock() {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name, s.name as supplier_name, s.email as supplier_email
                 FROM products p 
                 LEFT JOIN categories c ON p.category_id = c.id 
                 LEFT JOIN suppliers s ON p.supplier_id = s.id AND s.is_active = TRUE
                 WHERE p.stock_quantity <= p.reorder_level AND p.is_active = TRUE 
                 ORDER BY p.stock_quantity ASC`
            );
            return rows;
        } finally {
            connection.release();
        }
    }

    static async getExpiringSoon(days) {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name 
                 FROM products p 
                 LEFT JOIN categories c ON p.category_id = c.id 
                 WHERE p.expiration_date IS NOT NULL 
                 AND p.expiration_date <= DATE_ADD(NOW(), INTERVAL ? DAY) 
                 AND p.expiration_date >= DATE(CONVERT_TZ(NOW(),'+00:00','+08:00')) 
                 AND p.is_active = TRUE 
                 ORDER BY p.expiration_date ASC`,
                [days]
            );
            return rows;
        } finally {
            connection.release();
        }
    }

    static async getOverstock() {
        const connection = await pool.getConnection();
        try {
            const [rows] = await connection.execute(
                `SELECT p.*, ${EXPIRY_AS_TEXT}, c.name as category_name 
                 FROM products p 
                 LEFT JOIN categories c ON p.category_id = c.id 
                 WHERE p.stock_quantity >= p.max_stock_level 
                 AND p.max_stock_level IS NOT NULL 
                 AND p.is_active = TRUE 
                 ORDER BY (p.stock_quantity - p.max_stock_level) DESC`
            );
            return rows;
        } finally {
            connection.release();
        }
    }

}

module.exports = Product;
