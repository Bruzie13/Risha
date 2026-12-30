// Transient DB errors: a dropped/idle-killed connection surfaces as one of
// these. Retrying is safe for operations that haven't run yet (connection
// acquire) or are read-only.
const TRANSIENT = new Set([
    'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST',
    'ER_CON_COUNT_ERROR', 'PROTOCOL_SEQUENCE_TIMEOUT'
]);

const isTransient = err => !!err && (TRANSIENT.has(err.code) || err.fatal === true);

// Run fn, retrying on transient errors with a short linear backoff.
// `sleep` is injectable so tests don't actually wait.
async function withRetry(fn, attempts = 3, sleep = ms => new Promise(r => setTimeout(r, ms))) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            if (!isTransient(err) || i === attempts - 1) throw err;
            await sleep(150 * (i + 1));
        }
    }
    throw lastErr;
}

/* Is this statement only a read? pool.query is used for writes too (cash in
   and out of the till, messages, offers). A write must never be sent again:
   when the connection drops after the database has saved the row but before
   the answer comes back, a second try saves it twice. So only statements
   that start with a read keyword are retried; anything else, or anything we
   cannot tell, runs once. `sql` is the first argument of pool.query: a string,
   or an options object carrying it as `sql`. */
const READ_ONLY = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;
function isReadOnlySql(sql) {
    const text = typeof sql === 'string' ? sql : (sql && typeof sql.sql === 'string' ? sql.sql : '');
    const start = text
        .replace(/^(\s+|\/\*[\s\S]*?\*\/|--[^\n]*\n|#[^\n]*\n|\()+/, '');
    return READ_ONLY.test(start);
}

module.exports = { isTransient, withRetry, isReadOnlySql, TRANSIENT };
