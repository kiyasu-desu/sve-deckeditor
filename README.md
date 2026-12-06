# SVE 卡组编辑器

《口袋影之诗》(Shadowverse: Evolve) 的网页版卡组编辑器。原 APP 的筛选与操作体验不佳，此项目复刻其组卡功能并做了针对性优化，导出的卡组码可直接在官方 APP 中导入使用。

## 功能

- **从首页进入组卡流程**：先选职业/主题与主战者，再进入卡池
- **官方职业图标**：从游戏资源包逆向出的 9 个职业/主题按钮
- **筛选**：关键词、费用（`1-`/`2`…`7`/`8+`）、类型、职业、稀有度、卡盒（PR 单独一盒）、兵种（含搜索）
- **组卡规则**：基础卡组 40–50 张（随从/护符/法术），进化卡组 0–10 张（进化卡）；每张卡最多 3 张
- **查看卡组**：主战者卡图 + 卡牌构成 + 费用曲线 + 平铺卡图预览
- **导出卡组码**：AES-CBC 加密，与官方 APP 完全兼容（已用真实卡组码逐字节验证）
- **导出卡组图片**：Canvas 合成 PNG 下载
- **卡组管理**：保存 / 暂存 / 我的卡组 / 删除
- **自动更新卡池**：每 6 小时检查官方正式服配表，校验旧卡兼容性后更新；首页显示卡池版本与更新时间

## 技术要点

纯静态站点，无后端依赖。

### 图片加载

游戏资源放在网易 CDN 上，返回的是 **「加密 tail 字符数 + 分隔符 `/a/a/` + 明文 base64 主体 + AES-ECB 加密的末尾 base64 字符」**：

```
152/a/a//9j/4AAQSkZJ...<明文 base64 主体>...<最后 152 个密文字符>
└len┘└───分隔符───┘                                 └──── AES-ECB 密文 ────┘
```

- **前端（`app.js` / `serve.mjs`）**：前端不携带配表密钥。`decodeGsfText()` 解析 `<c>/a/a/` 前缀并剥掉末尾 `c` 个密文字符，再对明文部分做 base64 解码，避免把密文当作图像流解出右下角彩色马赛克或非法 JPEG 标记；随后按字节格式补全尾部标记（JPEG 补 `FF D9` EOI 解决 Chrome 高度 `1041px` 等帧停留在未完成状态导致黑框的问题；PNG 经 `normalizePng()` 修复 `IDAT`/补 `IEND` 后在浏览器内无损画布转标准 JPEG），并写入 **Cache API**（`sve-img-v5`）。
- **网格缩略图（`scripts/build-card-thumbnails.py`）**：Pages 发布流程在 CI 传入 `SVE_TABLE_KEY` 时可直接在构建期用 AES-ECB-PKCS7 完整解密末尾字符，产出逐像素无损还原的 256px WebP 缩略图；无密钥本地运行则自动回退为剥离密文尾段。
- **IntersectionObserver / 虚拟窗口** 按需加载，**并发闸门**（6 路）避免连接被打满
- CDN 连续失败时自动回退到同源 `/img/` 代理（自建服务器时可用）
- 职业图标已用 PIL 重新编码为完整 PNG 随仓库发布。

### 卡组码算法

```js
CryptoJS.AES.encrypt(
  JSON.stringify({ 1: 卡池名, 2: 主战者shortId, 3: [基础卡shortId...], 4: [进化卡shortId...] }),
  CryptoJS.enc.Utf8.parse(KEY),
  { iv: CryptoJS.enc.Utf8.parse(IV), mode: CBC, padding: Pkcs7 }
).toString()
```

卡池名与 shortId 均取自游戏内置配表，因此生成的卡组码与官方 APP 双向兼容。

## 部署到 GitHub Pages

本项目是纯静态站点，可直接用 Pages 托管，无需任何后端。

**一键脚本**（推荐）：

```powershell
# 在本目录下执行，会依次：创建仓库 -> 推送 -> 启用 Pages
pwsh -File push.ps1
```

需要一个有 `repo` 权限的 Personal Access Token（https://github.com/settings/tokens ）。
也可以先用环境变量传入：`$env:GH_TOKEN='ghp_xxx'; pwsh -File push.ps1`

**手动方式**：

```bash
git remote add origin https://github.com/<你的用户名>/sve-deckeditor.git
git branch -M main
git push -u origin main
```

然后在仓库 **Settings → Pages** 里把 Source 设为 `Deploy from a branch`，分支选 `main`、目录选 `/ (root)`。

部署后地址为 `https://<你的用户名>.github.io/sve-deckeditor/`。

