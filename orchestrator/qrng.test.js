import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
    createEntropySource,
    fetchLfdrHexBytes,
    parseBooleanEnv,
    parsePositiveInt
} from './qrng.js';

function createMockRequestFn({ statusCode = 200, body = '', hang = false, onRequest } = {}) {
    return (url, opts, callback) => {
        if (onRequest) onRequest(url, opts);

        const req = new EventEmitter();
        let timeoutTimer = null;

        req.setTimeout = (ms, onTimeout) => {
            timeoutTimer = setTimeout(onTimeout, ms);
        };
        req.destroy = (err) => {
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (err) queueMicrotask(() => req.emit('error', err));
        };

        queueMicrotask(() => {
            if (hang) return;
            if (timeoutTimer) clearTimeout(timeoutTimer);

            const res = new PassThrough();
            res.statusCode = statusCode;
            callback(res);
            if (body) res.write(body);
            res.end();
        });

        return req;
    };
}

test('parseBooleanEnv handles common truthy and falsy env strings', () => {
    assert.equal(parseBooleanEnv('1'), true);
    assert.equal(parseBooleanEnv('true'), true);
    assert.equal(parseBooleanEnv(' TRUE '), true);
    assert.equal(parseBooleanEnv('yes'), true);
    assert.equal(parseBooleanEnv('on'), true);

    assert.equal(parseBooleanEnv('0'), false);
    assert.equal(parseBooleanEnv('false'), false);
    assert.equal(parseBooleanEnv(''), false);
    assert.equal(parseBooleanEnv(undefined), false);
});

test('parsePositiveInt clamps values and falls back on invalid input', () => {
    assert.equal(parsePositiveInt('256', 64, 8, 1024), 256);
    assert.equal(parsePositiveInt('2', 64, 8, 1024), 64);
    assert.equal(parsePositiveInt('99999', 64, 8, 1024), 1024);
    assert.equal(parsePositiveInt('abc', 64, 8, 1024), 64);
});

test('createEntropySource uses local crypto when disabled', async () => {
    let fetchCalls = 0;
    const entropy = createEntropySource({
        enabled: false,
        fetchBytesFn: async () => {
            fetchCalls += 1;
            return Buffer.alloc(16, 0xaa);
        }
    });

    const { buffer, source } = await entropy.getRandomBytes(8);
    assert.equal(source, 'crypto');
    assert.equal(buffer.length, 8);
    assert.equal(fetchCalls, 0);
});

test('createEntropySource batches QRNG bytes and slices without overlap', async () => {
    let fetchCalls = 0;
    const entropy = createEntropySource({
        enabled: true,
        batchBytes: 16,
        fetchBytesFn: async (len) => {
            fetchCalls += 1;
            assert.equal(len, 16);
            return Buffer.from('00010203040506071011121314151617', 'hex');
        }
    });

    const first = await entropy.getRandomBytes(8);
    const second = await entropy.getRandomBytes(8);
    assert.equal(first.source, 'qrng');
    assert.equal(second.source, 'qrng');
    assert.equal(first.buffer.toString('hex'), '0001020304050607');
    assert.equal(second.buffer.toString('hex'), '1011121314151617');
    assert.equal(fetchCalls, 1);

    const third = await entropy.getRandomBytes(8);
    assert.equal(third.source, 'qrng');
    assert.equal(fetchCalls, 2);
});

test('createEntropySource coalesces concurrent refills into one request', async () => {
    let fetchCalls = 0;
    const entropy = createEntropySource({
        enabled: true,
        batchBytes: 24,
        fetchBytesFn: async () => {
            fetchCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            return Buffer.from(
                'aaaaaaaaaaaaaaaa' + 'bbbbbbbbbbbbbbbb' + 'cccccccccccccccc',
                'hex'
            );
        }
    });

    const results = await Promise.all([
        entropy.getRandomBytes(8),
        entropy.getRandomBytes(8),
        entropy.getRandomBytes(8)
    ]);

    assert.equal(fetchCalls, 1);
    assert.deepEqual(
        results.map((r) => [r.source, r.buffer.toString('hex')]),
        [
            ['qrng', 'aaaaaaaaaaaaaaaa'],
            ['qrng', 'bbbbbbbbbbbbbbbb'],
            ['qrng', 'cccccccccccccccc']
        ]
    );
});

test('createEntropySource falls back to local crypto when QRNG fails', async () => {
    const warnings = [];
    const fallbackBuf = Buffer.from('deadbeefcafebabe', 'hex');
    const entropy = createEntropySource({
        enabled: true,
        batchBytes: 16,
        fetchBytesFn: async () => {
            throw new Error('network down');
        },
        randomBytesFn: () => fallbackBuf,
        logger: { warn: (msg) => warnings.push(msg) }
    });

    const result = await entropy.getRandomBytes(8);
    assert.equal(result.source, 'crypto-fallback');
    assert.equal(result.buffer.toString('hex'), 'deadbeefcafebabe');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /network down/);
});

test('fetchLfdrHexBytes parses valid LfD JSON response and sends expected query params', async () => {
    let seenHref = '';
    const requestFn = createMockRequestFn({
        statusCode: 200,
        body: JSON.stringify({ length: 8, qrn: '0123456789abcdef' }),
        onRequest: (url) => {
            seenHref = url.href;
        }
    });

    const buf = await fetchLfdrHexBytes({
        apiUrl: 'https://lfdr.de/qrng_api/qrng',
        length: 8,
        timeoutMs: 1000,
        requestFn
    });

    assert.equal(seenHref, 'https://lfdr.de/qrng_api/qrng?length=8&format=HEX');
    assert.equal(buf.toString('hex'), '0123456789abcdef');
});

test('fetchLfdrHexBytes rejects on HTTP error, bad hex, malformed JSON, and timeout', async () => {
    await assert.rejects(
        () => fetchLfdrHexBytes({
            length: 8,
            timeoutMs: 1000,
            requestFn: createMockRequestFn({ statusCode: 429, body: 'Too Many Requests' })
        }),
        /HTTP 429/
    );

    await assert.rejects(
        () => fetchLfdrHexBytes({
            length: 8,
            timeoutMs: 1000,
            requestFn: createMockRequestFn({
                statusCode: 200,
                body: JSON.stringify({ length: 8, qrn: 'zzzz' })
            })
        }),
        /invalid hex payload/
    );

    await assert.rejects(
        () => fetchLfdrHexBytes({
            length: 8,
            timeoutMs: 1000,
            requestFn: createMockRequestFn({ statusCode: 200, body: '{not-json' })
        }),
        /Failed to parse QRNG API response/
    );

    await assert.rejects(
        () => fetchLfdrHexBytes({
            length: 8,
            timeoutMs: 100,
            requestFn: createMockRequestFn({ hang: true })
        }),
        /timed out/
    );
});
