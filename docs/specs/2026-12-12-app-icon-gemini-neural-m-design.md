# G1 Neural M 位图直出 App 图标 · 短设计

- 日期：2026-12-12
- 状态：已批准（负责人对本 inline 版回复「可以」）

## 意图

Momo Studio 采用 Gemini 图像生成设计的 Neural 'M' Core（暗色霓虹节点网络 M）作为 App 图标。位图直出，不再矢量化。

## 背景与取舍

前期在 `design/icon-concepts/` 做了四轮概念探索（手绘矢量 4 套、freeicon `lg_generate` 流程 2 套、抽象纯形 4 套），负责人最终在 Dock 试标中选定外部专业工具（Gemini）生成的 G1。矢量路线已试两版并否决：

1. 自动描摹不可行：freeicon 判定原图为照片级色彩熵（量化 254 色）拒收；强制描摹产出 234KB / 2862 色层的失真文件
2. 手工矢量重绘两版：拓扑逐点对齐后负责人仍评「形状完全不一样」，弃

**选定**：位图直出。**备选升级路**（本文不实施）：日后用 `generate_image` 以原图为参考重出 1024 母版，三件套重新派生。

## 落地物

母版：Gemini 概念板 `~/Downloads/Gemini_Generated_Image_jbslu8jbslu8jbsl.jpeg`（1344×756，左一 212px；本机留存），曾落 `design/icon-concepts/gemini/gemini-01.png`（228 裁切）派生——草稿场已于定稿后清理，重新派生可从 Downloads 原图重切

派生三件进 `electron/build/`：

| 文件 | 派生方式 | 分辨率说明 |
|---|---|---|
| `icon.icns` | 直拷 `design/icon-concepts/icns/gemini-01.icns`（16/32/64/128/256 全原生档） | 不造 512/1024 假档 |
| `icon.png` | sips 插值到 512×512 | electron-builder mac 兜底用（有 icns 时不走它） |
| `icon.ico` | python3 标准库现场打包 PNG-in-ICO（Vista+ 格式，256 单档） | Windows 要求 ≤256 ✓ |

## 已知限制

- 原生母版 228px：≥512 视图（Finder 超大图标等）由 256 档插值放大，发虚；mac/win 的 Dock、任务栏、安装包图标场景（≤256）全部原生质量。**linux target（AppImage/deb）消费 `icon.png` 的 512 插值档，不属原生质量**（当前未出货 linux）
- 仅暗色一张外观，无亮色变体
- dev 模式（`pnpm dev`）Dock 显示 Electron 默认图标；验收以打包产物为准
- macOS 26 会对旧式 icns 做系统级再处理（自动圆角蒙版等观感调整）；最终观感以负责人真机验收为准

## 不做

- TitleBar 界面内标识不动（仍是 Lucide Sparkles）
- 打包脚本零改动（`win.icon` 已指 `build/icon.ico`；mac 走 electron-builder 默认 `build/icon.icns`）

## 验收

1. `electron/build/` 三件存在且格式/尺寸正确
2. `node scripts/package-mac.mjs` 出包后，`.app/Contents/Resources/icon.icns` 与 `build/icon.icns` 哈希一致
3. 负责人安装/打开打包 App，Dock 图标 = G1
