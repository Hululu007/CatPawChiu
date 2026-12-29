// PPP（ppp.porn）—— HTML 解析源，分类/列表/搜索/详情走站点页面，播放走详情页 var stream 的 HLS 直链。
// 播放地址带签名、约 3 小时过期，所以详情只存视频短码，play 时重新抓详情取新鲜地址，
// 不能像 ai91 那样把 m3u8 存进详情。站点成人向，归「十八」分类受「陌上尘」隐藏按钮控制。

import req from '../../util/req.js';
import {createHlsProxy} from '../../util/hls-proxy.js';
import {createPosterHandler, posterProxyUrl} from '../../util/poster-proxy.js';

const KEY = 'ppp';
const NAME = 'PPP';
const SITE = 'https://ppp.porn';
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S9080) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const HEADERS = {
    'User-Agent': UA,
    Referer: `${SITE}/`,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
};
// 短码形如 svldn7，也有带连字符后缀的（如 k9nypr-siro4581），不能只认纯字母数字
const CODE_RE = /^[a-z0-9]{4,12}(?:-[a-z0-9]+)*$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

// 分类兜底表（2026-12-29 实测 33 类）：分类页抓取失败时仍能出分类，正常走 10 分钟缓存的实时表
const FALLBACK_CLASSES = [
    ['china-av', '中國AV'], ['japan-producer', '日本片商'], ['amateur', '素人自拍'],
    ['china', '中國'], ['taiwan', '台灣'], ['japan', '日本'], ['se-asia', '東南亞'],
    ['korea', '韓國'], ['hongkong', '香港'], ['cosplay', 'Cosplay'], ['streamer', '主播'],
    ['first-person-pov', '主觀視角'], ['bdsm', '凌辱'], ['drama', '劇情'],
    ['threesome', '多P'], ['91-tanhua', '探花'], ['released', '流出'],
    ['uncensored', '無碼'], ['lesbian', '百合'], ['exhibitionists', '野外露出'],
    ['office-lady', 'OL'], ['acg', '動漫'], ['costume', '古裝'], ['maid', '女僕'],
    ['student', '學生'], ['cheongsam', '旗袍'], ['kemonomimi', '獸耳'],
    ['yoga-pants', '瑜伽褲'], ['dolfin-shorts', '真理褲'], ['flight-attendant', '空姐'],
    ['pantyhose', '絲襪'], ['nurse', '護士'], ['knee-socks', '過膝襪'],
].map(([type_id, type_name]) => ({type_id, type_name}));

let classCache = null;

