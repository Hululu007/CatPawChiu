/** Range 解析与响应头白名单（纯函数，从 smart-chunk 抽出便于单测，行为不变） */
/** 回给客户端的响应头只放行白名单，避免把上游 set-cookie 等敏感头透传出去 */
const RESPONSE_HEADER_WHITELIST = /^(content-type|content-disposition|content-encoding|cache-control|etag|last-modified|expires|accept-ranges|content-range|content-length|vary)$/i;
export function pickResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (RESPONSE_HEADER_WHITELIST.test(k)) out[k] = v;
  }
  return out;
}

export function parseRange(rangeHeader, total) {
  if (!rangeHeader) return {start: 0, end: Math.max(0, total - 1), partial: false, unsatisfiable: false};
  const h = String(rangeHeader).trim();
  const suffix = /^bytes=-(\d+)$/.exec(h);
  if (suffix) {
    const n = Number(suffix[1]);
    if (!Number.isFinite(n) || n <= 0 || total <= 0) {
      return {start: 0, end: 0, partial: true, unsatisfiable: true};
    }
    return {start: Math.max(0, total - n), end: total - 1, partial: true, unsatisfiable: false};
  }
  const m = /^bytes=(\d+)-(\d*)$/.exec(h);
  if (!m) return {start: 0, end: Math.max(0, total - 1), partial: false, unsatisfiable: false};
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : total - 1;
  if (!Number.isFinite(start) || start >= total || (m[2] && (!Number.isFinite(end) || end < start))) {
    return {start: 0, end: 0, partial: true, unsatisfiable: true};
  }
  return {start: Math.max(0, start), end: Math.min(total - 1, end), partial: true, unsatisfiable: false};
}

