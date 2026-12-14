# speed-down

Node.js 大文件分片下载工具（v2 单进程架构）。

## v2 架构

- **单进程并发**：用原生 `http/https` 并发发起多个 Range 请求，无 `child_process.fork`、无 IPC 开销，可直接用于 Electron 主进程。
- **fd 定位写入**：单个 `.part` 文件，各分片通过 `fd.write(chunk, ..., position)` 写入各自偏移，无需合并步骤、无内存堆积。
- **原子提交**：下载完成后 `rename(.part, target)`，目标路径上不会出现半成品。
- **断点续传**：进度写入临时 task 文件，中断后从各分片已下载字节处继续。
- **健壮性**：分片失败自动重试（指数退避）、重定向跟随、超时控制、主动取消、按字节加权进度。
- **零依赖**：仅使用 Node 内置模块（Node >= 14）。

## 安装

```
npm install speed-down
```

全局安装请加 `-g`。

## CLI

```
speed-down "http://xxx/big-file.zip" big-file.zip 4
```

第 3 个参数为并发分片数（可选，默认 4）。

## API

```js
const { Downloader } = require('speed-down');

(async () => {
    const downloader = new Downloader('http://example.com/file.mp4', 'file.mp4', {
        concurrency: 8,          // 并发分片数
        chunkSize: 8 * 1024 * 1024, // 每片大小（可选，指定后覆盖 concurrency 计算）
        retries: 3,              // 每片失败重试次数
        timeout: 30000,          // 请求超时 ms
        progressThrottle: 200,   // 进度回调节流 ms
        headers: {},             // 自定义请求头
        proxy: null              // 可选 http(s) 代理地址
    });

    downloader.onProgress((pct, threadsInfo, pinfo) => {
        console.log('progress:', (pct * 100).toFixed(1) + '%');
    });
    downloader.onError((err) => console.error('error:', err.message));

    const ok = await downloader.download();
    console.log(ok ? 'success' : 'fail', downloader.lastError || '');

    // 需要中途取消时：
    // downloader.cancel();
})();
```

### 选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `concurrency` | 4 | 并发分片数 |
| `threadMemory` | 1GB | 按文件大小自动计算分片数的参考值 |
| `chunkSize` | null | 显式指定每片字节数，优先于并发数 |
| `retries` | 3 | 单片失败重试次数 |
| `retryDelay` | 800ms | 重试基础延迟（指数退避） |
| `timeout` | 30000ms | 请求超时 |
| `progressThrottle` | 200ms | 进度回调节流 |
| `saveThrottle` | 1000ms | 断点进度落盘节流 |
| `continuingly` | true | 是否启用断点续传 |
| `tmpdir` | os.tmpdir() | task 文件目录 |
| `headers` | {} | 自定义请求头 |
| `proxy` | null | HTTP(S) 代理 |

### 方法

- `download()`：`Promise<boolean>`，成功返回 `true`，失败返回 `false`（原因见 `lastError`）。
- `cancel()`：取消下载，未完成时会保留 `.part` 与 task 文件供下次续传。
- `onProgress(fn)` / `onError(fn)`：事件回调。
- `getProgress()`：当前进度 `[0,1]`。

## 测试

```
npm test
```

覆盖多分片下载、无 Range 降级、重定向、中断续传、取消。
