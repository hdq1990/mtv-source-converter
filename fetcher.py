# -*- coding: utf-8 -*-
"""
抓取模块：多格式上游清单 + 源可用性探测

上游支持三种格式，自动识别：
  1. 裸采集站数组      [{"name","api","apiType","uptime"}, ...]
  2. MoonTVPlus 配置   {"cache_time":7200,"api_site":{"k":{"api","name"}}}
  3. Base58 订阅串     第 2 种的 Base58 编码

纯 Python 标准库实现，零第三方依赖
"""

import json
import re
import ssl
import time
import urllib.request
import urllib.error
from concurrent.futures import ThreadPoolExecutor

from config import SOURCE_URL, FETCH_TIMEOUT, FETCH_RETRIES
from converter import detect_adult_content

BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_INDEX = {c: i for i, c in enumerate(BASE58_ALPHABET)}

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

# 探测响应最多读这么多字节：够判断 JSON 结构 + 前 40 条片单，
# 又不至于把几 MB 的响应全拉进内存（Workers 版同样有这个上限）
PROBE_BODY_LIMIT = 262144


class FatalFetchError(Exception):
    """重试也不会自愈的错误（格式不对、空数组、解码失败）"""


class EmptySourceError(FatalFetchError):
    """配置能解析，但里面没有 MoonTV 能用的源（TVBox 全是 spider）"""


# TVBox / 影视 APP 常用 UA：有些接口按 UA 分流，浏览器 UA 只拿到 HTML 落地页
TVBOX_UA = "okhttp/3.12.13"


def base58_decode(text):
    """Base58 解码（与 cloudflare/src/base58.ts 的 base58Decode 等价）"""
    s = text.strip()
    if not s:
        return b""
    num = 0
    for ch in s:
        idx = _B58_INDEX.get(ch)
        if idx is None:
            raise ValueError(f"非法 base58 字符：{ch!r}")
        num = num * 58 + idx
    pad = len(s) - len(s.lstrip("1"))
    body = num.to_bytes((num.bit_length() + 7) // 8, "big") if num else b""
    return b"\x00" * pad + body


def looks_like_base58(text):
    if len(text) < 32:
        return False
    return all(c in _B58_INDEX for c in text)


# TVBox 多仓最多展开几层子配置：每层都是一次额外请求，
# Workers 免费套餐一次调用只有 50 个 subrequest，别在这里吃光。
TVBOX_WAREHOUSE_LIMIT = 5


def _tvbox_sites(data):
    """从 TVBox / OK影视 / CatVod 配置的 sites 数组里挑出 MoonTV 能用的源

    只看 api 是不是 http(s) 地址：
      - 苹果 CMS 接口（type 0/1）→ 直接用
      - spider 源（type 3，api 是 csp_xxx 这种 key）→ 需要 TVBox 的 jar 运行时，MoonTV 用不了，跳过
      - `?ac=xml` 这种 XML 接口 → MoonTV 只吃 JSON，跳过
    """
    sites = []
    for raw in data.get("sites") or []:
        if not isinstance(raw, dict):
            continue
        api = raw.get("api")
        if not isinstance(api, str):
            continue
        if not api.startswith(("http://", "https://")):
            continue
        if raw.get("type") == 3:
            continue  # spider（jar / drpy），MoonTV 没有运行时
        path = api.split("?")[0].lower()
        if path.endswith((".js", ".py", ".jar")):
            continue  # drpy 的 js/py 蜘蛛，长得像 http 但同样用不了
        if "ac=xml" in api.lower():
            continue
        name = raw.get("name") or raw.get("key") or ""
        sites.append({"name": str(name), "api": api, "apiType": "json"})
    return sites


def parse_tvbox_warehouse(text):
    """TVBox 多仓：uvls / storeHouse 两种写法都认

    {"urls":[{"url":"...","name":"..."}]}
    {"storeHouse":[{"sourceName":"...","sourceUrl":"..."}]}
    """
    try:
        data = _loads_lenient((text or "").strip())
    except Exception:
        return []
    if not isinstance(data, dict):
        return []

    out = []
    for key, field in (("urls", "url"), ("storeHouse", "sourceUrl")):
        items = data.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, str) and item.startswith(("http://", "https://")):
                out.append(item)
            elif isinstance(item, dict):
                u = item.get(field) or item.get("url")
                if isinstance(u, str) and u.startswith(("http://", "https://")):
                    out.append(u)
    return out


