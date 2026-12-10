/**
 * 抓取模块：上游清单 + 源可用性探测
 *
 * 上游支持三种格式，自动识别：
 *   1. 裸采集站数组      [{"name","api","apiType","uptime"}, ...]        ← ziyuanzu.com
 *   2. MoonTVPlus 配置   {"cache_time":7200,"api_site":{"k":{"api","name"}}}   ← 明文 JSON 订阅
 *   3. Base58 订阅串     上面第 2 种的 Base58 编码                          ← 各类 config.txt
 *
 * 重试策略与 Python 版对齐（2s → 4s → 8s 指数退避），但只重试「可能自愈」的错误：
 * 上游返回了合法内容但格式不对，退避再等 14 秒也变不出来，直接失败更省时间。
 */

import { base58Decode } from './base58';
import { detectAdultContent, type CmsSite } from './converter';

export interface FetchResult {
  ok: boolean;
  sites: CmsSite[];
  error?: string;
  attempts: number;
  elapsedMs: number;
}

/** 区分「值得重试」和「重试也没用」 */
class FatalFetchError extends Error {}

/** 配置能解析，但里面没有 MoonTV 能用的源（比如 TVBox 全是 spider） */
class EmptySourceError extends FatalFetchError {}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * TVBox / 影视 APP 常用 UA。
 * 有些接口按 UA 分流：浏览器 UA 拿到 HTML 落地页（甚至一张图片），
 * okhttp 才返回真正的配置。首包不是 JSON 时会用它再要一次。
 */
const TVBOX_UA = 'okhttp/3.12.13';

/** TVBox 多仓最多展开几个子配置（每层都是一次 subrequest，别吃光 50 的配额） */
const TVBOX_WAREHOUSE_LIMIT = 5;

/**
 * 把 TVBox 圈子里常见的「非严格 JSON」清洗成能解析的 JSON。
 *
 * 实测这些配置里混着 BOM、`//` 行注释、`/* *\/` 块注释、尾逗号。
 * 逐字符扫描并跟踪字符串状态，所以 `https://...` 里的斜杠不会被误删。
 */
export function sanitizeJson(text: string): string {
  const s = text.replace(/^\uFEFF/, '');
  const out: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out.push(c);
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out.push(c);
      continue;
    }
    if (c === '/' && i + 1 < s.length) {
      const nxt = s[i + 1];
      if (nxt === '/') {
        const j = s.indexOf('\n', i);
        i = j < 0 ? s.length : j;
        continue;
      }
      if (nxt === '*') {
        const j = s.indexOf('*/', i + 2);
        i = j < 0 ? s.length : j + 1;
        continue;
      }
    }
    if (c === ',') {
      let j = i + 1;
      while (j < s.length && ' \t\r\n'.includes(s[j])) j++;
      if (j < s.length && (s[j] === '}' || s[j] === ']')) continue;
    }
    out.push(c);
  }
  return out.join('').trim();
}

/** 先按严格 JSON 解析，失败再清洗后重试 */
function parseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(sanitizeJson(text));
  }
}

/**
 * TVBox / OK影视 / CatVod 配置里的 sites → MoonTV 能用的源。
 *
 * 只看 api 是不是 http(s) 地址：
 *   - 苹果 CMS 接口（type 0/1）→ 直接用
 *   - spider 源（type 3，api 是 csp_xxx 这种 key）→ 需要 TVBox 的 jar 运行时，跳过
 *   - `?ac=xml` 的 XML 接口 → MoonTV 只吃 JSON，跳过
 */
