/**
 * 网盘播放模式（对齐上游 /quark_setting.infinite、/uc_setting.infinite 等）
 *
 * 配置存在 /pans/list 对应网盘项上（跟 uc-mode 的 noLoginMode / shareNoSaveMode 同一处），
 * 由配置端「网盘管理 → 扫码登录下方」的开关写入，后端 play() 实时读取：
 *   playMode: 'infinite' 无限 —— 走各家专用接口换不限速直链，再本地分段代理
 *   playMode: 'raw'      原画 —— 不碰直链接口，走转存 + 官方转码/流媒体线路
 * 缺省 infinite，保持原有行为不变。
 */

/**
 * 各网盘默认分片与并发。
 * 2026-12-05 对齐上游源（douer runtime 里的 Wm 分段器）实测值：
 *   uc    1024KB × 10（原来是 256KB × 16，窗口只有 4MB，分片数多 4 倍，
 *         每片都要 open/read/close/rm 一轮，边下边播时经常等盘）
 *   quark 1024KB × 10（原来 512KB × 10）
 *   baidu 1024KB × 10（原来 512KB × 10；上游源百度走官方转码不分段，本项目保留分段代理，仅放大窗口）
 *   guangyapan 128KB × 20（光雅 CDN 单片限速低、并发容忍高，对齐上游源 ali 档位）
 * 用户可在配置端单独覆盖 chunkKB / pool，这里只决定缺省。
 */
export const PAN_PLAY_DEFAULTS = {
    // 2026-12-22 实测：内存分段下 512KB × 96 并发吞吐最优（夸克账号直链 ~15-18MB/s）。
    // 2026-12-27 复测：夸克账号直链并发超过 32 后 CDN 会明显限速（96 并发只有 2.7MB/s，
    // 24 并发 5~10MB/s），分片 256KB 时慢块拖尾也更短，因此夸克默认改回 256KB × 24。
    // 2026-12-27 晚复测：128KB × 32 三轮稳定 6.1~6.3MB/s，且单块拖尾最大间隙从 1.2~1.9s
    // 降到 0.5~0.8s（256KB×24 只有 5.2~5.4MB/s），夸克默认再调为 128KB × 32。
    baidu: { chunkKB: 512, pool: 96 },
    quark: { chunkKB: 128, pool: 32 },
    uc: { chunkKB: 512, pool: 96 },
    guangyapan: { chunkKB: 128, pool: 20 },
};

/**
 * 播放模式多选（2026-12-21 新增「免扫」；2026-12-27 按用户要求移除夸克免扫，夸克恢复为无限/原画）：
 *   每个网盘可同时启用多条线路，详情页只展开选中的线路，播放时按线路名后缀路由。
 *   free     免扫：游客/匿名直链，不登录、不转存（仅优汐/移动）
 *   infinite 无限：登录态换不限速直链 + 本地分段并发代理
 *   raw      原画：转存 + 官方转码线路
 *   fast     极速：移动原文件直链（支持 Range/拖动）
 * 顺序即详情页线路顺序。
 */
export const PAN_MODES = {
    quark: ['infinite', 'raw'],
    uc: ['free', 'infinite', 'raw'],
    yidong: ['free', 'raw', 'fast'],
    baidu: ['infinite', 'raw'],
    guangyapan: ['infinite', 'raw'],
};
export const PAN_MODE_DEFAULT = {
    quark: ['infinite'],
    uc: ['infinite'],
    yidong: ['raw', 'fast'],
    baidu: ['infinite'],
    guangyapan: ['infinite'],
};
export const PAN_MODE_LABEL = {
    free: '免扫',
    infinite: '无限',
    raw: '原画',
    fast: '极速',
};

/** 归一化某网盘已选模式：只保留该网盘允许的模式，按 PAN_MODES 顺序；缺省/非法回退默认 */
export function normalizePlayModes(panKey, pan) {
    const allowed = PAN_MODES[panKey] || ['infinite', 'raw'];
    const dft = PAN_MODE_DEFAULT[panKey] || ['infinite'];
    let raw = Array.isArray(pan?.playModes) ? pan.playModes : null;
    if (!raw) {
        // 旧配置兼容：只有单个 playMode（infinite/raw）
        const legacy = String(pan?.playMode || '').toLowerCase();
        if (legacy === 'raw' && allowed.includes('raw')) raw = ['raw'];
        else if (legacy === 'infinite' && allowed.includes('infinite')) raw = ['infinite'];
        else raw = dft;
    }
    const picked = allowed.filter((m) => raw.includes(m));
    return picked.length ? picked : dft.slice();
}

