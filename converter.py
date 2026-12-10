# -*- coding: utf-8 -*-
"""
转换模块：将采集站清单转换为 MoonTVPlus api_site 配置

MoonTVPlus 的 api_site 仅支持 type=0（苹果 CMS V10），
ziyuanzu.com 的采集站全部是苹果 CMS V10 的 /api.php/provide/vod/ json 接口，
因此可以直接转换使用。

纯 Python 标准库实现，零第三方依赖
"""

import re
from urllib.parse import urlparse

from config import CACHE_TIME

# 成人站过滤关键词（按名称匹配）
ADULT_NAME_KEYWORDS = [
    "湿乐园", "番号", "麻豆", "色仓库", "黑料", "搜A-V",
    "白嫖", "美少女", "色A-V", "清水源", "香系源", "老色X",
    "色猫", "精品X", "大X子",
    "🔞",      # 很多第三方源直接用这个 emoji 标成人，之前漏了
    "杏吧", "探花", "嫩模",
]

# 成人站过滤关键词（按域名匹配）
ADULT_DOMAIN_KEYWORDS = [
    "xxavs", "fhapi", "91md", "hsckzy", "heiliaozy", "souav",
    "kxgav", "msnii", "pgxdy", "xrbsp", "gdlsp", "apilsbzy",
    "semaozy", "jingpinx", "apidanaizi",
    # 2026-12 内容审计补入：这些源名字伪装成普通影视站，但片单是纯硬色情
    # （依据是实际拉取 ?ac=detail&pg=1 返回的分类与片名）
    "155api", "aosikazy", "xiaojizy", "slapibf", "apiyutu", "bhziyuan",
    "vnzyz", "douapi", "ddapi", "jipinvip", "ckzy", "xingba222",
    # 2026-12-07 全量复核补入：首屏就是硬色情，但探测偶发返回错误页/空列表，
    # 内容判定拿不到证据时靠域名兜底
    "dadiapi",
    # 2026-12-10 补入：桃花（thzy1.me）首屏只有「禁漫」分类，本地能判定，
    # 但 Cloudflare 边缘探测它一直 timeout（>8s），只能靠域名兜底
    "thzy",
]

# 成人内容特征词——用于「内容级」识别（探测时顺手看真实片单）
#   决定性词：只有成人站才会拿它当分类名，命中一个就够，不用再看片名
#   强词：一旦出现在分类名里，基本只有成人站会用
#   弱词：正常影视站也可能有（「伦理片」是老电影分类、「主播」是直播分类），单独不算
ADULT_TYPE_DECISIVE = [
    "无码", "有码", "禁漫", "里番", "女优", "AV解说", "强奸乱伦", "自拍偷拍",
]
ADULT_TYPE_STRONG = [
    "无码", "有码", "国产自拍", "自拍偷拍", "主播网红", "美女主播", "女优",
    "熟女", "少妇", "人妻", "嫩模", "巨乳", "美乳", "换脸", "黑料",
    "探花", "外围", "里番", "糖心", "野战", "车震", "国产传媒", "AV",
]
ADULT_TYPE_WEAK = ["伦理", "主播", "网红", "丝袜", "美腿", "福利", "写真"]

# 片名特征词——只收「正常影视剧不会出现」的词。
# 故意不收 裸 / 骚 / 操 / 逼 这类单字：《裸婚时代》《骚动》《操盘》都是正经剧名。
ADULT_TITLE_STRONG = [
    "无码", "有码", "自拍", "偷拍", "探花", "外围", "约炮", "援交",
    "内射", "中出", "口交", "口爆", "颜射", "自慰", "性爱", "做爱",
    "淫", "屄", "巨乳", "人妻", "少妇", "熟女", "里番", "猥褻", "盗撮", "痴女",
]


def detect_adult_content(type_names, vod_names):
    """
    按内容特征判断一个源是不是成人站（在探测到片单之后调用）。

    判据（宁可放过边界个例，也不要误杀正常影视站）：
      分类命中 >= 1 个决定性词                            → 成人
      分类命中 >= 2 个强词                                → 成人
      分类命中 >= 1 个强词 且 片名命中 >= 2 个强词        → 成人
      分类命中 >= 1 个弱词 且 片名命中 >= 3 个强词        → 成人
      片名命中 >= 4 个强词                                → 成人

    决定性词是为「禁漫 / 日本无码」这类页面准备的：首屏只有一两个分类、
    片名还全是日文，按加权规则怎么都凑不够票，但分类本身就足够定罪。
    """
    type_text = " ".join(t for t in type_names if t)
    title_text = " ".join(t for t in vod_names if t)

    type_decisive = [w for w in ADULT_TYPE_DECISIVE if w in type_text]
    type_strong = [w for w in ADULT_TYPE_STRONG if w in type_text]
    type_weak = [w for w in ADULT_TYPE_WEAK if w in type_text]
    title_strong = [w for w in ADULT_TITLE_STRONG if w in title_text]

    adult = (
        bool(type_decisive)
        or len(type_strong) >= 2
        or (len(type_strong) >= 1 and len(title_strong) >= 2)
        or (len(type_weak) >= 1 and len(title_strong) >= 3)
        or len(title_strong) >= 4
    )
    return {"adult": adult, "hits": (type_decisive + type_strong + title_strong)[:8]}


