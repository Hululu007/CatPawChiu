// 泄欲中心（xn--r20a.xyzxsp.asia）—— MacCMS v8 HTML 解析源，雷池 WAF robot_verify 挑战。
// 2026-12-29 实测：首页/分类/详情/搜索均可达；首访返回安全检测页，需
// POST /ajax.php?action=robot_verify {source:"?channel=8ctzjm53i"} 拿 c6s_RobotVerify cookie 后重试。
// 详情页 xgplayer 配置里直出 m3u8（分片为相对路径、.jpg 伪装），播放统一走 HLS 代理。
// 站点成人向，归「十八」分类受「陌上尘」隐藏按钮控制。
import req from '../../util/req.js';
import {createHlsProxy} from '../../util/hls-proxy.js';
import {createPosterHandler, posterProxyUrl} from '../../util/poster-proxy.js';
import {TIMEOUT_NORMAL} from '../../util/timeouts.js';

const KEY = 'xieyuzhongxin';
const NAME = '泄欲中心';
const HOST = 'https://xn--r20a.xyzxsp.asia';
const CHANNEL = '8ctzjm53i';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: HOST + '/',
};

// 站点导航分类（2026-12-28 实测）；不收录涉及非自愿主题的分类
const CLASSES = [
    ['921', '国产情色'], ['922', '主播直播'], ['923', '日本无码'], ['924', '日本有码'],
    ['925', '中文字幕'], ['927', '巨乳美乳'], ['928', '制服诱惑'], ['929', '熟女人妻'],
    ['931', '精品传媒'], ['932', '动漫精品'], ['933', '欧美情色'], ['2212', '网曝事件'],
    ['1119', '三级伦理'],
].map(([type_id, type_name]) => ({type_id, type_name}));

const EP = {
    home: (pg) => `/index.php?m=vod-index-pg-${pg}.htm`,
    category: (tid, pg) => `/index.php?m=vod-type-id-${tid}-pg-${pg}.htm`,
    detail: (id) => `/index.php?m=vod-detail-id-${id}.htm`,
    search: (key) => `/index.php?m=vod-search-wd-${key}.htm`,
    searchPage: (pg, key) => `/index.php?m=vod-search-pg-${pg}-wd-${key}.htm`,
};

