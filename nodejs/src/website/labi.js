import DomainModule from './domain-module.js';

// 2026-12-28 恢复：上游 2026-12-07~12-13 期间整站 500 被移除，现已恢复（http://tvpanpan.site 可访问）。
// https://www.mmpanpan.site 当前 TLS 握手失败（EPROTO），仅保留作兜底；https://tvpanpan.site 返回 404「域名未配置」。
const {getCache, plugin} = DomainModule('labi', [
    "http://tvpanpan.site",
    "https://www.mmpanpan.site"
  ]);
export {getCache};
export default plugin;