/**
 * 起播预热（对齐上游源 Wm 的 initialChunkSize / startupChunkSize / startupBytes / startupPoolSize）
 *
 * 思路：首屏不要一上来就拉 1MB 大分片——第一片没落盘客户端就黑屏。
 * 先发 256KB 小分片、4 并发快速把首帧喂出去，累计读到 startupBytes 之后再
 * 升到正常分片、正常并发。这样首帧延迟从「等满一个 1MB 分片」降到「等 256KB」。
 *
 * 该参数只影响 chunk.js 的分段策略，不改写盘格式，可安全按网盘开关。
 */
export const RAMP_UP = {
    initialChunkSize: 256 * 1024,
    startupChunkSize: 512 * 1024,
    startupBytes: 4 * 1024 * 1024,
    startupPoolSize: 4,
};

const clamp = (v, min, max, dft) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return dft;
    return Math.max(min, Math.min(max, Math.round(n)));
};

/**
 * 某网盘实际生效的分片大小 / 并发数（配置中心与播放链路共用同一套归一化）。
 * 夸克：
 *   - 旧版默认 512KB × 96 已写进用户 DB，直接沿用会把 CDN 打限速（实测 2.7MB/s）；
 *     中间版本默认 256KB × 24 也已写进部分用户 DB，两者统一自动迁移到新默认 128KB × 32；
 *   - 并发封顶 32：超过后夸克 CDN 单连接急剧变慢，起播慢、播放卡顿（128KB×48 拖尾达 3s）。
 */
export function panChunkSettings(panKey, pan) {
    const dft = PAN_PLAY_DEFAULTS[panKey] || {chunkKB: 512, pool: 10};
    let chunkKB = clamp(pan?.chunkKB, 16, 10240, dft.chunkKB);
    let pool = clamp(pan?.pool, 1, 128, dft.pool);
    if (panKey === 'quark') {
        if ((chunkKB === 512 && pool === 96) || (chunkKB === 256 && pool === 24)) {
            chunkKB = dft.chunkKB;
            pool = dft.pool;
        }
        if (pool > 32) pool = 32;
    }
    return {chunkKB, pool};
}

/**
 * 读某个网盘的播放模式。同步读全局清单，播放链路里可直接调用。
 * @param {string} panKey quark / uc / baidu / guangyapan
 */
export function panPlayMode(panKey) {
    const pan = (globalThis.Pans || []).find((x) => x?.key === panKey) || {};
    const modes = normalizePlayModes(panKey, pan);
    const {chunkKB, pool} = panChunkSettings(panKey, pan);
    return {
        // 多选后的已启用模式；单模式字段保留给老逻辑判断
        modes,
        infinite: modes.includes('infinite'),
        free: modes.includes('free'),
        raw: modes.includes('raw'),
        fast: modes.includes('fast'),
        chunkKB,
        pool,
        // 缺省开启预热；配置端显式关掉（rampUp:false）才走老逻辑
        rampUp: pan.rampUp !== false,
        // 自适应并发/慢块对冲：缺省开，配置端 adaptive:false / hedge:false 可关
        adaptive: pan.adaptive !== false,
        hedge: pan.hedge !== false,
    };
}

/**
 * 牛二式线路名会带「原画 / 极速 / 无限 / 免扫」，播放时按线路名强制选模式。
 * 「百度原画(无限)」同时含原画和无限，无限优先；支持免扫的网盘里「免扫」优先于无限/原画。
 */
export function playModeForFlag(flag, panKey) {
    const m = panPlayMode(panKey);
    const f = String(flag || '');
    // 仅对仍支持免扫的网盘（优汐/移动）生效；夸克已移除免扫，旧缓存里的「夸克免扫」按普通模式走
    if (/免扫/.test(f) && (PAN_MODES[panKey] || []).includes('free')) return {...m, free: true, infinite: false};
    if (/无限|极速/.test(f)) return {...m, infinite: true};
    if (/原画/.test(f)) return {...m, infinite: false};
    return m;
}

/** 拼 chunkStream 需要的 option，统一带 proxy:false（项目内请求不能走系统代理） */
export function chunkOption(panKey, extra) {
    const { chunkKB, pool, rampUp, adaptive, hedge } = panPlayMode(panKey);
    // memory：走内存分段代理（绕开磁盘 .dl/.p IO，实测吞吐 +65%）。
    // 只对使用 chunkStream 的网盘有意义；百度 smart-chunk 会忽略该字段，无副作用。
    const opt = { chunkSize: chunkKB * 1024, poolSize: pool, proxy: false, memory: true, adaptive, hedge, panKey };
    if (rampUp) Object.assign(opt, RAMP_UP);
    return Object.assign(opt, extra);
}

/** 当前主模式对应的线路名（单选场景兼容用），客户端只认「名称 + 地址」扁平结构 */
export function playLabel(panKey) {
    const name = (globalThis.getPanName?.(panKey)) || '';
    const m = panPlayMode(panKey);
    const suffix = m.infinite ? '无限' : (m.free ? '免扫' : (m.raw ? '原画' : '无限'));
    return `${name}${suffix}`;
}
