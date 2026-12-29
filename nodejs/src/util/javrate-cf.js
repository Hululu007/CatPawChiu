/**
 * JavRate Cloudflare 桥接客户端
 *
 * www.javrate.com 启用了 Cloudflare Managed Challenge，Node 原生 TLS 指纹（含 http2 / axios）
 * 一律 403；curl_cffi 模拟 Chrome TLS 指纹可直接 200。这里惰性拉起内嵌的 Python 桥接脚本
 * （写到 %LOCALAPPDATA%/CatPawOpen/，避免 CJS 单文件 bundle 里 import.meta.url 不可用），
 * Node 侧通过 127.0.0.1 复用同一个浏览器指纹会话。
 *
 * 稳定性要点：
 * - 每个 Node 进程启动时用系统分配的**随机空闲端口**，不再固定 19198：旧的/残留的桥接进程
 *   （宿主重启后 unref 子进程会残留）不会再占住端口导致新桥接起不来、请求卡满 45s；
 * - 桥接进程带空闲自动退出（默认 600s），残留进程不会长期堆积；
 * - 单次请求有总预算（默认 15s，低于客户端 20s 超时），超时/异常会重启桥接重试一次；
 * - Python 侧用互斥锁串行访问 curl_cffi Session（Session 非线程安全），遇到 CF 质询页会换会话重试。
 *
 * 若运行环境没有 curl_cffi，bridge 启动时会自动 pip install 一次；缺失 Python 时：
 * 请求直接失败（不影响其它站源）。
 */
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import net from 'node:net';
import path from 'node:path';
import axios from 'axios';

const SITE = 'https://www.javrate.com';
const START_TIMEOUT = 10000; // 桥接冷启动最长等待
const REQUEST_BUDGET = 15000; // 单次 fetchPage 总预算（客户端 20s 超时，留余量）
const IDLE_SECONDS = 600; // 桥接空闲自动退出

const BRIDGE_CODE = `"""JavRate Cloudflare bridge (managed by CatPawOpen)."""
import base64
import json
import os
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 19198
IDLE_TIMEOUT = float(sys.argv[2]) if len(sys.argv) > 2 else 600.0
ALLOW_HOSTS = {'www.javrate.com', 'javrate.com'}

try:
    from curl_cffi import requests
except ImportError:
    subprocess.check_call([sys.executable, '-m', 'pip', 'install', 'curl_cffi', '-q'])
    from curl_cffi import requests

LOCK = threading.Lock()
SESSION = requests.Session(impersonate='chrome')
LAST_ACTIVE = time.time()
CHALLENGE_HINTS = (b'Just a moment', b'challenge-platform', b'cf-challenge', b'Attention Required')


def fresh_session():
    global SESSION
    try:
        SESSION.close()
    except Exception:
        pass
    SESSION = requests.Session(impersonate='chrome')


def is_challenge(status, content):
    if status in (403, 429, 503):
        return True
    head = content[:4096] if isinstance(content, (bytes, bytearray)) else b''
    return any(h in head for h in CHALLENGE_HINTS)


def do_request(method, url, headers, timeout):
    global LAST_ACTIVE
    with LOCK:
        LAST_ACTIVE = time.time()
        try:
            r = SESSION.request(method, url, headers=headers, timeout=timeout, allow_redirects=True)
        except Exception:
            fresh_session()
            r = SESSION.request(method, url, headers=headers, timeout=timeout, allow_redirects=True)
        if is_challenge(r.status_code, r.content):
            fresh_session()
            try:
                SESSION.get('https://www.javrate.com/', timeout=timeout)
            except Exception:
                pass
            r = SESSION.request(method, url, headers=headers, timeout=timeout, allow_redirects=True)
        LAST_ACTIVE = time.time()
        return r


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def _json(self, code, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(code)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except OSError:
            pass

    def do_GET(self):
        if self.path == '/ping':
            return self._json(200, {'ok': True})
        return self._json(404, {'error': 'not found'})

    def do_POST(self):
        if self.path == '/shutdown':
            self._json(200, {'ok': True})
            threading.Thread(target=lambda: (time.sleep(0.05), os._exit(0)), daemon=True).start()
            return
        if self.path != '/fetch':
            return self._json(404, {'error': 'not found'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            url = str(body.get('url') or '')
            parsed = urlparse(url)
            host = parsed.hostname or ''
            if parsed.scheme != 'https' or (host not in ALLOW_HOSTS and not host.endswith('.avking.xyz')):
                return self._json(403, {'error': 'host not allowed'})
            headers = body.get('headers') or {}
            if isinstance(headers, dict):
                headers = {str(k): str(v) for k, v in headers.items()}
            timeout = min(45, max(3, float(body.get('timeout') or 20)))
            r = do_request(body.get('method') or 'GET', url, headers, timeout)
            as_base64 = bool(body.get('base64'))
            payload = (
                base64.b64encode(r.content).decode('ascii')
                if as_base64 else r.content.decode('utf-8', 'replace')
            )
            return self._json(200, {
                'status': r.status_code,
                'url': str(r.url),
                'data': payload,
                'base64': as_base64,
            })
        except Exception as e:
            return self._json(502, {'error': str(e)})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != 'nt'

    def server_bind(self):
        if os.name == 'nt' and hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        super().server_bind()


def idle_watchdog():
    while True:
        time.sleep(5)
        if time.time() - LAST_ACTIVE > IDLE_TIMEOUT:
            os._exit(0)


if __name__ == '__main__':
    threading.Thread(target=idle_watchdog, daemon=True).start()
    Server(('127.0.0.1', PORT), Handler).serve_forever()
`;