def sanitize_json(text):
    """把 TVBox 圈子里常见的「非严格 JSON」清洗成能解析的 JSON

    实测这些配置里混着：BOM、`//` 行注释、`/* */` 块注释、尾逗号。
    逐字符扫描（跟踪字符串状态），所以 `https://...` 里的斜杠不会被误删。
    """
    s = (text or "").lstrip("\ufeff")
    out = []
    i, n = 0, len(s)
    in_str = False
    esc = False
    while i < n:
        c = s[i]
        if in_str:
            out.append(c)
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n:
            nxt = s[i + 1]
            if nxt == "/":
                j = s.find("\n", i)
                i = n if j < 0 else j + 1
                continue
            if nxt == "*":
                j = s.find("*/", i + 2)
                i = n if j < 0 else j + 2
                continue
        if c == ",":
            j = i + 1
            while j < n and s[j] in " \t\r\n":
                j += 1
            if j < n and s[j] in "}]":
                i += 1
                continue
        out.append(c)
        i += 1
    return "".join(out).strip()


def _loads_lenient(text):
    """先按严格 JSON 解析，失败再清洗后重试；都不行抛 JSONDecodeError"""
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return json.loads(sanitize_json(text))


def parse_source_body(text):
    """把任意格式的响应体解析成采集站列表"""
    trimmed = (text or "").strip()
    if not trimmed:
        raise FatalFetchError("响应为空")

    via = "json"
    try:
        data = _loads_lenient(trimmed)
    except json.JSONDecodeError:
        if not looks_like_base58(trimmed):
            raise FatalFetchError(f"响应不是合法 JSON（前 80 字符：{trimmed[:80]!r}）")
        try:
            data = _loads_lenient(base58_decode(trimmed).decode("utf-8"))
            via = "base58"
        except Exception as e:
            raise FatalFetchError(f"Base58 解码失败：{e}") from e

    if isinstance(data, list):
        if not data:
            raise FatalFetchError("上游返回空数组")
        return data

    if isinstance(data, dict):
        # 形态 3：TVBox / OK影视 / CatVod 配置（sites 数组）
        if isinstance(data.get("sites"), list):
            tvbox = _tvbox_sites(data)
            if not tvbox:
                raise EmptySourceError(
                    f"TVBox 配置里没有可用的 JSON 接口（{len(data.get('sites') or [])} 个站全是 spider/XML）"
                )
            return tvbox

        api_site = data.get("api_site")
        if isinstance(api_site, dict):
            sites = []
            for key, raw in api_site.items():
                v = raw or {}
                api = v.get("api") or v.get("apiUrl") or ""
                if isinstance(api, str) and api.startswith("http"):
                    sites.append({"name": v.get("name") or key, "api": api})
            if not sites:
                raise FatalFetchError(f"配置对象里没有可用的 api（via {via}）")
            return sites
        raise FatalFetchError(
            f"JSON 对象里找不到 api_site / sites（via {via}，顶层键：{list(data)[:5]}）"
        )

    raise FatalFetchError(f"期望数组或配置对象，实际得到 {type(data).__name__}")


def _http_get(url, timeout, ua):
    ctx = ssl.create_default_context()
    req = urllib.request.Request(url, headers={
        "User-Agent": ua,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9",
    })
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        raw = resp.read()
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gbk", errors="replace")


