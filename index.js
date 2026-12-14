'use strict';

/**
 * speed-down — 单进程并发分片下载
 *
 * 相比旧版（child_process.fork + 临时分片合并）：
 * - 无子进程、无 IPC、无合并步骤
 * - 单个 .part 文件 + fd 定位写入（pwrite 语义，各分片天然隔离）
 * - 完成 rename 原子提交，路径上永远看不到半成品
 * - 断点续传 / 分片重试 / 取消 / 重定向跟随 / HTTP(S) 代理
 * - 仅依赖 Node 内置模块
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');

const debug = (msg) => console.log(msg);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REDIRECT_CODES = [301, 302, 303, 307, 308];

class Downloader {
    constructor(url, filename, options = {}) {
        this.options = Object.assign({
            concurrency: 4,
            threadMemory: 1073741824, // 1GB，沿用旧版 thread_memery 语义
            chunkSize: null,          // 显式指定分片大小时优先
            timeout: 30000,
            retries: 3,
            retryDelay: 800,
            progressThrottle: 200,
            saveThrottle: 1000,
            headers: {},
            proxy: null,
            tmpdir: os.tmpdir(),
            continuingly: true,
            followRedirects: 5
        }, options);

        // 兼容旧版拼写
        if (this.options.thread_memery != null) this.options.threadMemory = this.options.thread_memery;

        this.url = url;
        this.filename = path.resolve(filename);
        this.filekey = crypto.createHash('md5').update(url).digest('hex');
        this.partFile = this.filename + '.part';

        this.progressFunction = null;
        this.errorFunction = null;
        this.progress = 0;
        this.lastError = null;

        this._cancelled = false;
        this._activeRequests = new Set();
        this._lastEmit = 0;
        this._lastSave = 0;
    }

    // ---------------- 对外 API ----------------

    onProgress(fn) { this.progressFunction = fn; }
    onError(fn) { this.errorFunction = fn; }

    cancel() {
        this._cancelled = true;
        for (const req of this._activeRequests) {
            req.destroy(new Error('download cancelled'));
        }
    }

    getProgress() { return this.updateProgress(); }

    // ---------------- HTTP 层 ----------------

    _parseProxy(proxy) {
        if (!proxy) return null;
        try {
            const u = proxy.includes('://') ? new URL(proxy) : new URL('http://' + proxy);
            return { hostname: u.hostname, port: parseInt(u.port, 10) || 80 };
        } catch (_) {
            return null;
        }
    }

    /**
     * 发起请求并跟随重定向。返回 { res, req, finalUrl }。
     * 注意：调用方必须自行消费/销毁 res，否则连接会挂住。
     */
    _request(method, targetUrl, headers = {}, redirects = this.options.followRedirects) {
        return new Promise((resolve, reject) => {
            let u;
            try {
                u = new URL(targetUrl);
            } catch (e) {
                return reject(e);
            }

            const isHttps = u.protocol === 'https:';
            const proxy = this._parseProxy(this.options.proxy);
            const reqHeaders = Object.assign({}, headers);

            // 禁止压缩：否则 content-length 与实际写入字节不一致
            if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'accept-encoding')) {
                reqHeaders['Accept-Encoding'] = 'identity';
            }

            const fire = (opts) => {
                const mod = isHttps ? https : http;
                const req = mod.request(opts, (res) => {
                    if (REDIRECT_CODES.includes(res.statusCode) && res.headers.location && redirects > 0) {
                        res.resume();
                        let next = res.headers.location;
                        try {
                            next = new URL(next, u.href).href;
                        } catch (e) {
                            return reject(e);
                        }
                        const nextMethod = (res.statusCode === 303 && method !== 'GET') ? 'GET' : method;
                        this._request(nextMethod, next, reqHeaders, redirects - 1).then(resolve, reject);
                        return;
                    }
                    resolve({ res, req, finalUrl: u.href });
                });
                this._activeRequests.add(req);
                req.on('close', () => this._activeRequests.delete(req));
                req.setTimeout(this.options.timeout, () => {
                    req.destroy(new Error('request timeout'));
                });
                req.on('error', reject);
                req.end();
            };

            const base = {
                hostname: u.hostname,
                port: u.port || (isHttps ? 443 : 80),
                path: u.pathname + u.search,
                method,
                headers: reqHeaders,
                rejectUnauthorized: false
            };

            if (!proxy) return fire(base);

            if (!isHttps) {
                reqHeaders.Host = u.host;
                return fire(Object.assign({}, base, {
                    hostname: proxy.hostname,
                    port: proxy.port,
                    path: u.href
                }));
            }

            // HTTPS over HTTP 代理：先 CONNECT 建隧道，再在隧道上跑 TLS
            const connectReq = http.request({
                host: proxy.hostname,
                port: proxy.port,
                method: 'CONNECT',
                path: `${u.hostname}:${u.port || 443}`,
                headers: { Host: u.hostname },
                timeout: this.options.timeout
            });
            this._activeRequests.add(connectReq);
            connectReq.on('close', () => this._activeRequests.delete(connectReq));
            connectReq.on('connect', (connectRes, socket) => {
                if (connectRes.statusCode !== 200) {
                    socket.destroy();
                    return reject(new Error('proxy CONNECT failed: ' + connectRes.statusCode));
                }
                fire(Object.assign({}, base, {
                    createConnection: () => tls.connect({
                        socket,
                        servername: u.hostname,
                        rejectUnauthorized: false
                    })
                }));
            });
            connectReq.on('error', reject);
            connectReq.on('timeout', () => connectReq.destroy(new Error('proxy connect timeout')));
            connectReq.end();
        });
    }

    /** 探测文件信息；优先 HEAD，失败回退 Range: bytes=0-0 */
    async getRemoteFileInfo() {
        const headers = Object.assign({}, this.options.headers);

        try {
            const { res, finalUrl } = await this._request('HEAD', this.url, headers);
            res.resume();
            const length = parseInt(res.headers['content-length'], 10);
            if (res.statusCode === 200 && Number.isFinite(length) && length > 0) {
                return {
                    length,
                    type: res.headers['content-type'] || '',
                    range: /bytes/i.test(res.headers['accept-ranges'] || ''),
                    finalUrl
                };
            }
        } catch (_) {
            // HEAD 不支持/被拒，走回退
        }

        const rangeHeaders = Object.assign({}, headers, { Range: 'bytes=0-0' });
        const { res, finalUrl } = await this._request('GET', this.url, rangeHeaders);
        const contentRange = res.headers['content-range'];
        let length = NaN;
        if (res.statusCode === 206 && contentRange) {
            length = parseInt(String(contentRange).split('/').pop(), 10);
        } else {
            length = parseInt(res.headers['content-length'], 10);
        }
        res.resume();
        await new Promise((resolve) => {
            res.once('end', resolve);
            res.once('close', resolve);
        });

        if (!Number.isFinite(length) || length <= 0) {
            const err = new Error('cannot determine remote file size');
            this._fail(err);
            throw err;
        }
        return {
            length,
            type: res.headers['content-type'] || '',
            range: res.statusCode === 206,
            finalUrl
        };
    }

    // ---------------- 任务与断点 ----------------

    _taskPath(count) {
        return path.resolve(this.options.tmpdir, `${this.filekey}-${count}.json`);
    }

    async _prepareThreads() {
        const count = this.threadsCount;
        const taskPath = this._taskPath(count);
        const chunkSize = Math.ceil(this.filesize / count);

        const fresh = () => Array.from({ length: count }, (_, i) => ({
            key: `${this.filekey}-${i}`,
            start: i * chunkSize,
            end: Math.min(this.filesize - 1, (i + 1) * chunkSize - 1),
            downloaded: 0,
            retries: 0
        }));

        let threads = fresh();

        if (this.options.continuingly && this.rangeSupported) {
            try {
                const saved = JSON.parse(await fsp.readFile(taskPath, 'utf8'));
                const partStat = await fsp.stat(this.partFile);
                if (saved.filesize === this.filesize &&
                    Array.isArray(saved.threads) &&
                    saved.threads.length === count &&
                    partStat.size === this.filesize) {
                    const base = fresh();
                    threads = saved.threads.map((t, i) => {
                        const len = base[i].end - base[i].start + 1;
                        const downloaded = Number.isFinite(t.downloaded)
                            ? Math.max(0, Math.min(len, Math.floor(t.downloaded)))
                            : 0;
                        return Object.assign({}, base[i], { downloaded, retries: 0 });
                    });
                }
            } catch (_) {
                // 没有有效断点，从头开始
            }
        }

        this.threadsInfo = threads;
        // 兼容旧版字段：threads_info 是以 key 为键的对象
        this.threads_info = Object.fromEntries(threads.map((t) => [t.key, t]));
        this.taskPath = taskPath;

        await fsp.mkdir(path.dirname(this.partFile), { recursive: true });
        let flag = 'w+';
        if (this.options.continuingly) {
            try {
                await fsp.access(this.partFile, fs.constants.F_OK);
                flag = 'r+';
            } catch (_) {
                // 文件不存在，用 w+ 创建
            }
        }
        const fd = await fsp.open(this.partFile, flag);
        try {
            // 固定文件大小，便于断点校验；稀疏分配，不实际占用磁盘
            await fd.truncate(this.filesize);
        } finally {
            await fd.close();
        }
    }

    async _saveTask(force = false) {
        const now = Date.now();
        if (!force && now - this._lastSave < this.options.saveThrottle) return;
        this._lastSave = now;
        try {
            await fsp.writeFile(this.taskPath, JSON.stringify({
                url: this.url,
                filesize: this.filesize,
                finalUrl: this.finalUrl,
                updatedAt: now,
                threads: this.threadsInfo.map((t) => ({
                    key: t.key,
                    start: t.start,
                    end: t.end,
                    downloaded: t.downloaded
                }))
            }));
        } catch (e) {
            debug('save task failed: ' + e.message);
        }
    }

    updateProgress() {
        if (!this.filesize) return 0;
        const done = (this.threadsInfo || []).reduce((sum, t) => sum + t.downloaded, 0);
        this.progress = Math.min(1, done / this.filesize);
        return this.progress;
    }

    _emitProgress(force = false) {
        const now = Date.now();
        if (!force && now - this._lastEmit < this.options.progressThrottle) return;
        this._lastEmit = now;
        if (!this.progressFunction) return;

        const pct = this.updateProgress();
        const active = (this.threadsInfo || []).find(
            (t) => t.downloaded > 0 && t.downloaded < (t.end - t.start + 1)
        ) || (this.threadsInfo || [])[0];

        // 兼容旧版签名 (pct, threadsInfo, pinfo)
        if (active) {
            const total = active.end - active.start + 1;
            this.progressFunction(pct, this.threads_info, {
                key: active.key,
                progress: {
                    percent: active.downloaded / total,
                    transferred: active.downloaded,
                    total
                }
            });
        } else {
            this.progressFunction(pct, this.threads_info, {
                key: '',
                progress: { percent: pct }
            });
        }
    }

    _fail(err) {
        this.lastError = err;
        if (this.errorFunction) this.errorFunction(err);
    }

    // ---------------- 分片下载 ----------------

    _downloadRangeOnce(thread, fd) {
        return new Promise((resolve, reject) => {
            const len = thread.end - thread.start + 1;
            const remaining = len - thread.downloaded;
            if (remaining <= 0) return resolve();

            const from = thread.start + thread.downloaded;
            const headers = Object.assign({}, this.options.headers);
            if (this.rangeSupported) {
                headers.Range = `bytes=${from}-${thread.end}`;
            }

            let settled = false;
            const done = (fn, value) => {
                if (settled) return;
                settled = true;
                fn(value);
            };

            this._request('GET', this.finalUrl, headers).then(({ res }) => {
                const expected = this.rangeSupported ? 206 : 200;
                if (res.statusCode !== expected) {
                    res.resume();
                    return done(reject, new Error(
                        `unexpected status ${res.statusCode}, expected ${expected}`
                    ));
                }

                let received = 0;
                let writeError = null;
                let writeChain = Promise.resolve();

                res.on('data', (chunk) => {
                    if (writeError) {
                        res.pause();
                        return;
                    }
                    received += chunk.length;
                    if (received > remaining) {
                        res.destroy(new Error('server returned more bytes than requested'));
                        return;
                    }
                    const pos = from + received - chunk.length;
                    // 背压：等本次落盘后再恢复读取，避免内存堆积
                    res.pause();
                    writeChain = writeChain.then(async () => {
                        await fd.write(chunk, 0, chunk.length, pos);
                        thread.downloaded = (from - thread.start) + received;
                        this._emitProgress();
                        this._saveTask();
                        if (!writeError) res.resume();
                    }).catch((e) => {
                        writeError = e;
                        res.destroy(e);
                    });
                });

                res.on('end', () => {
                    writeChain.then(() => {
                        if (writeError) return done(reject, writeError);
                        if (received !== remaining) {
                            return done(reject, new Error(
                                `incomplete range: got ${received}, expected ${remaining}`
                            ));
                        }
                        done(resolve);
                    }, (e) => done(reject, e));
                });

                res.on('error', (e) => done(reject, e));
            }, reject);
        });
    }

    async _downloadThread(thread, fd) {
        const len = thread.end - thread.start + 1;
        while (thread.downloaded < len) {
            if (this._cancelled) throw new Error('download cancelled');
            try {
                await this._downloadRangeOnce(thread, fd);
                return;
            } catch (err) {
                if (this._cancelled || err.message === 'download cancelled') throw err;
                thread.retries++;
                if (thread.retries > this.options.retries) {
                    throw new Error(
                        `thread ${thread.key} failed after ${this.options.retries} retries: ${err.message}`
                    );
                }
                await sleep(this.options.retryDelay * Math.pow(2, thread.retries - 1));
            }
        }
    }

    async threadsDownload() {
        const fd = await fsp.open(this.partFile, 'r+');
        try {
            const pending = this.threadsInfo.filter(
                (t) => t.downloaded < (t.end - t.start + 1)
            );
            this._emitProgress(true);
            await Promise.all(pending.map((t) => this._downloadThread(t, fd)));
            await this._saveTask(true);
            return true;
        } finally {
            await fd.close();
        }
    }

    async commit() {
        await this._saveTask(true);
        await fsp.rename(this.partFile, this.filename);
        await fsp.unlink(this.taskPath).catch(() => {});
        this._emitProgress(true);
    }

    async download() {
        this._cancelled = false;
        this.lastError = null;

        try {
            const info = await this.getRemoteFileInfo();
            if (!info.length) return null;

            this.finalUrl = info.finalUrl;
            this.filesize = info.length;
            this.fileType = info.type;
            this.rangeSupported = !!info.range;

            if (!info.range) {
                // 服务端不支持 Range：必须单分片，否则每个请求都会拿到全量数据
                this.threadsCount = 1;
            } else if (this.options.chunkSize > 0) {
                this.threadsCount = Math.ceil(this.filesize / this.options.chunkSize);
            } else {
                this.threadsCount = Math.max(
                    Math.ceil(this.filesize / this.options.threadMemory),
                    this.options.concurrency
                );
            }
            this.threadsCount = Math.max(1, Math.min(this.threadsCount, this.filesize));

            await this._prepareThreads();
            const ok = await this.threadsDownload();
            if (ok) await this.commit();
            return ok;
        } catch (err) {
            this._fail(err);
            return false;
        } finally {
            for (const req of this._activeRequests) req.destroy();
            this._activeRequests.clear();
        }
    }
}

module.exports = { Downloader };

if (require.main === module) {
    const url = 'http://v3-xg-web.ixigua.com/4350cbef8e9a283579b1a50b190f0c71/617f76d0/video/tos/cn/tos-cn-o-0004/d67a18538c524b52bf8ee458802eb245/media-video-avc1/';
    const downloader = new Downloader(url, 'video.mp4', {
        concurrency: 5,
        progressThrottle: 2000
    });
    downloader.onProgress((pct, tinfo, pinfo) => {
        console.log(pct, pinfo.key, pinfo.progress.percent);
    });
    downloader.onError((err) => console.error(err));
    downloader.download().then((ok) => console.log('download ' + (ok ? 'success' : 'fail')));
}
