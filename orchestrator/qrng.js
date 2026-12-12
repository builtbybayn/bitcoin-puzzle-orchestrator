import crypto from 'crypto';
import http from 'http';
import https from 'https';

export const DEFAULT_QRNG_API_URL = 'https://lfdr.de/qrng_api/qrng';
export const DEFAULT_QRNG_BATCH_BYTES = 256;
export const DEFAULT_QRNG_TIMEOUT_MS = 3000;

/**
 * Parse common truthy environment variable values ("1", "true", "yes", "on").
 */
export function parseBooleanEnv(value) {
    if (typeof value !== 'string') return Boolean(value);
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * Parse a bounded positive integer from an environment variable string.
 */
export function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return Math.min(parsed, max);
}

/**
 * Fetch `length` quantum random bytes from the LfD QRNG REST API.
 */
export function fetchLfdrHexBytes({
    apiUrl = DEFAULT_QRNG_API_URL,
    length,
    timeoutMs = DEFAULT_QRNG_TIMEOUT_MS,
    requestFn
}) {
    return new Promise((resolve, reject) => {
        let url;
        try {
            url = new URL(apiUrl);
        } catch (err) {
            return reject(new Error(`Invalid QRNG_API_URL: ${err.message}`));
        }

        const client = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
        if (!client) {
            return reject(new Error(`Unsupported QRNG URL protocol: ${url.protocol}`));
        }

        url.searchParams.set('length', String(length));
        url.searchParams.set('format', 'HEX');

        const maxResponseBytes = (length * 2) + 4096;
        let settled = false;
        const finish = (err, result) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve(result);
        };

        const doGet = requestFn ?? client.get.bind(client);
        const req = doGet(url, { headers: { Accept: 'application/json' } }, (res) => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
                res.resume();
                return finish(new Error(`QRNG API returned HTTP ${res.statusCode}`));
            }

            const chunks = [];
            let totalBytes = 0;

            res.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > maxResponseBytes) {
                    res.destroy();
                    req.destroy();
                    return finish(new Error('QRNG API response exceeded maximum expected size'));
                }
                chunks.push(chunk);
            });

            res.on('end', () => {
                try {
                    const body = Buffer.concat(chunks).toString('utf8');
                    const payload = JSON.parse(body);
                    const hex = typeof payload?.qrn === 'string' ? payload.qrn.trim() : '';
                    const expectedHexLen = length * 2;

                    if (hex.length !== expectedHexLen || !/^[0-9a-fA-F]+$/.test(hex)) {
                        return finish(new Error(`QRNG API returned invalid hex payload (expected ${expectedHexLen} hex chars)`));
                    }

                    const buf = Buffer.from(hex, 'hex');
                    if (buf.length !== length) {
                        return finish(new Error(`QRNG decoded buffer length mismatch (${buf.length} != ${length})`));
                    }
                    finish(null, buf);
                } catch (err) {
                    finish(new Error(`Failed to parse QRNG API response: ${err.message}`));
                }
            });

            res.on('error', (err) => finish(err));
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`QRNG API request timed out after ${timeoutMs}ms`));
        });

        req.on('error', (err) => finish(err));
    });
}

/**
 * Create an entropy source that uses a pooled QRNG HTTP API when enabled,
 * falling back seamlessly to Node.js `crypto.randomBytes` on any failure.
 */
export function createEntropySource(options = {}) {
    const enabled = options.enabled ?? parseBooleanEnv(process.env.QUANTUM_RNG);
    const apiUrl = (options.apiUrl ?? process.env.QRNG_API_URL ?? DEFAULT_QRNG_API_URL).trim() || DEFAULT_QRNG_API_URL;
    const batchBytes = parsePositiveInt(
        options.batchBytes ?? process.env.QRNG_BATCH_BYTES,
        DEFAULT_QRNG_BATCH_BYTES,
        8,
        65536
    );
    const timeoutMs = parsePositiveInt(
        options.timeoutMs ?? process.env.QRNG_TIMEOUT_MS,
        DEFAULT_QRNG_TIMEOUT_MS,
        250,
        30000
    );

    const fetchBytesFn = options.fetchBytesFn ?? ((length) => fetchLfdrHexBytes({ apiUrl, length, timeoutMs }));
    const randomBytesFn = options.randomBytesFn ?? crypto.randomBytes;
    const logger = options.logger ?? console;

    let bytePool = Buffer.alloc(0);
    let inFlightRefill = null;

    function refillPool(fetchLength) {
        if (inFlightRefill) return inFlightRefill;

        inFlightRefill = (async () => {
            try {
                const freshBytes = await fetchBytesFn(fetchLength);
                if (!Buffer.isBuffer(freshBytes) || freshBytes.length < fetchLength) {
                    throw new Error('QRNG returned insufficient bytes');
                }
                bytePool = bytePool.length > 0 ? Buffer.concat([bytePool, freshBytes]) : freshBytes;
                return true;
            } catch (err) {
                logger.warn(`[QRNG] Unavailable (${err.message}); falling back to local crypto.randomBytes.`);
                return false;
            } finally {
                inFlightRefill = null;
            }
        })();

        return inFlightRefill;
    }

    async function getRandomBytes(byteLength = 8) {
        if (!Number.isInteger(byteLength) || byteLength < 1) {
            throw new RangeError(`byteLength must be a positive integer, got ${byteLength}`);
        }

        if (!enabled) {
            return { buffer: randomBytesFn(byteLength), source: 'crypto' };
        }

        while (bytePool.length < byteLength) {
            const fetchLength = Math.max(batchBytes, byteLength);
            const ok = await refillPool(fetchLength);
            if (!ok) {
                return { buffer: randomBytesFn(byteLength), source: 'crypto-fallback' };
            }
        }

        // Copy the slice so the backing batch buffer can be GC'd once consumed.
        const buffer = Buffer.from(bytePool.subarray(0, byteLength));
        bytePool = bytePool.length === byteLength ? Buffer.alloc(0) : bytePool.subarray(byteLength);
        return { buffer, source: 'qrng' };
    }

    return {
        getRandomBytes,
        getConfig: () => ({ enabled, apiUrl, batchBytes, timeoutMs })
    };
}
