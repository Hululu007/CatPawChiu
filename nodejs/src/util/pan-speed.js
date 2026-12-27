/**
 * 网盘播放速度层：自适应并发（AIMD）、慢块对冲、CDN 节点竞速、
 * 下一集预热注册表、实时指标。纯逻辑与 IO 分离，便于单测；
 * 所有能力默认可关（option.adaptive=false 等），关闭时行为与旧版一致。
 */

/** AIMD 并发控制器：吞吐健康时加性增，出现限速/拖尾信号时乘性减。 */
export class AimdController {
    constructor({initial = 16, min = 4, max = 96, enabled = true} = {}) {
        this.min = Math.max(1, min);
        this.max = Math.max(this.min, max);
        this.limit = Math.min(this.max, Math.max(this.min, initial));
        this.enabled = enabled !== false;
        this.samples = 0;
        this.ewmaMs = 0; // 分片耗时 EWMA
        this.ewmaBps = 0;
        this.slowStreak = 0;
    }

    /** 记录一个分片完成：bytes 字节、ms 耗时。返回当前并发上限。 */
    onChunk(bytes, ms) {
        if (!this.enabled || !(ms > 0) || !(bytes > 0)) return this.limit;
        this.samples++;
        const bps = bytes / (ms / 1000);
        const baselineMs = this.ewmaMs; // 用更新前的基线判定，避免慢样本把 EWMA 抬高后永不触发
        this.ewmaMs = this.ewmaMs ? this.ewmaMs * 0.9 + ms * 0.1 : ms;
        this.ewmaBps = this.ewmaBps ? this.ewmaBps * 0.8 + bps * 0.2 : bps;
        // 拖尾信号：本片耗时超过基线 EWMA 的 2.5 倍且绝对值 >800ms，视为 CDN 限速/慢节点
        if (baselineMs > 0 && ms > Math.max(800, baselineMs * 2.5)) {
            this.slowStreak++;
            if (this.slowStreak >= 3) {
                this.limit = Math.max(this.min, Math.floor(this.limit * 0.7));
                this.slowStreak = 0;
            }
        } else {
            this.slowStreak = 0;
            // 健康样本累积加性增：每 limit 个健康片 +1（经典 AIMD）
            this._healthy = (this._healthy || 0) + 1;
            if (this._healthy >= this.limit) {
                this._healthy = 0;
                this.limit = Math.min(this.max, this.limit + 1);
            }
        }
        return this.limit;
    }

    onError() {
        if (!this.enabled) return this.limit;
        this.limit = Math.max(this.min, Math.floor(this.limit * 0.85));
        return this.limit;
    }

    current() { return this.enabled ? this.limit : this.max; }
    snapshot() {
        return {limit: this.limit, min: this.min, max: this.max, enabled: this.enabled,
            ewmaMs: Math.round(this.ewmaMs), ewmaMbps: +(this.ewmaBps / 1048576).toFixed(2),
            samples: this.samples};
    }
}

/** 分片耗时 P95 跟踪（环形样本），给对冲请求定阈值。 */
export class LatencyTracker {
    constructor(capacity = 128) { this.capacity = capacity; this.values = []; }
    record(ms) {
        if (!(ms > 0)) return;
        this.values.push(ms);
        if (this.values.length > this.capacity) this.values.shift();
    }
    p95(fallback = 1500) {
        if (this.values.length < 8) return fallback;
        const sorted = [...this.values].sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    }
}

/**
 * 慢块对冲：fn(signal) 先发；超过 hedgeAfterMs 未完成则平行发第二份，
 * 先到者胜并 abort 败者。hedgeAfterMs<=0 时退化为直接调用。
 */
export async function hedged(fn, hedgeAfterMs) {
    if (!(hedgeAfterMs > 0)) return fn(undefined);
    const controllers = [];
    let settled = false;
    const launch = () => {
        const c = new AbortController();
        controllers.push(c);
        return Promise.resolve().then(() => fn(c.signal));
    };
    const first = launch();
    const winner = await Promise.race([
        first.then((v) => ({v}), (e) => ({e})),
        new Promise((r) => setTimeout(() => r(null), hedgeAfterMs)),
    ]);
    if (winner) {
        settled = true;
        if ('e' in winner) throw winner.e;
        return winner.v;
    }
    const second = launch();
    try {
        return await Promise.any([first, second]);
    } finally {
        settled = true;
        controllers.forEach((c) => { try { c.abort(); } catch (_) {} });
    }
}

