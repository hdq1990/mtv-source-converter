/**
 * 转换模块：采集站清单 -> MoonTVPlus api_site / TVBox TXT
 * 逻辑与 Python 版 converter.py 完全对齐。
 */

export interface CmsSite {
  name: string;
  api?: string;
  apiUrl?: string;
  apiType?: string;
  uptime?: string | number;
  /** 探测阶段按内容判定为成人站（名字和域名看不出来时全靠这个） */
  adult?: boolean;
  [k: string]: unknown;
}

export interface ApiSiteEntry {
  api: string;
  name: string;
}

export interface MoonTVConfig {
  cache_time: number;
  api_site: Record<string, ApiSiteEntry>;
}

// 成人站过滤关键词（按名称匹配）
export const ADULT_NAME_KEYWORDS = [
  '湿乐园', '番号', '麻豆', '色仓库', '黑料', '搜A-V',
  '白嫖', '美少女', '色A-V', '清水源', '香系源', '老色X',
  '色猫', '精品X', '大X子',
  '🔞', // 很多第三方源直接用这个 emoji 标成人，之前漏了
  '杏吧', '探花', '嫩模',
];

// 成人站过滤关键词（按域名匹配）
export const ADULT_DOMAIN_KEYWORDS = [
  'xxavs', 'fhapi', '91md', 'hsckzy', 'heiliaozy', 'souav',
  'kxgav', 'msnii', 'pgxdy', 'xrbsp', 'gdlsp', 'apilsbzy',
  'semaozy', 'jingpinx', 'apidanaizi',
  // 2026-12 内容审计补入：这些源名字伪装成普通影视站，但片单是纯硬色情
  // （依据是实际拉取 ?ac=detail&pg=1 返回的分类与片名，见 README「成人内容隔离」）
  '155api', 'aosikazy', 'xiaojizy', 'slapibf', 'apiyutu', 'bhziyuan',
  'vnzyz', 'douapi', 'ddapi', 'jipinvip', 'ckzy', 'xingba222',
  // 2026-12-07 全量复核补入：首屏就是硬色情，但探测偶发返回错误页/空列表，
  // 内容判定拿不到证据时靠域名兜底
  'dadiapi',
  // 2026-12-10 补入：桃花（thzy1.me）首屏只有「禁漫」分类，本地能判定，
  // 但 Cloudflare 边缘探测它一直 timeout（>8s），只能靠域名兜底
  'thzy',
];

/**
 * 成人内容特征词——用于「内容级」识别，配合 fetcher 的探测结果使用。
 *
 * 只看名字/域名永远追不上新站（155api、aosikazy 这些名字完全像正常影视站），
 * 所以探测时顺手看一眼真实片单的分类和标题。
 *
 * 分三档：
 *   - 决定性词：只有成人站才会拿它当分类名（无码 / 有码 / 禁漫 / 女优），
 *             命中一个就够，不用再看片名
 *   - 强词：一旦出现在分类名里，基本只有成人站会用
 *   - 弱词：正常影视站也可能有（比如「伦理片」是老电影分类、「主播」是直播分类），
 *          单独出现不算，只用来加权
 */
export const ADULT_TYPE_DECISIVE = [
  '无码', '有码', '禁漫', '里番', '女优', 'AV解说', '强奸乱伦', '自拍偷拍',
];
export const ADULT_TYPE_STRONG = [
  '无码', '有码', '国产自拍', '自拍偷拍', '主播网红', '美女主播', '女优',
  '熟女', '少妇', '人妻', '嫩模', '巨乳', '美乳', '换脸', '黑料',
  '探花', '外围', '里番', '糖心', '野战', '车震', '国产传媒', 'AV',
];
export const ADULT_TYPE_WEAK = ['伦理', '主播', '网红', '丝袜', '美腿', '福利', '写真'];

/**
 * 片名特征词——只收「正常影视剧不会出现」的词。
 *
 * 故意不收 裸 / 骚 / 操 / 逼 这类单字：《裸婚时代》《骚动》《操盘》都是正经剧名。
 * 擦边短剧站偶尔有一条片名踩中，靠加权规则（片名命中数不足 4 个）不会被判定成成人站。
 */
export const ADULT_TITLE_STRONG = [
  '无码', '有码', '自拍', '偷拍', '探花', '外围', '约炮', '援交',
  '内射', '中出', '口交', '口爆', '颜射', '自慰', '性爱', '做爱',
  '淫', '屄', '巨乳', '人妻', '少妇', '熟女', '里番', '猥褻', '盗撮', '痴女',
];