const WAF_RE = /robot_verify|slg-box|正在进行安全检测/;
const clean = (v) => decodeEntities(String(v ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const pageOf = (v) => Math.max(1, Number.parseInt(v, 10) || 1);

function decodeEntities(s) {
    return String(s ?? '')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

/** 修图：反转义、补协议、替换实测超时的图床 thjpg12.top → thjpg13.vip，相对路径拼回站内 */
function fixPic(url) {
    let s = decodeEntities(String(url ?? '')).replace(/\\\//g, '/').trim();
    if (!s) return '';
    if (s.startsWith('//')) s = 'https:' + s;
    s = s.replace('://thjpg12.top/', '://thjpg13.vip/');
    try { return new URL(s, HOST + '/').href; } catch { return s; }
}

// 图床分片域名互备：实测 sbzytpimg5.com:3519 已挂（ENOTFOUND），同路径在 7/8/10/11 上 200 同字节
const SBZY_MIRRORS = ['sbzytpimg7.com', 'sbzytpimg8.com', 'sbzytpimg10.com', 'sbzytpimg11.com', 'sbzytpimg5.com'];
function coverMirrors(url) {
    try {
        const u = new URL(url);
        if (!/^sbzytpimg\d+\.com$/i.test(u.hostname)) return [];
        return SBZY_MIRRORS.filter((h) => h !== u.hostname.toLowerCase()).map((h) => {
            const x = new URL(u.href);
            x.hostname = h;
            return x.href;
        });
    } catch { return []; }
}

/** 封面统一走本机 /poster 代拉：图床多为被墙域名/非标准端口(:3519)/多镜像，客户端直连大面积裂图 */
const proxyPics = (inReq, list) => list.map((v) => ({
    ...v, vod_pic: v.vod_pic ? posterProxyUrl(inReq, '/poster', v.vod_pic) : '',
}));

// ---- 雷池 WAF：robot_verify 挑战 + cookie 缓存 ----
let wafCookie = '';
let verifyPromise = null;

async function robotVerify() {
    const source = '?channel=' + CHANNEL;
    const r = await req.post(`${HOST}/ajax.php?action=robot_verify`, new URLSearchParams({source}).toString(), {
        timeout: TIMEOUT_NORMAL, validateStatus: () => true, responseType: 'text',
        headers: {...HEADERS, Referer: `${HOST}/${source}`, 'X-Requested-With': 'XMLHttpRequest',
            'Content-Type': 'application/x-www-form-urlencoded'},
    });
    const setCookie = [].concat(r.headers?.['set-cookie'] || [])
        .map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
    if (setCookie) wafCookie = setCookie;
    return String(r.data ?? '').trim() === 'ok';
}

function ensureVerify() {
    if (!verifyPromise) verifyPromise = robotVerify().catch(() => false).finally(() => { verifyPromise = null; });
    return verifyPromise;
}

async function rawGet(url) {
    try {
        const r = await req.get(url, {
            timeout: TIMEOUT_NORMAL, validateStatus: () => true, responseType: 'text',
            headers: {...HEADERS, ...(wafCookie ? {Cookie: wafCookie} : {})},
        });
        if (r.status !== 200) return '';
        return typeof r.data === 'string' ? r.data : String(r.data ?? '');
    } catch {
        return '';
    }
}

async function fetchHtml(url) {
    let html = await rawGet(url);
    if (WAF_RE.test(html)) {
        if (await ensureVerify()) html = await rawGet(url);
    }
    if (!html || WAF_RE.test(html)) html = await rawGet(url) || html;
    return html;
}

const htmlCache = new Map();
async function fetchCached(url, ttl) {
    const hit = htmlCache.get(url);
    if (hit && Date.now() - hit.at < ttl) return hit.text;
    const html = await fetchHtml(url);
    if (html && !WAF_RE.test(html)) {
        htmlCache.set(url, {at: Date.now(), text: html});
        if (htmlCache.size > 200) htmlCache.delete(htmlCache.keys().next().value);
    }
    return html;
}

function parseList(html) {
    const out = [];
    const seen = new Set();
    for (const m of String(html || '').matchAll(/<div class="video">([\s\S]*?)<\/article>/g)) {
        const block = m[1];
        const href = /href="([^"]*vod-detail-id-(\d+)\.htm)"/.exec(block);
        if (!href) continue;
        const id = href[2];
        if (seen.has(id)) continue;
        const titleM = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(block);
        const title = titleM ? clean(titleM[1]) : '';
        if (!title) continue;
        seen.add(id);
        const picM = /data-src="([^"]+)"/.exec(block);
        const eyeM = /icon-eye">([^<]+)/.exec(block);
        out.push({
            vod_id: id,
            vod_name: title,
            vod_pic: picM ? fixPic(picM[1]) : '',
            vod_remarks: eyeM ? eyeM[1].trim() : '',
        });
    }
    return out;
}

function parsePagecount(html, re, page) {
    const pages = [...String(html || '').matchAll(re)].map((m) => Number(m[1]) || 0).filter(Boolean);
    return Math.max(page, ...pages);
}

function extractMedia(html) {
    const text = String(html || '');
    const m = /"url"\s*:\s*"(https?:\\?\/\\?\/[^"']+?\.(?:m3u8|mp4)[^"']*)"/i.exec(text)
        || /(https?:\\?\/\\?\/[^"'\s]+?\.(?:m3u8|mp4)(?:\?[^"'\s]*)?)/i.exec(text);
    return m ? decodeEntities(m[1]).replace(/\\\//g, '/') : '';
}

function parseDetail(id, url, html) {
    let title = '';
    const titleM = /<title>([\s\S]*?)\s*_\s*泄欲中心<\/title>/.exec(html);
    if (titleM) title = clean(titleM[1]);
    if (!title) {
        const h1s = [...String(html || '').matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)]
            .map((m) => clean(m[1])).filter((x) => x && x !== NAME);
        title = h1s[0] || '';
    }
    const picM = /video-image[^"]*"[^>]*data-src="([^"]+)"/.exec(html)
        || /property="og:image"[^>]*content="([^"]+)"/.exec(html)
        || /data-src="(https?:\/\/[^"]+\.(?:jpg|png|webp)[^"]*)"/i.exec(html);
    const dateM = /author-date">[\s\S]*?<\/span>\s*([^<]+)/.exec(html);
    const media = extractMedia(html);
    return {
        vod_id: id || url,
        vod_name: title || id || url,
        vod_pic: picM ? fixPic(picM[1]) : '',
        vod_remarks: dateM ? clean(dateM[1]) : '',
        vod_play_from: media ? NAME : '',
        vod_play_url: media ? `正片$${media}` : '',
    };
}