def site_domain(site):
    """从站点 API 地址取出域名（合并去重、探测、统计都按域名识别同一个站）"""
    api = site.get("api") or site.get("apiUrl") or ""
    if not api:
        return ""
    try:
        return urlparse(api).netloc.lower().replace("www.", "")
    except ValueError:
        return ""


def merge_sites(groups):
    """
    多源合并：按 API 域名去重，先出现的赢（主源优先级最高，附加源按配置顺序）。

    groups: [(label, sites), ...]
    返回: list[dict]，每项额外带 source（来自哪个源）和 domain

    去重必须按域名而不是 URL：同一个采集站经常同时提供
    `https://x.com/api.php/provide/vod` 和 `.../vod/`（尾斜杠差异），
    也有 http/https 混用的，直接比字符串会把同一个站算成两个。
    """
    seen = set()
    out = []
    for label, sites in groups:
        for site in sites:
            api = site.get("api") or site.get("apiUrl") or ""
            if not re.match(r"^https?://", api, re.I):
                continue  # 丢掉没有 API 地址的脏数据
            domain = site_domain(site)
            if not domain or domain in seen:
                continue
            seen.add(domain)
            merged = dict(site)
            merged["api"] = api
            merged["source"] = label
            merged["domain"] = domain
            out.append(merged)
    return out


def source_summary(groups, merged):
    """每个源贡献了多少站、去重后留下多少"""
    kept = {}
    for s in merged:
        kept[s["source"]] = kept.get(s["source"], 0) + 1
    return {
        label: {"fetched": len(sites), "kept": kept.get(label, 0)}
        for label, sites in groups
    }


def make_key(site, used_keys):
    """
    从站点 API 域名生成唯一的小写字母/数字 key

    MoonTVPlus 要求 key 为小写字母/数字，作为站点的唯一标识，
    用于搜索、播放记录同步等功能。
    """
    api = site.get("api", "") or site.get("apiUrl", "")
    domain = urlparse(api).netloc.lower() if api else ""
    domain = domain.replace("www.", "")
    # 取第一个子域片段作为 key 基础
    first_part = domain.split(".")[0] if domain else "site"
    key = re.sub(r"[^a-z0-9]", "", first_part)
    if not key:
        key = "site"
    # 去重：若已存在则加数字后缀
    base = key
    n = 1
    while key in used_keys:
        n += 1
        key = f"{base}{n}"
    return key


def should_filter_adult(site):
    """
    判断是否为成人站

    返回: True 表示应过滤（成人站）

    三种来源任一命中即视为成人：
      1. 探测阶段按真实片单判定过（site["adult"] == True），名字域名都看不出来时全靠这个
      2. 名称命中关键词
      3. 域名命中关键词
    """
    if site.get("adult") is True:
        return True

    name = site.get("name") or ""
    api = site.get("api") or site.get("apiUrl") or ""
    domain = urlparse(api).netloc.lower() if api else ""

    for kw in ADULT_NAME_KEYWORDS:
        if kw in name:
            return True
    for kw in ADULT_DOMAIN_KEYWORDS:
        if kw in domain:
            return True
    return False


ADULT_MARK = "🔞"


def display_name(site):
    """输出用的站名：成人源统一加 🔞 前缀，让人一眼看出来

    判定依据和屏蔽版完全一致（内容探测 + 名称/域名关键词），
    所以「全部版里带 🔞 的」正好就是「屏蔽版里没有的」。
    已经带 🔞 的不重复加。
    """
    name = site.get("name") or ""
    if name.startswith(ADULT_MARK):
        return name
    if should_filter_adult(site):
        return f"{ADULT_MARK}{name}"
    return name


def convert_to_moontvplus(sites, cache_time=CACHE_TIME, filter_adult=False):
    """
    将采集站清单转换为 MoonTVPlus 配置文件格式

    参数:
        sites: list[dict] - 采集站清单
        cache_time: int - 接口缓存时间（秒）
        filter_adult: bool - 是否过滤成人站

    返回: dict - MoonTVPlus 可直接使用的配置文件
    """
    api_site = {}
    used_keys = set()

    for site in sites:
        if filter_adult and should_filter_adult(site):
            continue

        key = make_key(site, used_keys)
        used_keys.add(key)

        # 兼容字段名：api / apiUrl
        api = site.get("api") or site.get("apiUrl") or ""
        name = display_name(site)

        entry = {
            "api": api,
            "name": name,
        }
        api_site[key] = entry

    config = {
        "cache_time": cache_time,
        "api_site": api_site,
    }
    return config


def convert_to_tvbox(sites, filter_adult=False):
    """
    将采集站清单转换为 TVBox 风格的 TXT 格式

    返回: str - 每行一个采集站，管道符分隔
    """
    lines = []
    for site in sites:
        if filter_adult and should_filter_adult(site):
            continue
        api = site.get("api") or site.get("apiUrl") or ""
        name = display_name(site)
        # 与 cloudflare/src/converter.ts 严格对齐：
        # uptime 只有 None 才当空串（0 要保留成 "0"），apiType 空串回退成 json
        uptime = site.get("uptime")
        uptime = "" if uptime is None else str(uptime)
        api_type = site.get("apiType") or "json"
        lines.append(f"{name}|{api}|{api_type}|{uptime}")
    return "\n".join(lines)
