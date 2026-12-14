'use strict';

/**
 * speed-down 冒烟测试：本地 HTTP 服务，覆盖
 *  1) 支持 Range 的多分片下载 + 字节级完整性校验
 *  2) 不支持 Range 的服务（单分片降级为普通 GET）
 *  3) 302 重定向跟随
 *  4) 传输中断 + 断点续传 + 校验
 *  5) 取消下载
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { Downloader } = require('../index.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-down-test-'));

function makePayload(size) {
    const buf = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i++) buf[i] = i % 251;
    return buf;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 通用测试服务端。
 * opts.supportRange  — 是否支持 Range（默认 true）
 * opts.redirect      — 根路径是否 302 到 /file
 * opts.abortAfterBytes — range 响应该字节数后强制断开（模拟中断），仅对 /file 生效
 */
function createServer(payload, opts = {}) {
    const supportRange = opts.supportRange !== false;
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            if (opts.redirect && req.url === '/') {
                res.writeHead(302, { Location: '/file' });
                return res.end();
            }

            const range = req.headers.range;
            if (range && supportRange) {
                const m = /^bytes=(\d+)-(\d*)$/.exec(range);
                if (!m) {
                    res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
                    return res.end();
                }
                const start = parseInt(m[1], 10);
                const end = m[2] ? Math.min(parseInt(m[2], 10), payload.length - 1) : payload.length - 1;
                if (start > end || start >= payload.length) {
                    res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
                    return res.end();
                }
                const chunk = payload.subarray(start, end + 1);
                res.writeHead(206, {
                    'Content-Range': `bytes ${start}-${end}/${payload.length}`,
                    'Accept-Ranges': 'bytes',
                    'Content-Length': chunk.length,
                    'Content-Type': 'application/octet-stream'
                });
                if (opts.abortAfterBytes && opts.abortAfterBytes < chunk.length) {
                    res.write(chunk.subarray(0, opts.abortAfterBytes));
                    return setTimeout(() => res.socket.destroy(), 10);
                }
                if (opts.delayMs) {
                    let off = 0;
                    const step = Math.max(1, Math.ceil(chunk.length / 8));
                    const timer = setInterval(() => {
                        if (off >= chunk.length) {
                            clearInterval(timer);
                            return res.end();
                        }
                        res.write(chunk.subarray(off, off + step));
                        off += step;
                    }, opts.delayMs);
                    return;
                }
                return res.end(chunk);
            }

            // 普通全量响应
            const headers = {
                'Content-Length': payload.length,
                'Content-Type': 'application/octet-stream'
            };
            if (supportRange) headers['Accept-Ranges'] = 'bytes';
            res.writeHead(200, headers);
            res.end(payload);
        });
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function urlFor(server, p = '/file') {
    return `http://127.0.0.1:${server.address().port}${p}`;
}

function closeServer(server) {
    return new Promise((resolve) => server.close(resolve));
}

function opts(extra = {}) {
    return Object.assign({
        concurrency: 4,
        chunkSize: 4096,
        saveThrottle: 10,
        progressThrottle: 10,
        tmpdir: tmpRoot,
        retries: 0,
        retryDelay: 5
    }, extra);
}

async function assertFile(file, payload) {
    const buf = await fsp.readFile(file);
    assert.strictEqual(buf.length, payload.length, `size mismatch: ${buf.length} != ${payload.length}`);
    assert.strictEqual(sha256(buf), sha256(payload), 'content hash mismatch');
}

async function runCase(name, fn) {
    process.stdout.write(`- ${name} ... `);
    try {
        await fn();
        console.log('OK');
    } catch (e) {
        console.log('FAIL');
        console.error(e.message || e);
        process.exitCode = 1;
    }
}