> 已内置 `.nojekyll` 跳过 Jekyll 处理；所有资源引用都是相对路径，
> 已用脚本 `scripts/test_subpath.mjs` 验证过子路径部署下不会 404。

### 自建服务器

若想用自己的服务器（首屏更快，图片走本地缓存）：

```bash
node serve.mjs          # 默认 8099，可用 PORT 环境变量修改
```

`serve.mjs` 除托管静态文件外，还提供 `/img/<md5>` 代理：从 CDN 取图、解码并落盘缓存。
前端会自动检测（本机环境优先走代理，CDN 连续失败时也会回退），因此同一份代码两种部署都能用。

卡池优先使用 256px 宽的 WebP 缩略图（`data/card-thumbs/v2/`）。Pages 发布流程会在传入 `SVE_TABLE_KEY` 时解密完整图片尾段并生成/缓存缩略图；长按放大和导出图片按需从 CDN 拉取原图并剥离末尾密文。本地可以先生成部分卡池用于验证（未设 `SVE_TABLE_KEY` 时自动按剥离密文模式生成）：

```bash
python -m pip install Pillow==12.3.0
python scripts/build-card-thumbnails.py --class-pool 巫师
node serve.mjs
```

移除 `--class-pool` 可生成全部卡池。缩略图和构建缓存留在本地，缺少缩略图的卡会按需回退到原图。

## 本地运行

需要一个静态服务器（直接双击 `index.html` 会因 `file://` 限制无法加载数据）：

```bash
node serve.mjs
# 打开 http://127.0.0.1:8099/
```

## 目录

```
index.html        页面结构
style.css         样式
app.js            全部逻辑（约 2000 行，无框架）
serve.mjs         本地静态服务器 + 图片代理（可选）
data/cards.json   卡表（本次更新至 BP20，共 6341 张）
data/pool-version.json  卡池来源、更新时间及内容摘要
icons/            职业/主题图标（9 张，已重新编码）
lib/crypto-js.js  卡组码加解密
scripts/          构建与校验脚本
```

## 数据来源

卡表、卡图、图标均来自《口袋影之诗》官方客户端资源包。

`data/cards.json` 由官方配表生成。仓库内提供 `scripts/update-cards.mjs`，配表解密参数通过环境变量或 GitHub Actions Secret `SVE_TABLE_KEY` 提供，不随源码公开。

自动更新的配置、失败保护、本地命令和审查后验收步骤见 [卡池自动更新文档](docs/card-pool-updates.md)。默认命令只检查，只有加 `--apply` 才写入文件；线上工作流仅在 main 执行更新和发布。

### 关于 `theme` 字段

卡表里每张联动主题卡都带一个预计算的 `theme` 字段（`uma`=赛马娘 / `imas`=灰姑娘女孩 / `pcr`=公主连结），
组卡时主题卡池按它判定，**不再只看卡盒号**。

只用盒号会漏卡，有两个原因：

- **PR 推广卡**的 `card_box_id` 是 `PR`，但它其实是某个主题盒的复刻。
  官方配表的 `card_id_jpn` 记录了原始出处，例如
  `PR-430SC` → `CP04-048SC`（公主连结），`PR-429SC` → `CP04-033SC`。
- **灰姑娘女孩**除了 `CP02` 补充包，还有 `CSD02a/b/c` 三个基本牌组盒（Cute / Cool / Passion）。

判定优先级：`box` 属于主题盒 → `card_id_jpn` 的盒属于主题盒 → `type`（兵种列）以主题名开头。
目前共 1219 张卡带主题归属（赛马娘 461 / 灰姑娘女孩 385 / 公主连结 373）。

```
scripts/deckcode.mjs           卡组码工具：解码 / 编码 / 往返校验
scripts/preflight.mjs          发布前总检（语法/结构/数据/图标/体积）
scripts/check_structure.mjs    检查 HTML/JS 元素引用一致性
scripts/test_subpath.mjs       验证 Pages 子路径部署不 404
scripts/scan_secrets.mjs       提交前凭据扫描
scripts/verify_icon_zlib.mjs   校验图标 PNG 数据完整性
scripts/verify_icons_full.mjs  校验图标可完整渲染
scripts/reencode_icons.py      把截断的 PNG 重新编码为完整 PNG
scripts/render_wizard_mock.py  离线渲染职业按钮预览
```

## 卡组码工具

```bash
# 解码为可读结构（含卡名）
node scripts/deckcode.mjs decode "<卡组码>"

# 编码
node scripts/deckcode.mjs encode '{"1":"赛马娘","2":881,"3":[941,941,941],"4":[]}'

# 往返校验
node scripts/deckcode.mjs selftest
```

本项目仅用于个人组卡便利，不包含任何游戏本体内容。

## 许可

仅供学习交流使用。
