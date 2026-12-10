# 🎬 MTV Source Converter

定时从 [ziyuanzu.com](https://www.ziyuanzu.com) 抓取影视采集站清单，转换为 [MoonTVPlus](https://github.com/mtvpls/MoonTVPlus) 可用的 `api_site` 配置，通过 HTTP 提供订阅地址。

## ✨ 功能特性

- ⏰ **每天四次抓取** — 北京时间 01:00 / 07:00 / 13:00 / 19:00（可配），不占带宽也不至于太旧
- 🔗 **多源合并** — 主源 + 任意多个额外源（裸数组 / MoonTVPlus JSON / Base58 订阅串 / TVBox·OK影视 配置与多仓，全部自动识别），按域名去重
- 🩺 **死源剔除** — 每次抓取顺手探测一批源的 API，连续硬失败（4xx / 返回 RSS 而非苹果 CMS JSON）就自动从输出里剔掉
- 🔄 **自动转换** — 苹果 CMS V10 接口直接转换为 MoonTVPlus `api_site` 格式
- 📡 **双版本订阅** — 提供全部站点和屏蔽成人版两个订阅地址
- 🚫 **成人内容隔离** — 名称/域名关键词 + 探测时按真实片单判定（分类与片名加权），屏蔽版不会漏掉「名字正常、内容是硬色情」的源
- 🐳 **Docker 运行** — Python 标准库实现，镜像仅 ~50MB
- ⚡ **Cloudflare Workers** — TypeScript 实现，**免费套餐即可部署**，KV + Cron，无需服务器
- 📊 **状态页面** — 内置 Web 面板查看站点数、数据源贡献、探测状态、抓取次数
- 🔁 **自动重试** — 抓取失败时指数退避重试，服务不中断
- 🧊 **冷启动兜底** — KV 为空时在请求内实时抓取并回写，首个请求也不会空手而归
- 🩺 **健康检查带陈旧判定** — 数据超过 72 小时未更新，`/health` 返回 `status: stale`

## 📋 工作原理

```
ziyuanzu.com (每2h更新)  →  HTTP 抓取  →  转换为 MoonTVPlus api_site
                                    ↓
                        HTTP 订阅服务 (:8080)
                                    ↓
                         MoonTVPlus CONFIG_SUBSCRIPTION_URL
```

1. 从 `https://www.ziyuanzu.com/download/ziyuanzu-cms-interfaces.json` 下载采集站清单
2. 该文件由网站 CI/CD 每 2 小时自动更新，仅收录可用率 ≥ 95% 的站点
3. 将每个采集站的苹果 CMS V10 API 地址转换为 MoonTVPlus 的 `api_site` 条目
4. MoonTVPlus 订阅地址要求 **Base58 编码的 JSON**，服务端在数据更新时就编码好，请求直接返回字符串
5. 通过 HTTP 服务暴露配置，MoonTVPlus 通过订阅地址拉取

## 🚀 快速开始

### 方案 A：Cloudflare Workers（推荐，免费、无需服务器）

```bash
cd cloudflare
npm install
npx wrangler login                 # 浏览器授权一次
npx wrangler kv namespace create CONFIG
# 把输出的 id 填进 wrangler.toml，替换 REPLACE_WITH_KV_NAMESPACE_ID
npm run deploy
```

详细指南（CPU 预算、自定义域名、故障排查、GitHub Actions 预热方案）见 [cloudflare/README.md](cloudflare/README.md)。

> ⚠️ **中国大陆必须绑自定义域名**。`*.workers.dev` 在国内被 DNS 污染 + TLS RST，直连不通。在 `wrangler.toml` 加一条 `routes = [{ pattern = "mtv.你的域名.com", custom_domain = true }]` 再 deploy 即可。

MoonTVPlus 订阅地址：

```
https://mtv.<你的域名>/config.json
```

> ⚠️ Base58 编码单份约 14 ms CPU，而 Workers 免费套餐是 10 ms/次。本项目已把编码放进 Cron、请求路径零编码，冷启动/manual refresh 实测在免费账号上正常返回 200（有容错余量），但不是硬保证。若 Dashboard 出现 `exceededCpu`，用 Docker 版做订阅源、或升级 Workers Paid（$5/月）、或用 GitHub Actions 预热 KV —— 三种做法都写在 [cloudflare/README.md](cloudflare/README.md) 里。

### 方案 B1：Docker Compose 部署（内网自用，CPU 不受限）

```bash
git clone https://github.com/hdq1990/mtv-source-converter.git
cd mtv-source-converter
docker compose up -d --build
```

### 方案 B2：直接运行（Python 3.12+）

```bash
python main.py
```

### 调试模式（单次抓取）

```bash
python main.py --once
```

## ⚙️ 环境变量

两个版本的变量名保持一致，Docker 用 `environment`、Workers 用 `wrangler.toml` 的 `[vars]`。

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `SOURCE_URL` | `https://www.ziyuanzu.com/download/ziyuanzu-cms-interfaces.json` | 主上游采集站清单 |
| `EXTRA_SOURCES` | 空 | 逗号分隔的额外源，自动识别裸数组 / MoonTVPlus JSON / Base58 订阅串 / TVBox（OK影视）配置与多仓 |
| `FETCH_HOURS` | `1,7,13,19` | 每天抓取的整点（本地时区，Python 版；Workers 用 Cron 表达式） |
| `FETCH_INTERVAL` | `0` | 设成正数则按固定间隔跑（秒），覆盖 `FETCH_HOURS`（Python 版） |
| `HTTP_PORT` | `8080` | HTTP 服务监听端口（仅 Python 版） |
| `CACHE_TIME` | `7200` | MoonTVPlus 配置中的 cache_time（秒） |
| `FETCH_TIMEOUT` | `30` | 抓取请求超时（秒） |
| `FETCH_RETRIES` | `3` | 抓取失败重试次数（指数退避 2s/4s/8s；格式错误不重试） |
| `STALE_IF_ERROR_HOURS` | `72` | 数据超过这么多小时没更新，`/health` 判定为 `stale` |
| `PROBE_ENABLED` | `true` | 是否开启源可用性探测 |
| `PROBE_LIMIT` | `0`（Python）/ `25`（Workers） | 每次最多探测多少个源；Workers 受 50 subrequest/请求限制 |
| `PROBE_TIMEOUT` | `8` | 单个源探测超时（秒） |
| `PROBE_FAIL_THRESHOLD` | `2` | 连续几次硬失败就从输出剔除 |
| `ADMIN_TOKEN` | 空 | 仅 Workers 版：`POST /refresh`、`POST /probe` 的鉴权口令，留空则禁用 |

## 📡 API 端点

| 端点 | 说明 |
|------|------|
| `GET /config.json` | **全部站点订阅** — 单源 73 站，配了 `EXTRA_SOURCES` 后合并去重（示例：101 站），Base58 编码 |
| `GET /config-safe.json` | **屏蔽成人版订阅** — 过滤成人内容（单源 47 站），Base58 编码 |
| `GET /config.txt` | TVBox 风格 TXT（全部站点） |
| `GET /config-safe.txt` | TVBox 风格 TXT（屏蔽成人版） |
| `GET /` | Web 状态面板 |
| `GET /health` | 健康检查（`status`: `ok` / `starting` / `stale`，含每个源的贡献数与 `adult_sources`） |
| `GET /stats` | 统计信息 + 全部源列表 + 探测摘要（含 `adult_count`） |
| `GET /sources` | 每个源的探测结果明细（`alive` / `flaky` / `unreachable` / `dead`，含 `adult` / `adult_hits`） |
| `POST /refresh` | 手动触发抓取（仅 Workers 版，需 `ADMIN_TOKEN`） |
| `POST /probe` | 手动探测一批源（仅 Workers 版，需 `ADMIN_TOKEN`） |

### 状态码约定

| 情况 | 响应 |
|------|------|
| 正常 | `200` + 内容 |
| 数据还没抓到（Python 版启动后几秒内 / Workers 版 KV 为空） | `503` + `Retry-After: 60` |
| 上游抓取失败且无旧数据 | `503` + `detail` 说明原因 |
| `/refresh` 鉴权失败 | `403`（未配置 token）/ `401`（token 错误） |

### 两个订阅版本

| 版本 | 订阅地址 | 站点数（单源 / 多源合并） | 适用场景 |
|------|---------|--------|---------|
| 📦 全部站点 | `<BASE_URL>/config.json` | 73 / 101 | 完整资源覆盖 |
| 🛡️ 屏蔽成人版 | `<BASE_URL>/config-safe.json` | 47 / 视配置 | 家庭/公开场景 |

`<BASE_URL>` 在 Workers 版是你的自定义域名（`*.workers.dev` 国内不通），在 Docker/Python 版是 `http://<服务器IP>:8080`。

### 🚫 成人内容隔离

屏蔽版会排除两类源：

1. **名称/域名命中关键词** — 湿乐园、番号、麻豆、黑料、色猫等；以及 `155api`、`aosikazy`、`xiaojizy` 这类名字完全像正常影视站、实际片单是硬色情的域名（`ADULT_NAME_KEYWORDS` / `ADULT_DOMAIN_KEYWORDS`）
2. **内容级判定** — 探测可用性时本来就把 `?ac=detail&pg=1` 的片单拉回来了，顺手解析前 40 条的分类名和片名：分类命中 1 个**决定性词**（无码 / 有码 / 禁漫 / 女优 / 里番 / AV解说 / 强奸乱伦 / 自拍偷拍）、或 ≥2 个强词、或 1 个强词 + ≥2 个片名强词、或片名命中 ≥4 个强词，就判定为成人站

决定性词是为「首屏只挂一个 `禁漫` 分类、片名全是日文」这类页面准备的——按加权规则怎么都凑不够票，但分类本身就足够定罪。2026-12-07 全量复核（73 个源逐条拉真实片单）发现的两个漏杀，一个是桃花（`thzy1.me`，首屏 `禁漫` 分类 + 日本无码片名），一个是大地（`dadiapi.com`，首屏就是硬色情但探测偶发返回错误页），分别靠决定性词和域名兜底修掉；同批次复核未发现误杀。

判定结果持久化在探测状态里（`adult` / `adult_hits`），**只增不减**——成人站某次返回空列表不会把自己洗白，否则家庭版会意外漏内容。命中词会出现在 `/sources` 的 `adult_hits` 里，方便人工复核。

探测现在排在**发布之前**：本轮探测看出来的成人站当场就不进屏蔽版（Workers 版原先是先发布再探测，新标记要等下一轮刷新才生效，最长 12 小时窗口；现在这个窗口是 0）。探测失败或超时只会拿不到新标记，回退到上一轮状态继续发布，不影响订阅。

强弱词分档是为了不误杀正常站：`伦理片`（老电影分类）、`主播`、`丝袜美腿` 这类弱词单独出现不算；《裸婚时代》《骚动》《操盘》这种正经剧名也不会因为单字命中被误判。

已知局限：只看第一页前 40 条，首屏全是正常影视、后面才夹带成人内容的站识别不到；纯图片/视频站（不返回苹果 CMS JSON）走不到这一步，仍要靠域名黑名单兜底。

### 多源合并与死源剔除

配了 `EXTRA_SOURCES` 就会把多个上游合起来，按 API 域名去重（主源优先），
并剔除探测判定为死源的站。探测判据分两级：

- **硬证据**（HTTP 4xx、返回 RSS 而非苹果 CMS JSON）→ 连续 2 次就剔除
- **软证据**（超时、连接失败、5xx、错误页 HTML）→ 只记录，<u>永不剔除</u>

这样能避免「探测端自己网络不通」把好源成片误杀。详见 [cloudflare/README.md](cloudflare/README.md)。

上游支持四种格式，`EXTRA_SOURCES` 里可以直接填 TVBox / OK影视 的订阅地址：

| 格式 | 样子 | 说明 |
|---|---|---|
| 裸采集站数组 | `[{"name","api",...}]` | ziyuanzu.com 的清单 |
| MoonTVPlus 明文 JSON | `{"cache_time":7200,"api_site":{...}}` | 本项目的输出 |
| Base58 订阅串 | 纯 base58 字符 | MoonTVPlus 订阅地址的内容 |
| TVBox / OK影视 配置 | `{"sites":[{...}],"spider":"..."}` | 只取 `api` 是 http(s) 的站；spider 源（`csp_xxx`）和 `?ac=xml` 的 XML 接口跳过 |
| TVBox 多仓 | `{"urls":[...]}` / `{"storeHouse":[...]}` | 展开第一层，最多 5 个子配置，单个失败不影响其它 |

TVBox 圈子的配置经常不是严格 JSON（BOM、`//` 注释、`/* */`、尾逗号），解析前会自动清洗，所以 `老刘备`、`聚玩` 这类带注释的配置也能直接吃。

### 一个源多个地址 + 轮转缓存

同一个订阅给了一堆镜像地址时，写成「名字=主地址|备用1|备用2」，主地址挂了自动换下一个：

```toml
EXTRA_SOURCES = "laoliubei=https://raw.liucn.cc/box/m.json|https://raw.githubusercontent.com/liu673cn/box/main/m.json,xiaoma=https://0.12yue.de5.net/tvbox/小马.json|https://szyyds.cn/tv/x.json"
```

- 地址顺序按**实测延迟**排的（快的在前），后面的当备用
- Workers 版把每个源的抓取结果缓存在 KV（`extra_pool`），每次 cron 只重抓 `EXTRA_REFRESH_PER_RUN`（默认 6）个最旧的，其余用缓存 —— 否则 17 个订阅 + 25 个探测必然超 50 subrequest
- 缓存 `EXTRA_TTL_HOURS`（默认 12）小时算过期；上次失败的源下一轮优先重试
- Python 版没有 subrequest 限制，每次全量抓

多仓展开的 5 个上限也是给 Workers 留余量：一次 cron 里已经有抓源、探测和若干 KV 读写，免费套餐单次只有 50 个 subrequest。

## 🔗 与 MoonTVPlus 配合使用

在 MoonTVPlus 的 `docker-compose.yml` 中添加环境变量：

```yaml
services:
  moontv-core:
    image: ghcr.io/mtvpls/moontvplus:latest
    environment:
      # ... 其他配置 ...
      CONFIG_SUBSCRIPTION_URL: https://mtv-source-converter.<你的子域>.workers.dev/config.json
```

或在 MoonTVPlus 管理面板 → 配置管理 → 订阅地址中直接填入：

```
https://mtv-source-converter.<你的子域>.workers.dev/config.json
```

## 📁 项目结构

```
mtv-source-converter/
├── # 方案 A：Cloudflare Workers（TypeScript，免费、无服务器）
├── cloudflare/
│   ├── src/
│   │   ├── index.ts        # Workers 入口（fetch + scheduled 两跳 + 冷启动兜底）
│   │   ├── converter.ts    # 转换模块（与 Python 版逻辑等价）
│   │   ├── fetcher.ts      # 抓取模块（fetch + 指数退避 + 错误分类）
│   │   ├── store.ts        # KV 存储模块（7 个 key，按需单 key 读）
│   │   └── base58.ts       # Base58（分块 BigInt 实现）
│   ├── wrangler.toml       # Workers 配置（KV + Cron）
│   ├── package.json        # npm 依赖
│   ├── tsconfig.json       # TypeScript 配置
│   └── README.md           # Workers 部署指南
│
├── # 方案 B：Docker / Python 部署
├── main.py              # 主程序入口（定时调度 + HTTP 服务）
├── fetcher.py           # 抓取模块（urllib 标准库）
├── converter.py         # 转换模块（采集站 → MoonTVPlus api_site）
├── server.py            # HTTP 订阅服务
├── config.py            # 配置常量（环境变量）
├── Dockerfile           # Docker 镜像构建
├── docker-compose.yml   # Docker Compose 部署
│
└── README.md
```

## 📦 技术栈

### 方案 A：Cloudflare Workers

- **TypeScript** — 类型安全，编译到 JavaScript
- **Cloudflare Workers** — 边缘计算，全球低延迟，免费额度 10 万请求/天
- **KV Storage** — 持久化存储配置数据（免费 10 万读/天）
- **Cron Triggers** — 定时抓取任务（每 2 小时，两跳）
- **fetch API** — 原生 HTTP 请求

### 方案 B：Docker / Python

- **Python 3.12** — 纯标准库，零第三方 pip 依赖
- **http.server** — 内置 HTTP 服务，无需 Flask/FastAPI
- **urllib.request** — HTTP 抓取，无需 requests
- **Docker** — 轻量容器化部署

## 🔍 一致性说明

两个版本的输出是**逐字节相同**的：

| 数据 | 字节数 | Base58 长度 |
|------|--------|-------------|
| 全部版 JSON → Base58 | 6269 B | 8562 字符 |
| 屏蔽版 JSON → Base58 | 4992 B | 6818 字符 |

对齐的细节：过滤词表、`make_key` 去重规则、JSON 序列化格式（紧凑、无空格、UTF-8 原文）、Base58 字母表（Bitcoin 标准）。

## 📄 License

[MIT](LICENSE)