const isVideoFormat = (u) => /\.(?:m3u8|mp4|flv|mkv|avi|ts|mpg)(?:[?#]|$)/i.test(String(u || ''));

export default {
    meta: {key: KEY, name: NAME, type: 3},
    api: async (fastify) => {
        // m3u8 分片是相对路径且 .jpg 伪装，统一走 HLS 代理改写为绝对地址并做出口择优/预取
        const proxy = createHlsProxy(fastify, {
            key: KEY, type: 3,
            headers: {'User-Agent': UA, Referer: HOST + '/'},
        });
        // 封面经本机 /poster 代拉（图床被墙/非标准端口/多镜像互备）
        const poster = createPosterHandler({referer: HOST + '/', mirror: coverMirrors});
        fastify.get('/poster', poster);
        fastify.post('/init', async () => ({}));
        fastify.post('/home', async (inReq) => {
            const html = await fetchCached(HOST + EP.home(1), 60 * 1000);
            return {class: CLASSES, filters: {}, list: proxyPics(inReq, parseList(html).slice(0, 30))};
        });
        fastify.post('/category', async (inReq) => {
            const page = pageOf(inReq.body?.page);
            const tid = clean(inReq.body?.id || inReq.body?.tid);
            if (!/^\d+$/.test(tid)) return {page, pagecount: page, limit: 0, total: 0, list: []};
            const html = await fetchCached(HOST + EP.category(tid, page), 10 * 60 * 1000);
            const list = proxyPics(inReq, parseList(html));
            const pagecount = list.length
                ? parsePagecount(html, new RegExp(`vod-type-id-${tid}-pg-(\\d+)\\.htm`, 'g'), page)
                : page;
            return {page, pagecount, limit: list.length, total: list.length ? pagecount * list.length : 0, list};
        });
        fastify.post('/search', async (inReq) => {
            const page = pageOf(inReq.body?.page);
            const wd = clean(inReq.body?.wd || inReq.body?.keyword);
            if (!wd) return {page, pagecount: 1, limit: 0, total: 0, list: []};
            const encoded = encodeURIComponent(wd);
            const url = HOST + (page === 1 ? EP.search(encoded) : EP.searchPage(page, encoded));
            const html = await fetchCached(url, 2 * 60 * 1000);
            const list = proxyPics(inReq, parseList(html));
            const pagecount = list.length
                ? parsePagecount(html, /vod-search-pg-(\d+)-wd-/g, page)
                : page;
            return {page, pagecount, limit: list.length, total: list.length ? pagecount * list.length : 0, list};
        });
        fastify.post('/detail', async (inReq) => {
            const raw = Array.isArray(inReq.body?.id) ? inReq.body.id : [inReq.body?.id];
            const list = [];
            for (const item of raw) {
                const id = clean(item);
                if (!id) continue;
                const url = /^https?:\/\//i.test(id) ? id
                    : (/^\d+$/.test(id) ? HOST + EP.detail(id) : '');
                if (!url) continue;
                const html = await fetchHtml(url);
                if (html && !WAF_RE.test(html)) list.push(...proxyPics(inReq, [parseDetail(id, url, html)]));
            }
            return {list};
        });
        fastify.post('/play', async (inReq) => {
            const id = clean(inReq.body?.id);
            const header = {'User-Agent': UA, Referer: HOST + '/'};
            if (!id) return {parse: 0, url: '', header, message: '泄欲中心播放地址无效，请重新打开详情'};
            let media = '';
            if (/^https?:\/\//i.test(id) && isVideoFormat(id)) {
                media = id;
            } else {
                const url = /^https?:\/\//i.test(id) ? id
                    : (/^\d+$/.test(id) ? HOST + EP.detail(id) : '');
                if (url) media = extractMedia(await fetchHtml(url));
            }
            if (!media) return {parse: 0, url: '', header, message: '泄欲中心播放地址解析失败，站点可能改版'};
            if (/\.m3u8/i.test(media)) return {parse: 0, url: proxy.proxyUrl(inReq, media), header};
            return {parse: 0, url: media, header};
        });
    },
};
