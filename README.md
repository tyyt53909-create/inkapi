<p align="center">
  <img src="./docs/assets/brand/readme-banner.jpg" alt="Flash Studio — 把散落的算力，汇成一条墨线" width="100%" />
</p>

<p align="center">
  <b>开源 AI 模型聚合网关</b> · 订阅转发、自部署模型、官方 API —— 统一成一个 OpenAI / Anthropic / Gemini 兼容入口<br />
  <sub>Open-source AI model gateway: subscriptions, self-hosted models and official APIs behind one endpoint.</sub>
</p>

<p align="center">
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/core-Apache--2.0-8a682d?style=flat-square" /></a>
  <a href="./LICENSE.FSL"><img alt="Marketplace" src="https://img.shields.io/badge/market-FSL--1.1-a8453c?style=flat-square" /></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2022.13-262421?style=flat-square" />
  <img alt="SQLite" src="https://img.shields.io/badge/storage-node%3Asqlite-4f7a58?style=flat-square" />
  <img alt="Version" src="https://img.shields.io/badge/version-1.0.0-5f7a96?style=flat-square" />
</p>

<p align="center">
  <a href="#30-秒跑起来">快速开始</a> ·
  <a href="./landing/">项目主页</a> ·
  <a href="./docs/guides/用户上手指南.md">用户指南</a> ·
  <a href="./docs/guides/运营手册.md">运营手册</a> ·
  <a href="./docs/reference/特性详解.md">特性详解</a>
</p>

---

<table>
<tr>
<td width="52%" valign="middle">

### 它解决什么问题

你手上可能同时有 **包月订阅**、**一台闲置显卡** 和 **几把官方 Key**，每个工具都要单独配置，额度用不完、限流时只能干等。

Flash Studio 把它们放进同一个池子：

- **先用包月，再用自己的，最后按量** —— 按 Tier 自动排队
- **撞限流秒切** —— 429 / 5xx / 首字超时，在第一个字吐出前换线路
- **保住 50 倍缓存** —— 同一会话始终钉在同一个健康上游
- **每一分钱都记得清** —— 6 位精度复式账本，扣费、成本、毛利永远零和

</td>
<td width="48%" valign="middle">
<img src="./docs/assets/brand/router.gif" alt="请求经 Flash Studio 路由到多个上游，撞到 429 自动改道" width="100%" />
</td>
</tr>
</table>

## 一套纸面，两种身份

站长和用户各有自己的工作台，全部内嵌在同一个进程里，不需要另起前端。

<table>
<tr>
<td width="50%"><img src="./landing/assets/img/shot-operator.jpg" alt="运营控制台" /><p align="center"><sub><b>运营控制台</b> · 渠道池、营收、缓存省钱实绩</sub></p></td>
<td width="50%"><img src="./landing/assets/img/shot-user.jpg" alt="个人工作台" /><p align="center"><sub><b>个人工作台</b> · 余额、子 Key、一键接入</sub></p></td>
</tr>
<tr>
<td width="50%"><img src="./landing/assets/img/shot-models.jpg" alt="模型与试玩" /><p align="center"><sub><b>模型与试玩</b> · 单价目录、Arena 对比、多模态</sub></p></td>
<td width="50%"><img src="./landing/assets/img/shot-verify.jpg" alt="验货与信誉" /><p align="center"><sub><b>验货与信誉</b> · 指纹抽检、信誉路由权重</sub></p></td>
</tr>
</table>

## 核心能力

| 能力 | 一句话 |
| :--- | :--- |
| **全协议互转** | OpenAI Chat / Responses、Anthropic Messages、Gemini `/v1beta` 双向流式互转，外加 Embeddings / Rerank / 文生图 / TTS / ASR |
| **图片任务网关** | 支持同步和异步文生图、图像编辑，异步任务可查询进度、取消和取件，按交付结果结算 |
| **会话粘性路由** | 按会话头或前缀指纹钉住上游，Claude Code 这类多轮 Agent 稳定命中缓存 |
| **秒切与自适应** | 渠道独立并发上限、P95 慢渠道自动降权、限流冷却后无感回流 |
| **自部署一等公民** | vLLM / SGLang / Ollama / llama.cpp 引擎识别，读 KV 占用做 AIMD 自适应并发 |
| **复式积分账本** | 整数微元记账、本地 BPE 复核 Token 防虚报、月封顶与日环比告警 |
| **防掺水验真** | 内置 ModelDial 指纹抽检（17 系列 · 82 型号），揪出以小充大的上游 |
| **子 Key 治理** | 模型 / IP 白名单、模型别名、协议 scope、无感轮换、TOTP 两步登录 |
| **一条命令接入** | Claude Code / Codex / OpenCode / Gemini CLI / Aider / Goose，自动备份并可一键回滚 |

> 完整的特性说明与版本沿革见 **[docs/reference/特性详解.md](./docs/reference/特性详解.md)**。

## 30 秒跑起来

需要 Node.js `>= 22.13`（推荐 24 / 26）。没有 Redis，没有 Postgres，整库就是一个 SQLite 文件。

```bash
npm install && npm --prefix web install
npm run build
npm start            # → http://127.0.0.1:3456/app
```

<details>
<summary><b>Docker Compose（任意云服务器）</b></summary>