const PY_CANDIDATES = [
  process.env.JAVRATE_PYTHON,
  'C:/Python/Python313/python.exe',
  'C:/Users/Qiu/.workbuddy/binaries/python/versions/3.13.12/python.exe',
  'python',
].filter(Boolean);

let child = null;
let base = '';
let starting = null;
let childExited = false;

function findPython() {
  return PY_CANDIDATES.find((p) => p === 'python' || existsSync(p));
}

function bridgePath() {
  const dir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'CatPawOpen')
    : path.join(tmpdir(), 'CatPawOpen');
  try { mkdirSync(dir, {recursive: true}); } catch { /* use tmpdir */ }
  const file = path.join(dir, 'javrate-cf-bridge.py');
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== BRIDGE_CODE) {
      writeFileSync(file, BRIDGE_CODE, 'utf8');
    }
  } catch (e) {
    console.warn('[javrate-cf] 写入桥接脚本失败:', e?.message || e);
    return '';
  }
  return file;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

async function ping() {
  if (!base) return false;
  try {
    const r = await axios.get(`${base}/ping`, {timeout: 600, proxy: false});
    return r.status === 200;
  } catch {
    return false;
  }
}

async function ensureBridge(deadline = Date.now() + START_TIMEOUT) {
  if (base && (await ping())) return true;
  if (starting) return starting;
  starting = (async () => {
    const py = findPython();
    if (!py) {
      console.warn('[javrate-cf] 未找到 Python，无法启动 Cloudflare 桥接');
      return false;
    }
    const file = bridgePath();
    if (!file) return false;
    let port;
    try {
      port = await freePort();
    } catch (e) {
      console.warn('[javrate-cf] 分配本地端口失败:', e?.message || e);
      return false;
    }
    childExited = false;
    try {
      child = spawn(py, [file, String(port), String(IDLE_SECONDS)], {stdio: 'ignore', windowsHide: true});
      child.unref();
      child.on('exit', () => { child = null; childExited = true; });
    } catch (e) {
      console.warn('[javrate-cf] 启动失败:', e?.message || e);
      return false;
    }
    base = `http://127.0.0.1:${port}`;
    const limit = Math.min(deadline, Date.now() + START_TIMEOUT);
    while (Date.now() < limit) {
      if (await ping()) return true;
      if (childExited) {
        console.warn('[javrate-cf] 桥接进程提前退出');
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    base = '';
    console.warn('[javrate-cf] 桥接服务就绪超时');
    return false;
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

async function stopBridge() {
  const c = child;
  child = null;
  base = '';
  if (!c) return;
  try { c.kill(); } catch { /* ignore */ }
  await new Promise((resolve) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      resolve();
    };
    try { c.once('exit', fin); } catch { fin(); }
    setTimeout(fin, 800);
  });
}

function isChallenge(status, body) {
  if (status === 403 || status === 429 || status === 503) return true;
  const head = String(body || '').slice(0, 4096);
  return /Just a moment|challenge-platform|cf-challenge|Attention Required/i.test(head);
}

/**
 * 通过桥接请求 javrate 页面（自动跟随跳转、复用 cookie）
 * @param {string} pathOrUrl 相对路径或绝对 URL
 * @param {Object} [options] {timeout?: 单次上游超时秒, budget?: 总预算毫秒}
 * @returns {Promise<{data:string,status:number,url:string}>}
 */
export async function fetchPage(pathOrUrl, options = {}) {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${SITE}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  const budget = Number(options.budget) > 0 ? Number(options.budget) : REQUEST_BUDGET;
  const deadline = Date.now() + budget;
  const want = Number(options.timeout) > 0 ? Number(options.timeout) : 9;
  const perTry = Math.max(3, Math.min(want, Math.floor(budget / 1000) - 3));
  const payload = {
    url,
    method: options.method || 'GET',
    headers: options.headers || {},
    timeout: perTry,
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remain = deadline - Date.now();
    if (remain < 2500) break;
    if (!(await ensureBridge(Math.min(deadline, Date.now() + START_TIMEOUT)))) {
      lastErr = new Error('javrate-cf bridge unavailable');
      continue;
    }
    try {
      const r = await axios.post(`${base}/fetch`, payload, {
        timeout: Math.min(remain, (perTry + 3) * 1000),
        proxy: false,
      });
      const d = r.data || {};
      const status = Number(d.status) || 0;
      const body = String(d.data || '');
      if (status >= 200 && status < 300 && !isChallenge(status, body)) {
        return {data: body, status, url: d.url || url};
      }
      if (attempt === 0 && (d.error || isChallenge(status, body))) {
        await stopBridge();
        continue;
      }
      return {data: body, status: status || 502, url: d.url || url};
    } catch (e) {
      lastErr = e;
      if (attempt === 0) {
        await stopBridge();
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('javrate-cf request failed');
}

process.once('exit', () => {
  try { child?.kill(); } catch { /* ignore */ }
});

export {stopBridge};
export default {fetchPage, stopBridge};