function decodeEntities(s) {
    return String(s ?? '')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

const clean = (v) => decodeEntities(String(v ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const pageOf = (v) => Math.max(1, Number.parseInt(v, 10) || 1);
const emptyPage = (page) => ({page, pagecount: page, limit: 24, total: 0, list: []});

/** 抓页面 HTML；404（分类不存在/分页越界）返回 null 由调用方降级空结果，其余非 200 抛错 */
async function getHtml(path) {
    const r = await req.get(`${SITE}${path}`, {
        timeout: 15000, headers: HEADERS, validateStatus: () => true, responseType: 'text',
    });
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(`PPP HTTP ${r.status}`);
    return typeof r.data === 'string' ? r.data : String(r.data ?? '');
}

/** 列表卡片解析：封面链接与标题链接同指 /v/{短码}/，按短码去重；封面在 img data-src（src 是占位图） */
function parseItems(html) {
    const out = [];
    const seen = new Set();
    for (const m of String(html || '').matchAll(/href="(?:https:\/\/ppp\.porn)?\/v\/([a-z0-9]+(?:-[a-z0-9]+)*)\/"/g)) {
        const code = m[1];
        if (seen.has(code)) continue;
        const seg = html.slice(m.index, m.index + 1400);
        const img = /<img[^>]+data-src="([^"]+)"[^>]*alt="([^"]*)"/.exec(seg)
            || /<img[^>]+alt="([^"]*)"[^>]*data-src="([^"]+)"/.exec(seg);
        if (!img) continue;
        const pic = img[1].startsWith('http') ? img[1] : img[2];
        const title = img[1].startsWith('http') ? img[2] : img[1];
        const duration = clean(/card-video__duration">([^<]+)</.exec(seg)?.[1]);
        const views = clean(/<span class="num">([^<]+)<\/span>\s*觀看/.exec(seg)?.[1]);
        seen.add(code);
        out.push({
            vod_id: code,
            vod_name: clean(title) || code,
            vod_pic: decodeEntities(pic),
            vod_remarks: [duration, views ? `${views}观看` : ''].filter(Boolean).join(' · '),
        });
    }
    return out;
}

/** 分页条形如「1/38 <select」，取总页数；解析不到退化为当前页 */
function parsePagecount(html, page) {
    const m = />\s*\d+\s*\/\s*(\d+)\s*<select/.exec(String(html || ''));
    return Math.max(page, Number(m?.[1]) || page);
}

/** 封面改走本机 /poster 代理：ppp.porn / cdn1.ppp.porn 在客户端网络常被拦截，直链会整片裂图 */
const proxyPics = (inReq, list) => list.map((v) => ({
    ...v, vod_pic: v.vod_pic ? posterProxyUrl(inReq, '/poster', v.vod_pic) : '',
}));

function pageResult(html, page, inReq) {
    if (html == null) return emptyPage(page);
    const list = proxyPics(inReq, parseItems(html));
    const pagecount = list.length ? parsePagecount(html, page) : page;
    return {page, pagecount, limit: 24, total: list.length ? pagecount * 24 : 0, list};
}

async function classes() {
    if (classCache && Date.now() - classCache.at < 10 * 60 * 1000) return classCache.list;
    try {
        const html = await getHtml('/categories/');
        const list = [];
        const seen = new Set();
        for (const m of String(html || '').matchAll(
            /href="https:\/\/ppp\.porn\/categories\/([a-z0-9-]+)\/">[\s\S]*?card-cat-v2__title">([^<]+)</g)) {
            if (seen.has(m[1])) continue;
            seen.add(m[1]);
            list.push({type_id: m[1], type_name: clean(m[2])});
        }
        if (list.length) {
            classCache = {at: Date.now(), list};
            return list;
        }
    } catch { /* 分类页不可达时用兜底表，不让 home 整体失败 */ }
    return FALLBACK_CLASSES.map((c) => ({...c}));
}

function extractStream(html) {
    const m = /var\s+stream\s*=\s*'([^']+)'/.exec(String(html || ''))
        || /var\s+stream\s*=\s*"([^"]+)"/.exec(String(html || ''));
    const url = decodeEntities(m?.[1] || '').replace(/\\\//g, '/').trim();
    return /^https?:\/\/[^"'\s<>]+\.m3u8(?:\?[^"'\s<>]*)?$/i.test(url) ? url : '';
}

async function detailOne(code) {
    const html = await getHtml(`/v/${code}/`);
    if (html == null) return null;
    const name = clean(/content-details__title">([\s\S]*?)<\/h2>/.exec(html)?.[1])
        || clean(/property="og:title"\s+content="([^"]+)"/.exec(html)?.[1]);
    const pic = decodeEntities(/property="og:image"\s+content="([^"]+)"/.exec(html)?.[1] || '');
    const meta = /content-details__meta">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
    const cats = [...meta.matchAll(/href="https:\/\/ppp\.porn\/categories\/[a-z0-9-]+\/">([^<]+)</g)]
        .map((m) => clean(m[1])).filter(Boolean);
    const time = clean(/<time>([^<]+)<\/time>/.exec(meta)?.[1]);
    const views = clean(/<span>([\d.]+[KM]?)\s*觀看<\/span>/.exec(meta)?.[1]);
    return {
        vod_id: code,
        vod_name: name || code,
        vod_pic: pic,
        vod_remarks: [time, views ? `${views}观看` : ''].filter(Boolean).join(' · '),
        type_name: cats[0] || '',
        vod_content: cats.join(' / '),
        // 只存短码：播放地址签名约 3 小时过期，play 时重新抓详情取新鲜地址
        vod_play_from: NAME,
        vod_play_url: `正片$${code}`,
    };
}

export default {
    meta: {key: KEY, name: NAME, type: 3},
    api: async (fastify) => {
        // 播放走 HLS 代理：出口择优 + 分片预取/缓存
        const proxy = createHlsProxy(fastify, {key: KEY, type: 3, headers: HEADERS, allowDirect: false});
        // 封面经本机 /poster 代拉（带站点 Referer，失败回落本机代理出口）
        const poster = createPosterHandler({referer: `${SITE}/`});
        fastify.get('/poster', poster);
        fastify.post('/init', async () => ({}));
        fastify.post('/home', async (inReq) => {
            const [cls, latest] = await Promise.all([
                classes(),
                getHtml('/new/').catch(() => null),
            ]);
            return {class: cls, filters: {}, list: proxyPics(inReq, parseItems(latest).slice(0, 24))};
        });
        fastify.post('/category', async (inReq) => {
            const page = pageOf(inReq.body?.page);
            const slug = clean(inReq.body?.id).toLowerCase();
            if (!slug || slug === 'new') {
                return pageResult(await getHtml(`/new/${page > 1 ? `?from=${page}` : ''}`), page, inReq);
            }
            if (!SLUG_RE.test(slug)) return emptyPage(page);
            return pageResult(
                await getHtml(`/categories/${slug}/${page > 1 ? `?from=${page}` : ''}`), page, inReq);
        });
        fastify.post('/search', async (inReq) => {
            const page = pageOf(inReq.body?.page);
            const wd = clean(inReq.body?.wd);
            if (!wd) return emptyPage(page);
            // 搜索分页参数是 from_videos，分类的 from 对搜索无效（实测）
            const html = await getHtml(
                `/search/${encodeURIComponent(wd)}/${page > 1 ? `?from_videos=${page}` : ''}`);
            return pageResult(html, page, inReq);
        });
        fastify.post('/detail', async (inReq) => {
            const ids = (Array.isArray(inReq.body?.id) ? inReq.body.id : [inReq.body?.id])
                .map((v) => clean(v).toLowerCase()).filter((v) => CODE_RE.test(v));
            const list = [];
            for (const code of ids) {
                const vod = await detailOne(code).catch(() => null);
                if (vod) list.push(...proxyPics(inReq, [vod]));
            }
            return {list};
        });
        fastify.post('/play', async (inReq) => {
            const id = clean(inReq.body?.id);
            const header = {Referer: `${SITE}/`, 'User-Agent': UA};
            if (/^https?:\/\/[^"'\s<>]+\.m3u8(?:\?[^"'\s<>]*)?$/i.test(id)) {
                return {parse: 0, url: proxy.proxyUrl(inReq, id), header};
            }
            const code = id.toLowerCase();
            if (!CODE_RE.test(code)) {
                return {parse: 0, url: '', header, message: 'PPP播放地址无效，请重新打开详情'};
            }
            // 签名约 3 小时过期：每次 play 重新抓详情取新鲜 stream 地址
            const html = await getHtml(`/v/${code}/`).catch(() => null);
            const stream = extractStream(html);
            if (!stream) {
                return {parse: 0, url: '', header, message: 'PPP播放地址解析失败，站点可能改版'};
            }
            return {parse: 0, url: proxy.proxyUrl(inReq, stream), header};
        });
        const test = async () => {
            try {
                const n = parseItems(await getHtml('/new/')).length;
                return n
                    ? {code: 0, msg: `PPP OK（最新列表 ${n} 条）`}
                    : {code: 1, msg: 'PPP 列表为空，站点可能改版'};
            } catch (e) {
                return {code: 1, msg: e?.message || 'PPP 检测失败'};
            }
        };
        fastify.post('/test', test);
        fastify.get('/test', test);
    },
};