def fetch_sites(url=SOURCE_URL, timeout=FETCH_TIMEOUT, _depth=0):
    """下载并解析一个上游源，返回 list[dict]

    支持 TVBox 多仓（{"urls":[...]} / {"storeHouse":[...]}）：展开第一层子配置，
    最多抓 TVBOX_WAREHOUSE_LIMIT 个，单个子配置失败不影响其它。
    首包不是 JSON（HTML 落地页 / 图片）时换 TVBox 的 okhttp UA 再要一次。
    """
    text = _http_get(url, timeout, UA)
    if not text.lstrip().startswith(("{", "[")):
        try:
            alt = _http_get(url, timeout, TVBOX_UA)
            if alt.lstrip().startswith(("{", "[")):
                text = alt
        except Exception:
            pass

    sub_urls = parse_tvbox_warehouse(text)
    if sub_urls and _depth == 0:
        merged, errors = [], []
        for sub in sub_urls[:TVBOX_WAREHOUSE_LIMIT]:
            try:
                merged.extend(fetch_sites(sub, timeout, _depth + 1))
            except Exception as e:
                errors.append(f"{sub}: {e}")
        if merged:
            print(f"  多仓展开：{len(sub_urls)} 个子配置，合并 {len(merged)} 站"
                  + (f"，{len(errors)} 个失败" if errors else ""))
            return merged
        raise FatalFetchError(f"多仓里的子配置都抓不到（{'; '.join(errors[:2])}）")

    try:
        return parse_source_body(text)
    except EmptySourceError as e:
        # 配置合法、只是没有 MoonTV 能用的源：按「成功但为空」处理
        print(f"  {e}")
        return []


def fetch_with_retry(url=SOURCE_URL, timeout=FETCH_TIMEOUT, retries=FETCH_RETRIES):
    """
    带重试的抓取，失败时等待指数退避后重试

    返回: (sites, error)  成功时 error 为 None
    """
    retries = max(1, int(retries))
    last_error = None
    for attempt in range(1, retries + 1):
        try:
            sites = fetch_sites(url, timeout)
            return sites, None
        except FatalFetchError as e:
            # 数据格式问题：等再久也不会变，直接放弃，保留上一次的好数据
            print(f"  抓取失败（不可重试）: {e}")
            return None, e
        except Exception as e:
            last_error = e
            if attempt < retries:
                wait = 2 ** attempt
                print(f"  抓取失败（第 {attempt} 次），{wait}s 后重试... 错误: {e}")
                time.sleep(wait)
            else:
                print(f"  抓取失败（第 {attempt} 次），放弃: {e}")
    return None, last_error


# ---------------------------------------------------------------------------
# 源可用性探测
# ---------------------------------------------------------------------------

def _grab_field(text, field, limit=40):
    """正则从（可能被截断的）响应里捞某个字符串字段——JSON 解析失败时的兜底"""
    pattern = re.compile(r'"%s"\s*:\s*"((?:[^"\\]|\\.)*)"' % field)
    out = []
    for m in pattern.finditer(text):
        if len(out) >= limit:
            break
        raw = m.group(1)
        try:
            value = json.loads('"%s"' % raw)
        except Exception:
            value = raw
        if isinstance(value, str) and value:
            out.append(value[:60] if field == "vod_name" else value)
    return out


def _extract_list_meta(text):
    """从探测响应里抽出片单的分类名和标题，供成人内容识别"""
    items = None
    try:
        data = json.loads(text)
    except Exception:
        data = None
    if isinstance(data, dict):
        items = data.get("list") or data.get("data")
        if isinstance(items, dict):
            items = items.get("list")

    if isinstance(items, list):
        types, titles = [], []
        for it in items[:40]:
            if not isinstance(it, dict):
                continue
            t = it.get("type_name")
            if isinstance(t, str) and t:
                types.append(t)
            n = it.get("vod_name")
            if isinstance(n, str) and n:
                titles.append(n[:60])
        return {"types": types, "titles": titles}

    # 响应在 PROBE_BODY_LIMIT 处被截断时 json.loads 必然失败，
    # 但前 40 条的字段通常已经完整躺在缓冲区里——正则捞一遍就够判定用了。
    types = _grab_field(text, "type_name")
    titles = _grab_field(text, "vod_name")
    return {"types": types, "titles": titles} if (types or titles) else None