function hostOf(api: string): string {
  try {
    return new URL(api).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 对外暴露：合并去重、探测、统计都要按域名识别同一个站 */
export function siteDomain(site: { api?: string; apiUrl?: string }): string {
  return hostOf(site.api || site.apiUrl || '').replace(/^www\./, '');
}

/** 带来源标签的站点（合并后每个站知道自己从哪个上游来的） */
export interface SourcedSite extends CmsSite {
  source: string;
  domain: string;
}

export interface SourceGroup {
  /** 来源标签，写进 /stats 方便看每个源贡献了多少站 */
  label: string;
  sites: CmsSite[];
}

/**
 * 多源合并：按 API 域名去重，先出现的赢（主源优先级最高，extras 按配置顺序）。
 *
 * 去重必须按域名而不是 URL：同一个采集站经常同时提供
 * `https://x.com/api.php/provide/vod` 和 `.../vod/`（尾斜杠差异），
 * 也有 http/https 混用的，直接比字符串会把同一个站算成两个。
 */
export function mergeSites(groups: SourceGroup[]): SourcedSite[] {
  const seen = new Set<string>();
  const out: SourcedSite[] = [];

  for (const group of groups) {
    for (const site of group.sites) {
      const api = site.api || site.apiUrl || '';
      if (!/^https?:\/\//i.test(api)) continue; // 丢掉没有 API 地址的脏数据

      const domain = siteDomain(site);
      if (!domain) continue;
      if (seen.has(domain)) continue;

      seen.add(domain);
      out.push({ ...site, api, source: group.label, domain });
    }
  }

  return out;
}

/** 每个源贡献了多少站、有多少被去重掉 */
export function sourceSummary(groups: SourceGroup[], merged: SourcedSite[]): Record<string, { fetched: number; kept: number }> {
  const count: Record<string, number> = {};
  for (const s of merged) count[s.source] = (count[s.source] ?? 0) + 1;
  const out: Record<string, { fetched: number; kept: number }> = {};
  for (const g of groups) {
    out[g.label] = { fetched: g.sites.length, kept: count[g.label] ?? 0 };
  }
  return out;
}

/** 从站点 API 域名生成唯一的小写字母/数字 key（与 Python make_key 等价） */
export function makeKey(site: CmsSite, usedKeys: Set<string>): string {
  const api = site.api || site.apiUrl || '';
  const domain = hostOf(api).replace(/^www\./, '');
  const firstPart = domain ? domain.split('.')[0] : 'site';
  let key = firstPart.replace(/[^a-z0-9]/g, '') || 'site';
  const base = key;
  let n = 1;
  while (usedKeys.has(key)) {
    n += 1;
    key = `${base}${n}`;
  }
  return key;
}

export function isAdultSite(site: CmsSite): boolean {
  // 探测阶段按内容判定过的，直接采信（名字和域名都看不出来时只能靠这个）
  if (site.adult === true) return true;

  const name = site.name || '';
  const domain = hostOf(site.api || site.apiUrl || '');
  return ADULT_NAME_KEYWORDS.some((kw) => name.includes(kw))
    || ADULT_DOMAIN_KEYWORDS.some((kw) => domain.includes(kw));
}

/**
 * 按内容特征判断一个源是不是成人站（在探测到片单之后调用）。
 *
 * 判据（宁可放过边界个例，也不要误杀正常影视站）：
 *   - 分类里命中 >= 1 个决定性词（无码/有码/禁漫/女优…）→ 成人
 *   - 分类里命中 >= 2 个强词            → 成人
 *   - 分类命中 >= 1 个强词 且 片名命中 >= 2 个强词 → 成人
 *   - 分类命中 >= 1 个弱词 且 片名命中 >= 3 个强词 → 成人
 *   - 片名命中 >= 4 个强词              → 成人
 * 只用弱词（"伦理片"/"主播"）单独出现不算，很多正常影视站都有这类分类。
 *
 * 决定性词是为「禁漫 / 日本无码」这种页面准备的：首屏只挂一两个分类、
 * 片名还全是日文，按加权规则怎么都凑不够票，但分类本身就足够定罪。
 */
export function detectAdultContent(
  typeNames: string[],
  vodNames: string[],
): { adult: boolean; hits: string[] } {
  const typeText = typeNames.join(' ');
  const titleText = vodNames.join(' ');

  const typeDecisive = ADULT_TYPE_DECISIVE.filter((w) => typeText.includes(w));
  const typeStrong = ADULT_TYPE_STRONG.filter((w) => typeText.includes(w));
  const typeWeak = ADULT_TYPE_WEAK.filter((w) => typeText.includes(w));
  const titleStrong = ADULT_TITLE_STRONG.filter((w) => titleText.includes(w));

  const adult =
    typeDecisive.length >= 1
    || typeStrong.length >= 2
    || (typeStrong.length >= 1 && titleStrong.length >= 2)
    || (typeWeak.length >= 1 && titleStrong.length >= 3)
    || titleStrong.length >= 4;

  return { adult, hits: [...typeDecisive, ...typeStrong, ...titleStrong].slice(0, 8) };
}

export const ADULT_MARK = '🔞';

/**
 * 输出用的站名：成人源统一加 🔞 前缀，让人一眼看出来。
 *
 * 判定依据和屏蔽版完全一致（内容探测 + 名称/域名关键词），
 * 所以「全部版里带 🔞 的」正好就是「屏蔽版里没有的」。
 * 已经带 🔞 的不重复加。
 */
export function displayName(site: CmsSite): string {
  const name = site.name || '';
  if (name.startsWith(ADULT_MARK)) return name;
  return isAdultSite(site) ? `${ADULT_MARK}${name}` : name;
}

export function convertToMoonTVPlus(sites: CmsSite[], cacheTime: number, filterAdult: boolean): MoonTVConfig {
  const apiSite: Record<string, ApiSiteEntry> = {};
  const usedKeys = new Set<string>();

  for (const site of sites) {
    if (filterAdult && isAdultSite(site)) continue;

    const key = makeKey(site, usedKeys);
    usedKeys.add(key);

    apiSite[key] = {
      api: site.api || site.apiUrl || '',
      name: displayName(site),
    };
  }

  return { cache_time: cacheTime, api_site: apiSite };
}

export function convertToTvbox(sites: CmsSite[], filterAdult: boolean): string {
  const lines: string[] = [];
  for (const site of sites) {
    if (filterAdult && isAdultSite(site)) continue;
    const api = site.api || site.apiUrl || '';
    const name = displayName(site);
    const uptime = site.uptime == null ? '' : String(site.uptime);
    const apiType = site.apiType || 'json';
    lines.push(`${name}|${api}|${apiType}|${uptime}`);
  }
  return lines.join('\n');
}