/** 实时指标注册表：按线路 key 记录吞吐/并发/缓存命中，供配置端接口读取。 */
const metrics = new Map();
export function reportMetrics(key, patch) {
    if (!key) return;
    const now = Date.now();
    const stale = metrics.get(key);
    const prev = (stale && now - stale.updatedAt < 10 * 60 * 1000)
        ? stale
        : {key, bytes: 0, chunks: 0, cacheHits: 0, cacheMisses: 0, startedAt: now};
    const next = {...prev, ...patch, updatedAt: now};
    if (patch?.addBytes) next.bytes = prev.bytes + patch.addBytes;
    if (patch?.addChunks) next.chunks = prev.chunks + patch.addChunks;
    if (patch?.cacheHit) next.cacheHits = prev.cacheHits + 1;
    if (patch?.cacheMiss) next.cacheMisses = prev.cacheMisses + 1;
    delete next.addBytes; delete next.addChunks; delete next.cacheHit; delete next.cacheMiss;
    const elapsed = Math.max(1, (now - next.startedAt) / 1000);
    next.avgMbps = +(next.bytes / elapsed / 1048576).toFixed(2);
    metrics.set(key, next);
    // 只保留最近 32 条线路
    if (metrics.size > 32) {
        const oldest = [...metrics.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        for (let i = 0; i < oldest.length - 32; i++) metrics.delete(oldest[i][0]);
    }
    return next;
}
export function getMetrics() {
    const now = Date.now();
    return [...metrics.values()]
        .filter((m) => now - m.updatedAt < 10 * 60 * 1000)
        .sort((a, b) => b.updatedAt - a.updatedAt);
}
export function clearMetrics() { metrics.clear(); }

/**
 * CDN 节点/线路竞速：对候选 URL 各发一次小 Range（probe(url, signal) 由调用方实现），
 * 最快成功者胜并 abort 其余；全部失败返回第一个候选。单候选直接返回不探测。
 * 说明：直链通常只有一个域名，DNS 多 IP 由系统/axios 决定，源端无法逐 IP 绑定；
 * 这里做的是「多候选 URL/线路级」竞速（如同一文件多条直链、refresh 换链候选）。
 */
export async function raceCandidates(urls, probe, timeoutMs = 3000) {
    const list = (urls || []).filter(Boolean);
    if (list.length <= 1) return list[0];
    const controllers = list.map(() => new AbortController());
    const attempts = list.map((url, i) => Promise.resolve()
        .then(() => probe(url, controllers[i].signal))
        .then(() => url));
    const timer = new Promise((_, reject) => setTimeout(() => reject(new Error('race timeout')), timeoutMs));
    try {
        const winner = await Promise.race([Promise.any(attempts), timer]);
        controllers.forEach((c, i) => { if (list[i] !== winner) { try { c.abort(); } catch (_) {} } });
        return winner;
    } catch (_) {
        controllers.forEach((c) => { try { c.abort(); } catch (_) {} });
        return list[0];
    }
}

/**
 * 下一集预热注册表：源端在 play 时若能拿到下一集信息，登记预热任务；
 * 播放进度过 80% 时由调用方 trigger。源端拿不到下一集时，
 * 可在 detail 阶段调用 registerPrewarm(key, fn) 登记，限制见 PR 说明。
 */
const prewarms = new Map();
export function registerPrewarm(key, fn) {
    if (!key || typeof fn !== 'function') return false;
    prewarms.set(key, {fn, at: Date.now(), done: false});
    if (prewarms.size > 64) prewarms.delete(prewarms.keys().next().value);
    return true;
}
export async function triggerPrewarm(key, progressRatio) {
    const item = prewarms.get(key);
    if (!item || item.done || !(progressRatio >= 0.8)) return false;
    item.done = true;
    try { await item.fn(); return true; } catch (_) { return false; }
}
export function clearPrewarms() { prewarms.clear(); }