export function parseTvboxSites(data: Record<string, unknown>): CmsSite[] {
  const raw = data.sites;
  if (!Array.isArray(raw)) return [];
  const sites: CmsSite[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { api?: unknown; name?: unknown; key?: unknown; type?: unknown };
    const api = rec.api;
    if (typeof api !== 'string' || !/^https?:\/\//i.test(api)) continue;
    if (rec.type === 3) continue; // spider（jar / drpy），MoonTV 没有运行时
    const path = api.split('?')[0].toLowerCase();
    if (path.endsWith('.js') || path.endsWith('.py') || path.endsWith('.jar')) continue;
    if (api.toLowerCase().includes('ac=xml')) continue;
    const name =
      typeof rec.name === 'string' && rec.name
        ? rec.name
        : typeof rec.key === 'string'
          ? rec.key
          : '';
    sites.push({ name, api, apiType: 'json' });
  }
  return sites;
}

/** TVBox 多仓：urls / storeHouse 两种写法都认（后者是影视仓的写法） */
export function parseTvboxWarehouse(text: string): string[] {
  let data: unknown;
  try {
    data = parseJsonLenient(text.trim());
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object') return [];
  const rec = data as { urls?: unknown; storeHouse?: unknown };
  const out: string[] = [];
  const take = (items: unknown, field: string): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (typeof item === 'string' && /^https?:\/\//i.test(item)) out.push(item);
      else if (item && typeof item === 'object') {
        const u = (item as Record<string, unknown>)[field] ?? (item as Record<string, unknown>).url;
        if (typeof u === 'string' && /^https?:\/\//i.test(u)) out.push(u);
      }
    }
  };
  take(rec.urls, 'url');
  take(rec.storeHouse, 'sourceUrl');
  return out;
}

/** 看起来像 base58 订阅串（纯字母数字、没有 JSON 结构字符） */
function looksLikeBase58(text: string): boolean {
  if (text.length < 32) return false;
  return /^[1-9A-HJ-NP-Za-km-z]+$/.test(text);
}

/** 把任意格式的响应体解析成采集站数组 */
export function parseSourceBody(text: string): CmsSite[] {
  const trimmed = text.trim();
  if (!trimmed) throw new FatalFetchError('响应为空');

  let data: unknown;
  let via: string;
  try {
    data = parseJsonLenient(trimmed);
    via = 'json';
  } catch {
    if (!looksLikeBase58(trimmed)) {
      throw new FatalFetchError(`响应不是合法 JSON（前 80 字符：${trimmed.slice(0, 80)}）`);
    }
    // Base58 订阅：解出来的还是 JSON
    try {
      const decoded = new TextDecoder().decode(base58Decode(trimmed));
      data = parseJsonLenient(decoded);
      via = 'base58';
    } catch (err) {
      throw new FatalFetchError(`Base58 解码失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 形态 1：裸数组
  if (Array.isArray(data)) {
    if (data.length === 0) throw new FatalFetchError('上游返回空数组');
    return data as CmsSite[];
  }

  // 形态 3：TVBox / OK影视 / CatVod 配置（sites 数组）
  if (data && typeof data === 'object') {
    const rec = data as { sites?: unknown };
    if (Array.isArray(rec.sites)) {
      const tvbox = parseTvboxSites(rec as Record<string, unknown>);
      if (tvbox.length === 0) {
        throw new EmptySourceError(
          `TVBox 配置里没有可用的 JSON 接口（${rec.sites.length} 个站全是 spider/XML）`,
        );
      }
      return tvbox;
    }
  }

  // 形态 2：MoonTVPlus / LunaTV 配置对象
  if (data && typeof data === 'object') {
    const apiSite = (data as { api_site?: unknown }).api_site;
    if (apiSite && typeof apiSite === 'object') {
      const sites: CmsSite[] = Object.entries(apiSite as Record<string, unknown>).map(([key, raw]) => {
        const v = (raw ?? {}) as { api?: string; apiUrl?: string; name?: string };
        return { name: v.name ?? key, api: v.api ?? v.apiUrl ?? '' };
      }).filter((s) => typeof s.api === 'string' && s.api.length > 0);
      if (sites.length === 0) throw new FatalFetchError(`配置对象里没有可用的 api（via ${via}）`);
      return sites;
    }
    throw new FatalFetchError(`JSON 对象里找不到 api_site / sites（via ${via}，顶层键：${Object.keys(data as object).slice(0, 5).join(',')}）`);
  }

  throw new FatalFetchError(`期望数组或配置对象，实际得到 ${typeof data}`);
}

export async function fetchSites(
  sourceUrl: string,
  timeoutMs: number,
  retries: number,
  depth = 0,
): Promise<FetchResult> {
  const started = Date.now();
  const maxAttempts = Math.max(1, retries);
  let lastError = '';
  let attempts = 0;

  const describe = (err: unknown): string => {
    if (err instanceof Error) {
      if (err.name === 'AbortError') return `请求超时（>${timeoutMs} ms）`;
      // Workers 会把底层网络错误统一包装成 "internal error; reference = xxx"，
      // 直接透出这句对排障没有帮助，这里补一层人话
      if (/internal error/i.test(err.message)) {
        return `上游不可达（DNS/TLS/连接失败）: ${err.message}`;
      }
      return err.message;
    }
    return String(err);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    try {
      const doFetch = async (ua: string): Promise<Response> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fetch(sourceUrl, {
            signal: controller.signal,
            headers: {
              'User-Agent': ua,
              Accept: 'application/json, text/plain, */*',
              'Accept-Language': 'zh-CN,zh;q=0.9',
            },
            // 绕过 Cloudflare 的响应缓存，回源拿最新清单
            cf: { cacheTtl: -1, cacheEverything: false },
          } as RequestInit);
        } finally {
          clearTimeout(timer);
        }
      };

      let resp = await doFetch(UA);
      if (!resp.ok) {
        // 4xx 基本是配置或上游路由问题，重试意义不大；5xx 和限流才重试
        const retryable = resp.status >= 500 || resp.status === 429;
        if (resp.body) await resp.body.cancel().catch(() => {});
        const msg = `HTTP ${resp.status} ${resp.statusText}`;
        if (!retryable) throw new FatalFetchError(msg);
        lastError = msg;
        throw new Error(msg);
      }

      let text = await resp.text();
      // 首包不是 JSON（HTML 落地页 / 图片）：换 TVBox 的 okhttp UA 再要一次
      if (!/^\s*[{[]/.test(text)) {
        const alt = await doFetch(TVBOX_UA);
        if (alt.ok) {
          const altText = await alt.text();
          if (/^\s*[{[]/.test(altText)) text = altText;
        } else if (alt.body) {
          await alt.body.cancel().catch(() => {});
        }
      }

      // TVBox 多仓（{"urls":[...]}）：展开第一层子配置再合并；
      // 只在顶层展开，避免仓库套仓库把 subrequest 打爆
      if (depth === 0) {
        const warehouse = parseTvboxWarehouse(text);
        if (warehouse.length > 0) {
          const merged: CmsSite[] = [];
          const errors: string[] = [];
          for (const sub of warehouse.slice(0, TVBOX_WAREHOUSE_LIMIT)) {
            const r = await fetchSites(sub, timeoutMs, retries, depth + 1);
            if (r.ok) merged.push(...r.sites);
            else errors.push(`${sub}: ${r.error ?? 'unknown'}`);
          }
          if (merged.length > 0) {
            return { ok: true, sites: merged, attempts: attempt, elapsedMs: Date.now() - started };
          }
          throw new FatalFetchError(`多仓里的子配置都抓不到（${errors.slice(0, 2).join('; ')}）`);
        }
      }

      const sites = parseSourceBody(text);
      return { ok: true, sites, attempts: attempt, elapsedMs: Date.now() - started };
    } catch (err) {
      // 配置合法但里面没有 MoonTV 能用的源：算「抓取成功、产出为空」，
      // 不要当成失败去试备用地址（10 个 TVBox 订阅里 8 个都是这种）
      if (err instanceof EmptySourceError) {
        return { ok: true, sites: [], attempts: attempt, elapsedMs: Date.now() - started };
      }
      lastError = describe(err);
      if (err instanceof FatalFetchError) break;
      if (attempt < maxAttempts) {
        // 指数退避：2s, 4s, 8s ...（与 Python 版 2**attempt 对齐）
        await sleep(2 ** attempt * 1000);
      }
    }
  }

  return { ok: false, sites: [], error: lastError, attempts, elapsedMs: Date.now() - started };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 源可用性探测
// ---------------------------------------------------------------------------

export type ProbeCode = 'ok' | 'http' | 'timeout' | 'network' | 'bad_body' | 'skipped';

export interface ProbeOutcome {
  ok: boolean;
  code: ProbeCode;
  detail: string;
  ms: number;
  /** 证据强度：hard = 源本身有问题，soft = 可能只是探测端网络问题 */
  weight: 'hard' | 'soft';
  /** 按真实片单判定的成人站标记（仅在拿到列表时有效） */
  adult?: boolean;
  adultHits?: string[];
}

/** 探测响应最多读这么多字节：够判断 JSON 结构 + 前 40 条片单，又不至于把几 MB 的响应全拉下来 */
const PROBE_BODY_LIMIT = 262144;

/**
 * 只读响应前 limit 字节，读够就 cancel 掉连接。
 *
 * `await resp.text()` 会把整个响应先收进内存再截断——有的采集站单页几 MB，
 * Workers 免费套餐只有 10 ms CPU / 128 MB 内存，这种读法纯属浪费；
 * 按块读够就断开，egress 和 CPU 都省。
 */
async function readHead(resp: Response, limit: number): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = value.byteLength > limit - total ? value.subarray(0, limit - total) : value;
      chunks.push(take);
      total += take.byteLength;
    }
  } finally {
    // 读够了主动断开（服务端不再继续发），失败无所谓
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** 从探测响应里抽出片单的分类名和标题，供成人内容识别 */
function extractListMeta(text: string): { types: string[]; titles: string[] } | null {
  try {
    const data = JSON.parse(text) as { list?: unknown; data?: unknown };
    let items = data.list ?? data.data;
    if (items && !Array.isArray(items) && typeof items === 'object') {
      items = (items as { list?: unknown }).list;
    }
    if (Array.isArray(items)) {
      const types: string[] = [];
      const titles: string[] = [];
      for (const it of items.slice(0, 40)) {
        if (!it || typeof it !== 'object') continue;
        const rec = it as { type_name?: unknown; vod_name?: unknown };
        if (typeof rec.type_name === 'string' && rec.type_name) types.push(rec.type_name);
        if (typeof rec.vod_name === 'string' && rec.vod_name) titles.push(rec.vod_name.slice(0, 60));
      }
      return { types, titles };
    }
  } catch {
    // 落到下面的正则兜底
  }

  // 响应在 PROBE_BODY_LIMIT 处被截断时 JSON.parse 必然失败，
  // 但前 40 条的字段通常已经完整躺在缓冲区里——正则捞一遍就够判定用了。
  const grab = (field: string, max: number): string[] => {
    const out: string[] = [];
    const re = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'g');
    let m: RegExpExecArray | null;
    while (out.length < max && (m = re.exec(text)) !== null) {
      let v = m[1];
      try {
        v = JSON.parse(`"${v}"`) as string;
      } catch {
        // 转义不合法就按原样用
      }
      if (v) out.push(field === 'vod_name' ? v.slice(0, 60) : v);
    }
    return out;
  };

  const types = grab('type_name', 40);
  const titles = grab('vod_name', 40);
  return types.length || titles.length ? { types, titles } : null;
}

/**
 * 探测一个采集站 API 是否可用。
 *
 * 地址拼接规则：只有 api 本身不带 query 时才追加 `?ac=detail&pg=1`。
 * 带 query 的多半是「代理型」地址（如 `https://proxy/?url=https://x/api.php`），
 * 再拼一个 `&ac=...` 会被代理当作目标 URL 的一部分，直接 404。
 *
 * 判据放宽到「2xx 且 body 里能看出 JSON 结构」，因为有的源返回 `{"data":...}`、
 * 有的 `{"code":1,...}`，只看 JSON.parse 会把活源误杀。
 *
 * 顺手做成人内容识别：探测请求本来就拿到了片单，多解析一次几乎零成本，
 * 比维护一份永远追不上新站的域名黑名单靠得住。
 */
export async function probeApi(api: string, timeoutMs: number): Promise<ProbeOutcome> {
  const started = Date.now();
  const url = api.includes('?') ? api : `${api.replace(/\/+$/, '')}?ac=detail&pg=1`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      cf: { cacheTtl: -1, cacheEverything: false },
    } as RequestInit);

    const ms = Date.now() - started;
    if (!resp.ok) {
      if (resp.body) await resp.body.cancel().catch(() => {});
      // 4xx 说明路径/权限真的不对，算硬证据；5xx 可能只是临时故障
      const hard = resp.status >= 400 && resp.status < 500;
      return { ok: false, code: 'http', detail: `HTTP ${resp.status}`, ms, weight: hard ? 'hard' : 'soft' };
    }

    const text = await readHead(resp, PROBE_BODY_LIMIT);
    const head = text.trim();
    const looksJson = head.startsWith('{') || head.startsWith('[');
    const hasList = head.includes('"list"') || head.includes('"data"') || head.includes('"code"');
    if (looksJson && hasList) {
      const meta = extractListMeta(text);
      const adultInfo = meta ? detectAdultContent(meta.types, meta.titles) : { adult: false, hits: [] };
      return {
        ok: true,
        code: 'ok',
        detail: 'json',
        ms,
        weight: 'soft',
        adult: adultInfo.adult,
        adultHits: adultInfo.hits,
      };
    }

    // 返回 RSS/XML：接口类型不对，MoonTVPlus 的 type=0 只吃苹果 CMS JSON → 硬证据
    const isXml = head.startsWith('<?xml') || head.startsWith('<rss') || head.includes('<rss');
    // 返回 HTML：多半是错误页/跳转页，可能是临时问题 → 软证据
    const isHtml = head.startsWith('<!DOCTYPE') || head.startsWith('<html') || head.includes('<html');

    return {
      ok: false,
      code: 'bad_body',
      detail: (isXml ? 'RSS/XML（接口类型不兼容）' : isHtml ? 'HTML（疑似错误页）' : head.slice(0, 60)) || '(空响应)',
      ms,
      weight: isXml ? 'hard' : 'soft',
    };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, code: 'timeout', detail: `>${timeoutMs}ms`, ms, weight: 'soft' };
    }
    return {
      ok: false,
      code: 'network',
      detail: err instanceof Error ? err.message : String(err),
      ms,
      weight: 'soft',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按 concurrency 分批探测（Workers 每个 invocation 最多 6 个并发连接，
 * 这里默认 5 留一点余量给 KV 和上游）。
 */
export async function probeMany(
  apis: { key: string; api: string }[],
  timeoutMs: number,
  concurrency = 5,
): Promise<Record<string, ProbeOutcome>> {
  const out: Record<string, ProbeOutcome> = {};
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, apis.length) }, async () => {
    while (i < apis.length) {
      const idx = i++;
      const item = apis[idx];
      out[item.key] = await probeApi(item.api, timeoutMs);
    }
  });
  await Promise.all(workers);
  return out;
}