def probe_api(api, timeout=8):
    """
    探测一个采集站 API 是否可用。

    地址拼接：只有 api 本身不带 query 时才追加 `?ac=detail&pg=1`。
    带 query 的多半是「代理型」地址（如 `https://proxy/?url=https://x/api.php`），
    再拼一个 `&ac=...` 会被代理当作目标 URL 的一部分，直接 404。

    顺手做成人内容识别：探测请求本来就拿到了片单，多解析一次几乎零成本，
    比维护一份永远追不上新站的域名黑名单靠得住。

    返回: dict(ok, code, detail, ms, weight, adult, adult_hits)
      weight = "hard" 表示「源本身有问题」（4xx / 返回 RSS 接口）→ 可剔除
      weight = "soft" 表示「可能只是探测端网络问题」（超时/连接失败/5xx）→ 只记录
    """
    started = time.time()
    url = api if "?" in api else api.rstrip("/") + "?ac=detail&pg=1"

    def ms():
        return int((time.time() - started) * 1000)

    try:
        ctx = ssl.create_default_context()
        req = urllib.request.Request(url, headers={"User-Agent": UA,
                                                   "Accept": "application/json, text/plain, */*"})
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            body = resp.read(PROBE_BODY_LIMIT).decode("utf-8", errors="replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        hard = 400 <= e.code < 500
        return {"ok": False, "code": "http", "detail": f"HTTP {e.code}",
                "ms": ms(), "weight": "hard" if hard else "soft",
                "adult": False, "adult_hits": []}
    except Exception as e:
        name = type(e).__name__
        code = "timeout" if "timed out" in str(e).lower() or name == "timeout" else "network"
        return {"ok": False, "code": code, "detail": str(e)[:120],
                "ms": ms(), "weight": "soft", "adult": False, "adult_hits": []}

    if status >= 400:
        hard = status < 500
        return {"ok": False, "code": "http", "detail": f"HTTP {status}",
                "ms": ms(), "weight": "hard" if hard else "soft",
                "adult": False, "adult_hits": []}

    head = body.strip()
    looks_json = head.startswith("{") or head.startswith("[")
    has_list = '"list"' in head or '"data"' in head or '"code"' in head
    if looks_json and has_list:
        meta = _extract_list_meta(body)
        info = detect_adult_content(meta["types"], meta["titles"]) if meta else {"adult": False, "hits": []}
        return {"ok": True, "code": "ok", "detail": "json", "ms": ms(), "weight": "soft",
                "adult": info["adult"], "adult_hits": info["hits"]}

    # RSS/XML：接口类型不对，MoonTVPlus 的 type=0 只吃苹果 CMS JSON → 硬证据
    is_xml = head.startswith("<?xml") or head.startswith("<rss") or "<rss" in head
    # HTML：多半是错误页/跳转页，可能是临时问题 → 软证据
    is_html = head.startswith("<!DOCTYPE") or head.startswith("<html") or "<html" in head
    detail = ("RSS/XML（接口类型不兼容）" if is_xml
              else "HTML（疑似错误页）" if is_html
              else (head[:60] or "(空响应)"))
    return {"ok": False, "code": "bad_body", "detail": detail,
            "ms": ms(), "weight": "hard" if is_xml else "soft",
            "adult": False, "adult_hits": []}


def probe_many(apis, timeout=8, concurrency=16):
    """
    并发探测。apis 是 [(key, api_url), ...]，返回 {key: outcome}
    """
    if not apis:
        return {}

    def run(item):
        key, api = item
        return key, probe_api(api, timeout)

    out = {}
    with ThreadPoolExecutor(max_workers=max(1, min(concurrency, len(apis)))) as ex:
        for key, outcome in ex.map(run, apis):
            out[key] = outcome
    return out