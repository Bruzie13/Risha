const { test } = require('node:test');
const assert = require('node:assert');
const { isTransient, withRetry, isReadOnlySql } = require('../utils/dbRetry');

test('isReadOnlySql allows retrying reads', () => {
    assert.equal(isReadOnlySql('SELECT 1'), true);
    assert.equal(isReadOnlySql('\n   select id FROM sales WHERE id = ?'), true);
    assert.equal(isReadOnlySql('/* totals */ SELECT SUM(x) FROM t'), true);
    assert.equal(isReadOnlySql('(SELECT 1) UNION (SELECT 2)'), true);
    assert.equal(isReadOnlySql({ sql: 'SHOW TABLES' }), true);
});

test('isReadOnlySql never lets a write be retried', () => {
    assert.equal(isReadOnlySql('INSERT INTO till_cash_moves (amount) VALUES (?)'), false);
    assert.equal(isReadOnlySql('  UPDATE sales SET x = 1'), false);
    assert.equal(isReadOnlySql('DELETE FROM price_proposals WHERE id = ?'), false);
    assert.equal(isReadOnlySql('/* SELECT */ DELETE FROM t'), false);
    assert.equal(isReadOnlySql('WITH x AS (SELECT 1) UPDATE t SET y = 1'), false);
    assert.equal(isReadOnlySql('SELECTED_TABLE'), false);
    assert.equal(isReadOnlySql(undefined), false);
    assert.equal(isReadOnlySql({}), false);
});

test('isTransient flags dropped-connection error codes', () => {
    assert.equal(isTransient({ code: 'ETIMEDOUT' }), true);
    assert.equal(isTransient({ code: 'PROTOCOL_CONNECTION_LOST' }), true);
    assert.equal(isTransient({ fatal: true }), true);
});

test('isTransient ignores ordinary application errors', () => {
    assert.equal(isTransient({ code: 'ER_DUP_ENTRY' }), false);
    assert.equal(isTransient(new Error('bad SQL')), false);
    assert.equal(isTransient(null), false);
});

test('withRetry returns immediately on success (no retry)', async () => {
    let calls = 0;
    const result = await withRetry(async () => { calls++; return 'ok'; }, 3, async () => {});
    assert.equal(result, 'ok');
    assert.equal(calls, 1);
});

test('withRetry retries a transient failure then succeeds', async () => {
    let calls = 0;
    const result = await withRetry(async () => {
        calls++;
        if (calls < 2) throw { code: 'ETIMEDOUT' };
        return 'recovered';
    }, 3, async () => {}); // no-op sleep so the test is instant
    assert.equal(result, 'recovered');
    assert.equal(calls, 2);
});

test('withRetry does NOT retry a non-transient error', async () => {
    let calls = 0;
    await assert.rejects(
        () => withRetry(async () => { calls++; throw { code: 'ER_DUP_ENTRY' }; }, 3, async () => {}),
        e => e.code === 'ER_DUP_ENTRY'
    );
    assert.equal(calls, 1);
});

test('withRetry gives up after the attempt limit', async () => {
    let calls = 0;
    await assert.rejects(
        () => withRetry(async () => { calls++; throw { code: 'ECONNRESET' }; }, 3, async () => {}),
        e => e.code === 'ECONNRESET'
    );
    assert.equal(calls, 3);
});