```bash
cp .env.example .env   # 服务器部署务必设置 FLASH_STUDIO_ADMIN_PASSWORD
docker compose up -d --build
```

前面挂 Nginx / Caddy 时请关闭响应缓冲以保持流式输出，参考 [`deploy/gcp/Caddyfile`](./deploy/gcp/Caddyfile)。

</details>

<details>
<summary><b>Google Cloud 香港一键生产部署</b></summary>

内置幂等部署套件 [deploy/gcp/](./deploy/gcp/README.md) 与零术语中文手册 **[《上线部署指南》](./docs/deploy/上线部署指南.md)**：Caddy 自动 HTTPS 零缓冲反代、每日快照 + 每晚 SQLite 在线备份到 GCS、预算告警与 Uptime 拨测，可选按需启停的 Spot L4 自部署算力节点。

</details>

<details>
<summary><b>本地开发（前后端热重载）</b></summary>

```bash
npm run dev      # 终端 1：后端热重载
npm run dev:web  # 终端 2：前端 http://127.0.0.1:5173（代理 /api 与 /v1 到 3456）
```

</details>

### 接入你的工具

在工作台签发子 Key 后，一行命令完成备份、合并配置与连通性检测：

```bash
curl -fsSL 'http://127.0.0.1:3456/setup/claude-code' | FLASH_KEY='fs-sk-...' sh
```

同样支持 `/setup/codex`、`/setup/opencode`、`/setup/gemini-cli`、`/setup/aider`、`/setup/goose`；`/setup/:client/rollback` 一键还原。

> **登录说明**：未设置管理密码时，仅允许 `127.0.0.1` 免密以 `admin` 进入控制台；设置 `FLASH_STUDIO_ADMIN_PASSWORD` 后支持多账号、邀请码注册与邮箱找回密码。

## 拿去开站

Flash Studio 自带一张**白标销售落地页**（`site/`，网关根路径 `/`）：在控制台「网关设置 → 站点品牌」改站点名、Logo、主色和文案即可换成你的品牌（带实时预览，[`site/brand.config.js`](./site/brand.config.js) 作为兜底），套餐、价格、模型与实时状态全部从后台自动读取。

另有一张面向开发者的**项目宣传页**（[`landing/`](./landing/)），纯静态，可直接部署到 GitHub Pages。

## 常用命令

```bash
npm run typecheck    # 前后端类型检查
npm test             # 单测 + 多上游 Mock 端到端测试
npm run backup       # SQLite 一致性快照，有暂存或已发布的媒体时自动备份媒体文件
npm run backup -- --include-media  # 即使没有活跃引用也备份媒体目录
npm run restore -- --from "$BACKUP_PATH" --db ./backups/restore-drill/flash-studio.db --verify-sha256  # 恢复到独立目录
```

恢复演练前，将 `BACKUP_PATH` 设为备份命令输出的数据库文件路径。请一并保留同名校验文件、元数据和媒体目录，原加密密钥须单独保管。

## 文档

| 文档 | 适合谁 |
| :--- | :--- |
| [用户上手指南](./docs/guides/用户上手指南.md) | 买家：注册、签发 Key、接入工具 |
| [运营手册](./docs/guides/运营手册.md) | 站长：渠道池、定价、公告、备份 |
| [媒体网关调用指南](./docs/guides/媒体网关调用指南.md) | 开发者接入图片生成、编辑和异步取件 |
| [媒体网关值班运维手册](./docs/guides/媒体网关值班运维手册.md) | 运维人员核对冻结、处理异常与演练恢复 |
| [商家手册](./docs/guides/商家手册.md) | 算力供给方：入驻、上架、结算 |
| [支付与提现接入指南](./docs/guides/支付与提现接入指南.md) | 站长：支付通道与提现审批 |
| [上线部署指南](./docs/deploy/上线部署指南.md) | 运维：生产部署与灾备 |
| [特性详解](./docs/reference/特性详解.md) | 想了解全部细节的人 |

## 安全边界

- **上游密钥零外泄**：渠道密钥 AES-256-GCM 静态加密，用户 `fs-sk-*` 只用于网关鉴权，永不转发给上游；全仓静态门禁测试持续拦截把密钥写入日志或响应的改动。
- **可插拔内容合规**：统一 `ModerationPipeline`，默认关闭、热路径零开销；命中记录只写脱敏类别，不落盘原文。
- **透明网关定位**：默认透传提示词与工具调用，不改写语义；Prompt Injection 与越权工具调用的防护属于下游模型与上层应用，建议配合子 Key scope、IP 白名单与隐私脱敏做纵深防御。

## 许可

采用演进式 Open-Core 双层许可，版权归 **Flash Studio Contributors**：

- **网关底座 · [Apache-2.0](./LICENSE)** —— 协议互转、粘性路由、自部署遥测、单组织钱包 / 子 Key、部署套件，个人与企业永久免费商用。
- **多商家市场模块 · [FSL-1.1-Apache-2.0](./LICENSE.FSL)** —— 内部自用、研发与审计免费，仅禁止直接运营竞争性的多商家算力交易平台；每个版本满 **2 年**自动转为 Apache-2.0。

署名与商标规范见 [NOTICE](./NOTICE) 与 [TRADEMARK.md](./TRADEMARK.md)。
