# Flash Studio · 项目宣传落地页（`landing/`）

纯静态页面，面向开发者 / 想自建中转的人介绍开源项目。零构建、零 CDN，所有依赖（GSAP、ScrollTrigger、SplitText、DrawSVG、Lenis）已本地放在 `assets/vendor/`。

## 本地预览

```bash
cd landing && python3 -m http.server 5180
# 打开 http://127.0.0.1:5180
```

## 部署

- **GitHub Pages（已配好工作流）**：仓库 Settings → Pages → Source 选 `GitHub Actions`。之后每次推送改动了 `landing/` 的提交到 `main`，[`.github/workflows/landing-pages.yml`](../.github/workflows/landing-pages.yml) 会自动发布；也可以在 Actions 页手动运行。
- **任意静态托管 / 自定义域名**：直接上传整个 `landing/` 目录。

## 结构

| 路径 | 说明 |
| :--- | :--- |
| `index.html` | 页面结构，中英双语用 `.zh` / `.en` 同位渲染 |
| `assets/css/landing.css` | 暖纸 Token、版式与响应式 |
| `assets/js/landing.js` | 动效引擎：墨迹晕染标题、墨线路由模拟、横向纸轨、翻页 Deck、印章落款 |
| `assets/img/` | 生成插画（无字）与工作台截图 |

## 动效清单

| 名称 | 位置 | 实现 |
| :--- | :--- | :--- |
| 墨线路由（招牌） | 首屏右侧 | SVG 路径 + `getPointAtLength` 墨滴，周期性模拟 429 → 秒切与会话回流 |
| 墨迹晕染 | 所有大标题 | SplitText 逐字 `blur → clear` + 上浮，中文标点自动避头 |
| 横向纸轨 | 三种算力 | ScrollTrigger pin + containerAnimation 视差 |
| 翻页演示 | 四件事 | 粘性纸页 + 3D 翻页切换 Demo |
| 翻页 Deck | 工作台 | 固定滚动，截图逐页向上翻起 |
| 印章落款 | 收尾 CTA / 平账 / 验真 | 压扁回弹 + 墨圈扩散 |

所有动效在 `prefers-reduced-motion: reduce` 下自动降级为静态呈现。