(async () => {
    const payload = makePayload(128 * 1024 + 777);

    await runCase('多分片下载 + 字节级完整性', async () => {
        const server = await createServer(payload);
        try {
            const target = path.join(tmpRoot, 'multi.bin');
            const dl = new Downloader(urlFor(server), target, opts({ concurrency: 5 }));
            let lastPct = 0;
            let progressCalls = 0;
            dl.onProgress((pct) => { lastPct = Math.max(lastPct, pct); progressCalls++; });
            dl.onError((e) => console.error('    [dl error]', e.message));
            assert.strictEqual(await dl.download(), true, 'download should succeed');
            assert.ok(dl.threadsCount > 1, 'should split into multiple chunks');
            assert.ok(progressCalls > 0, 'progress callback should fire');
            assert.ok(lastPct > 0.9, `progress should approach 1, got ${lastPct}`);
            await assertFile(target, payload);
            assert.ok(!fs.existsSync(target + '.part'), '.part must be renamed away');
        } finally {
            await closeServer(server);
        }
    });

    await runCase('不支持 Range 降级为单分片', async () => {
        const server = await createServer(payload, { supportRange: false });
        try {
            const target = path.join(tmpRoot, 'norange.bin');
            const dl = new Downloader(urlFor(server), target, opts());
            dl.onError((e) => console.error('    [dl error]', e.message));
            assert.strictEqual(await dl.download(), true, 'download should succeed');
            assert.strictEqual(dl.threadsCount, 1, 'should degrade to 1 thread');
            await assertFile(target, payload);
        } finally {
            await closeServer(server);
        }
    });

    await runCase('302 重定向跟随', async () => {
        const server = await createServer(payload, { redirect: true });
        try {
            const target = path.join(tmpRoot, 'redirect.bin');
            const dl = new Downloader(urlFor(server, '/'), target, opts());
            assert.strictEqual(await dl.download(), true, 'download should succeed');
            await assertFile(target, payload);
        } finally {
            await closeServer(server);
        }
    });

    await runCase('传输中断 + 断点续传', async () => {
        // 同一个服务端 + 可变开关，保证 URL / filekey 不变，能复用断点
        const control = { abortAfterBytes: 200 };
        const server = await createServer(payload, control);
        const target = path.join(tmpRoot, 'resume.bin');
        const url = urlFor(server);
        try {
            const d1 = new Downloader(url, target, opts({
                concurrency: 3, chunkSize: 4096, retries: 0
            }));
            assert.strictEqual(await d1.download(), false, 'first download should fail');
            assert.ok(fs.existsSync(target + '.part'), '.part should remain after failure');
            assert.ok(fs.existsSync(d1.taskPath), 'task file should remain after failure');
            const doneBefore = d1.threadsInfo.reduce((s, t) => s + t.downloaded, 0);
            assert.ok(doneBefore > 0, 'partial bytes should have been saved');

            // 关闭中断开关后重试，应从已下载位置续传
            control.abortAfterBytes = 0;
            const d2 = new Downloader(url, target, opts({
                concurrency: 3, chunkSize: 4096, retries: 0
            }));
            assert.strictEqual(await d2.download(), true, 'resumed download should succeed');
            await assertFile(target, payload);
            assert.ok(!fs.existsSync(target + '.part'), '.part must be renamed away');
        } finally {
            await closeServer(server);
        }
    });

    await runCase('取消下载', async () => {
        const server = await createServer(payload, { delayMs: 20 });
        try {
            const target = path.join(tmpRoot, 'cancel.bin');
            const dl = new Downloader(urlFor(server), target, opts());
            const p = dl.download();
            setTimeout(() => dl.cancel(), 30);
            const ok = await p;
            assert.strictEqual(ok, false, 'cancelled download should return false');
            assert.ok(dl.lastError && /cancel/i.test(dl.lastError.message), 'lastError should mention cancel');
        } finally {
            await closeServer(server);
        }
    });

    await fsp.rm(tmpRoot, { recursive: true, force: true });
    console.log('\nDone.');
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
