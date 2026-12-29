/**
 * 通用站源封面代理（GET /poster?u=<base64url>）
 *
 * 背景：成人向/海外站源的封面分散在第三方图床或站点自家域名上，客户端直连常失败：
 *   - 站点/图床域名被墙（ppp.porn、thjpg12.top 等）或 TLS 被重置；
 *   - 图床使用非标准端口（如 sbzytpimg7.com:3519），部分客户端直接拒绝加载；
 *   - 同一路径多镜像分片域名（sbzytpimg5 挂掉但 7/8/10/11 同路径可用）；
 *   - 防盗链要求带站点 Referer。
 * 因此统一由本机代拉回字节，客户端只访问 http://127.0.0.1:<port>/spider/<key>/3/poster：
 *   - 先直连，网络层失败（超时 / RST / ENOTFOUND）再回落本机 Karing 代理端口 3066/3067/3065；
 *   - 支持 mirror(url) 返回同图镜像候选，逐个尝试；
 *   - 魔数校验（过滤占位小图）、LRU 缓存 + in-flight 合并、只允许公网 http(s)（SSRF 防护）；
 *   - 全部失败回项目内置默认封面，绝不返回裂图地址。
 */
import axios from 'axios';
import https from 'https';
import {isIP} from 'node:net';
import {defaultPosterUrl, defaultPosterHandler} from './poster-asset.js';

const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LOCAL_PROXY_PORTS = [3066, 3067, 3065];
const coverHttpsAgent = new https.Agent({keepAlive: true, maxSockets: 32, maxFreeSockets: 8, keepAliveMsecs: 30000});
const CACHE_TTL = 30 * 60 * 1000;

/** 只允许公网 http(s) 目标，防止 /poster 被拿来扫描内网 */
export function isSafeCoverTarget(url) {
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
        if (isIP(h)) {
            if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return false;
            const m = h.match(/^172\.(\d+)\./);
            if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return false;
            if (h.startsWith('::1') || h.startsWith('fc') || h.startsWith('fd')) return false;
        }
        return true;
    } catch {
        return false;
    }
}

/** 校验图片魔数并过滤占位小图，返回准确 MIME */
export function sniffImageMime(buf) {
    if (!buf || buf.length < 500) return '';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return '';
}

async function fetchCoverBytes(url, referer, proxyCfg = false) {
    if (!isSafeCoverTarget(url)) return {ok: false, netFail: false};
    try {
        const r = await axios.get(url, {
            httpsAgent: coverHttpsAgent,
            proxy: proxyCfg || false,
            timeout: proxyCfg ? 8000 : 6000,
            responseType: 'arraybuffer',
            maxContentLength: 12 * 1024 * 1024,
            validateStatus: () => true,
            headers: {'User-Agent': IMG_UA, ...(referer ? {Referer: referer} : {})},
        });
        if (r.status !== 200) return {ok: false, netFail: false};
        const buf = Buffer.from(r.data || []);
        const type = sniffImageMime(buf);
        return type ? {ok: true, type, body: buf} : {ok: false, netFail: false};
    } catch {
        return {ok: false, netFail: true};
    }
}

async function fetchWithFallback(urls, referer, ports = LOCAL_PROXY_PORTS) {
    for (const url of urls) {
        const direct = await fetchCoverBytes(url, referer, false);
        if (direct.ok) return direct;
        if (!direct.netFail) continue;
        for (const port of ports) {
            const hit = await fetchCoverBytes(url, referer, {host: '127.0.0.1', port, protocol: 'http'});
            if (hit.ok) return hit;
        }
        // 图床 CDN 偶发 502/超时：经代理端口再兜一轮
        for (const port of ports) {
            const hit = await fetchCoverBytes(url, referer, {host: '127.0.0.1', port, protocol: 'http'});
            if (hit.ok) return hit;
        }
    }
    return null;
}

/** 把封面地址改写成 127.0.0.1:<port><prefix>/poster?u=...；无法拿到本机地址时退回原图 */
export function posterProxyUrl(inReq, assetPath, targetUrl) {
    const u = String(targetUrl || '').trim();
    if (!u) return '';
    const base = defaultPosterUrl(inReq, assetPath);
    if (!base) return u;
    return `${base}?u=${Buffer.from(u, 'utf8').toString('base64url')}`;
}

/**
 * 生成 GET /poster 处理器。
 * @param {object} opt
 * @param {string} [opt.referer] 抓图时携带的 Referer（站点根地址）
 * @param {(url:string)=>string[]} [opt.mirror] 返回同图镜像候选地址（按优先级）
 * @param {number[]} [opt.proxyPorts] 自定义代理出口端口顺序（默认 3066/3067/3065）
 */
export function createPosterHandler({referer = '', mirror = null, proxyPorts = null} = {}) {
    const cache = new Map();
    const pending = new Map();

    const send = (reply, obj) => reply
        .header('Content-Type', obj.type)
        .header('Cache-Control', 'public, max-age=86400')
        .send(obj.body);

    return async function poster(inReq, reply) {
        let target = String(inReq.query?.u || '').trim();
        if (target && !/^https?:\/\//i.test(target)) {
            try { target = Buffer.from(target, 'base64url').toString('utf8').trim(); } catch { target = ''; }
        }
        if (!target || !isSafeCoverTarget(target)) return defaultPosterHandler(inReq, reply);

        const hit = cache.get(target);
        if (hit && Date.now() - hit.at < CACHE_TTL) return send(reply, hit);
        if (pending.has(target)) {
            const shared = await pending.get(target);
            return shared ? send(reply, shared) : defaultPosterHandler(inReq, reply);
        }

        const task = (async () => {
            try {
                let urls = [target];
                if (mirror) {
                    try {
                        const extra = (mirror(target) || []).filter((x) => x && x !== target && isSafeCoverTarget(x));
                        urls = [...urls, ...extra];
                    } catch { /* 镜像生成失败不影响原图 */ }
                }
                const got = await fetchWithFallback(urls, referer, proxyPorts || LOCAL_PROXY_PORTS);
                if (got) {
                    if (cache.size >= 300) {
                        const keys = [...cache.keys()].slice(0, 100);
                        for (const k of keys) cache.delete(k);
                    }
                    cache.set(target, {...got, at: Date.now()});
                }
                return got;
            } finally {
                pending.delete(target);
            }
        })();
        pending.set(target, task);
        const got = await task;
        return got ? send(reply, got) : defaultPosterHandler(inReq, reply);
    };
}

export default createPosterHandler;
