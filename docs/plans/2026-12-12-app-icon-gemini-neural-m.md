# Neural M 应用图标（位图直出）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `design/icon-concepts/gemini/gemini-01.png` 派生为 `electron/build/` 三件套，打包后的 App 图标 = G1 Neural M。

**Architecture:** 纯资产替换，零代码/脚本改动：icns 直拷（16–256 原生档，不造假档）；icon.png 插值 512；icon.ico 由 python3 标准库现场打包 PNG-in-ICO（Vista+ 格式 256 单档，与旧占位 ico 同构）。

**Tech Stack:** sips / iconutil（已生成的 icns 直拷）/ python3 标准库 / `node scripts/package-mac.mjs`

**Spec:** `docs/specs/2026-12-12-app-icon-gemini-neural-m-design.md`

## Global Constraints

- 原生母版仅 228px：icns 只含 16/32/64/128/256 档，不造 512/1024 假档
- 打包脚本与 electron-builder 配置零改动（`win.icon` = `build/icon.ico` 已存在；mac 默认 `build/icon.icns`）
- TitleBar 不动；不做亮色变体
- 文档中文；Conventional Commits；版本号不动（版本号纪律）

### Task 1: 派生三件套进 electron/build/

**Files:**
- Modify: `electron/build/icon.png`（旧占位 512 蓝/青方块被替换）
- Modify: `electron/build/icon.ico`（旧占位 688B 被替换）
- Create: `electron/build/icon.icns`（新增——此前 mac 无 icns，走 png 兜底）

**Interfaces:**
- Consumes: `design/icon-concepts/gemini/gemini-01.png`（228 母版）、`design/icon-concepts/icns/gemini-01.icns`
- Produces: `electron/build/icon.{png,ico,icns}`——Task 2 打包消费

- [ ] **Step 1: icon.png 插值 512**

```bash
sips -s format png -z 512 512 design/icon-concepts/gemini/gemini-01.png --out electron/build/icon.png
```

- [ ] **Step 2: 验证 icon.png**

Run: `sips -g pixelWidth -g pixelHeight electron/build/icon.png`
Expected: 512 / 512，格式 png

- [ ] **Step 3: icon.icns 直拷**

```bash
cp design/icon-concepts/icns/gemini-01.icns electron/build/icon.icns
```

- [ ] **Step 4: 验证 icns**

Run: `file electron/build/icon.icns`
Expected: "Mac OS X icon" 字样

- [ ] **Step 5: icon.ico 打包（PNG-in-ICO 256 单档）**

```bash
python3 - <<'PY'
import struct
png = open('design/icon-concepts/iconsets/gemini-01.iconset/icon_256x256.png','rb').read()
ico = struct.pack('<HHH', 0, 1, 1) + struct.pack('<BBBBHHII', 0, 0, 0, 0, 1, 32, len(png), 22) + png
open('electron/build/icon.ico','wb').write(ico)
PY
```

- [ ] **Step 6: 验证 ico**

Run: `file electron/build/icon.ico && sips -g pixelWidth electron/build/icon.ico`
Expected: "MS Windows icon resource"；pixelWidth 256

### Task 2: 打包验证

**Files:**
- Read/Verify: `electron/dist-installers/*.app/Contents/Resources/icon.icns`

- [ ] **Step 1: 确认 electron/dist 存在**

Run: `ls electron/dist`
Expected: 目录非空；为空则先 `npx pnpm@9.0.0 build` 再继续

- [ ] **Step 2: 打包**

```bash
cd electron && node scripts/package-mac.mjs --no-build
```

Expected: 5 道门禁全过，产物在 `dist-installers/`

- [ ] **Step 3: 验证图标进包**

Run: `shasum -a 256 electron/build/icon.icns electron/dist-installers/*.app/Contents/Resources/icon.icns`
Expected: 两行哈希一致

- [ ] **Step 4: 负责人真机确认**

负责人打开打包 App，Dock 图标 = G1（机器验收到此为止，最终以负责人肉眼看 Dock 为准）

### Task 3: 提交（分支经负责人确认后）

- [ ] **Step 1: 核对分支**——`git branch --show-current`；若在 main，先问负责人是否直接提
- [ ] **Step 2:** `git add electron/build/icon.png electron/build/icon.ico electron/build/icon.icns docs/specs/2026-12-12-app-icon-gemini-neural-m-design.md docs/plans/2026-12-12-app-icon-gemini-neural-m.md`
- [ ] **Step 3:** `git commit -m "feat: 应用图标换用 Neural M 位图直出"`（版本号不动；`design/` 草稿场是否入库由负责人定）
