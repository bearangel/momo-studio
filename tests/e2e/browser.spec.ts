// tests/e2e/browser.spec.ts
//
// v2.7 McpBrowser e2e：真实构建应用全链路（启动 → workspace → 侧栏 → 地址栏导航 →
// user 态点击 → popup 收编 → 下载拦截 → overlay 接管 → resize bounds 同步）。
//
// 运行（同 smoke/theme spec，需先 build 双 workspace；容器内 xvfb + electron-rebuild ABI）：
//   npx pnpm@9.0.0 build && cd electron && npx electron-rebuild -f -w better-sqlite3
//   xvfb-run -a npx pnpm@9.0.0 e2e tests/e2e/browser.spec.ts
//
// 输入合成方式（容器降级，诚实标注）：
//   Playwright 的 Page 输入走 CDP 到主窗口 renderer，不会命中叠加的原生
//   WebContentsView（浏览器视图 / overlay 是独立 native widget）。因此页内点击经
//   主进程 webContents.sendInputEvent 驱动——这是 Electron 输入管线中 OS hit-testing
//   之后的同一入口（与真实鼠标事件此后同路径：Chromium 合成 click → 页面 listener）。
//   未覆盖面 = OS 层「哪个子视图在栈顶」的命中判定；该层由状态断言替代覆盖：
//   agent 态 overlay 视图存在于 contentView 子视图栈且 bounds 与浏览器视图一致、
//   user 态摘除。真实鼠标 → overlay 栈顶命中的物理链路留 macOS 主机验收。
//
// notice 断言面：download-blocked 通知当前无 UI 消费方（信任卡只吃 trust-request），
// 经 renderer 侧 window.api.browser.onBrowserNotice 订阅捕获——完整走 main 推送 →
// IPC → preload → renderer 回调的真实链路，比 UI 文案断言更接近契约。
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pinWindowGeometry } from './pin-geometry';

const ELECTRON_APP_DIR = path.join(__dirname, '..', '..', 'electron');

const tmpUserData = path.join(os.tmpdir(), `momo-browser-e2e-${Date.now()}-${process.pid}`);
const tmpWsDir = path.join(os.tmpdir(), `momo-browser-e2e-ws-${Date.now()}-${process.pid}`);

/** fixture 页标题（tabs 栏断言键） */
const FIXTURE_TITLE = 'E2E Browser Fixture';
const BLANK_TITLE = 'E2E Blank Target';

const FIXTURE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${FIXTURE_TITLE}</title></head>
<body style="margin:0">
  <button id="counter" style="position:absolute;left:20px;top:20px;width:200px;height:60px">计数</button>
  <a id="blank-link" href="/blank.html" target="_blank" style="position:absolute;left:20px;top:100px;width:200px;height:40px">新窗口链接</a>
  <a id="download-link" href="/file.bin" download style="position:absolute;left:20px;top:160px;width:200px;height:40px">下载链接</a>
  <script>
    window.__count = 0;
    document.getElementById('counter').addEventListener('click', function () {
      window.__count += 1;
      document.getElementById('counter').textContent = '计数 ' + window.__count;
    });
  </script>
</body>
</html>`;

const BLANK_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${BLANK_TITLE}</title></head>
<body><p>blank target page</p></body>
</html>`;

/**
 * 三个交互目标按元素 id 实时取点击点：先 scrollIntoView 再读 rect 中心。
 * 不再用固定坐标——1024×677 下右侧 Dock 收成底部抽屉，浏览器视图只有 ~147px
 * 高，fixture 里 y=160 起的下载链接落在视图可视区之外，固定点点击不会命中
 * 页面元素（will-download 不触发 → notice 永远等不到）。大屏下 scrollIntoView
 * 是 no-op，点击点与元素原位一致。
 */
function fixturePoint(
  app: ElectronApplication,
  elementId: string,
): Promise<{ x: number; y: number }> {
  return evalInFixturePage<{ x: number; y: number }>(
    app,
    `(() => {
      const el = document.getElementById(${JSON.stringify(elementId)});
      if (!el) throw new Error('fixture 元素不存在: ' + ${JSON.stringify(elementId)});
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`,
  );
}

let server: http.Server | null = null;
let baseUrl = '';

test.beforeAll(() => {
  fs.mkdirSync(tmpUserData, { recursive: true });
  fs.mkdirSync(tmpWsDir, { recursive: true });
});

test.afterAll(() => {
  if (server) {
    server.close();
    server = null;
  }
  fs.rmSync(tmpUserData, { recursive: true, force: true });
  fs.rmSync(tmpWsDir, { recursive: true, force: true });
});

/** 起本地静态 server（同进程 http.createServer，端口 0 由内核分配） */
function startFixtureServer(): Promise<string> {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/' || url.startsWith('/?')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(FIXTURE_HTML);
      } else if (url === '/blank.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(BLANK_HTML);
      } else if (url === '/file.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="file.bin"',
        });
        res.end(Buffer.from('momo-e2e-download'));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server?.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

// ---------------------------------------------------------------------------
// 主进程侧探针（app.evaluate——真实 BrowserManager 不可从主进程全局触达，断言走
//Electron 对象面：contentView 子视图栈 + webContents 全集）
// ---------------------------------------------------------------------------

/** contentView 子视图清单（url + bounds）——overlay 存在性 / bounds 同步断言面 */
function viewChildren(app: ElectronApplication): Promise<
  Array<{ url: string; x: number; y: number; width: number; height: number }>
> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    if (!win) throw new Error('主窗口不存在');
    const children = win.contentView.children as unknown as Array<{
      webContents?: { getURL(): string };
      getBounds(): { x: number; y: number; width: number; height: number };
    }>;
    return children.map((c) => ({
      url: c.webContents?.getURL() ?? '',
      ...c.getBounds(),
    }));
  });
}

/** fixture 页精确 URL（startsWith 匹配会误中 /blank.html 收编 tab——工具函数一律精确匹配） */
function fixtureUrl(): string {
  return `${baseUrl}/`;
}

/** 在 fixture 页 webContents 内执行脚本（按精确 URL 从 getAllWebContents 定位） */
function evalInFixturePage<T>(app: ElectronApplication, code: string): Promise<T> {
  return app.evaluate(({ webContents }, { url, script }) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
    if (!wc) throw new Error(`未找到 fixture 页 webContents（${url}）`);
    return wc.executeJavaScript(script) as Promise<T>;
  }, { url: fixtureUrl(), script: code });
}

/** 主进程 sendInputEvent 点击 fixture 页指定坐标（容器输入合成方式，见文件头） */
function clickFixtureAt(
  app: ElectronApplication,
  point: { x: number; y: number },
): Promise<void> {
  return app.evaluate(({ webContents }, { url, x, y }) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
    if (!wc) throw new Error(`未找到 fixture 页 webContents（${url}）`);
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }, { url: fixtureUrl(), x: point.x, y: point.y });
}

test('v2.7 浏览器全链路：导航→user 态点击→popup 收编→下载拦截→overlay 接管→resize', async () => {
  test.setTimeout(180000);
  baseUrl = await startFixtureServer();

  const app = await electron.launch({
    // --user-data-dir 隔离 Chromium profile（浏览器 partition 存储/leveldb 所在），
    // 对齐 theme.spec 先例——AP_USER_DATA_DIR 只路由应用级路径（state.db / logs）。
    args: [ELECTRON_APP_DIR, '--no-sandbox', `--user-data-dir=${tmpUserData}`],
    env: { ...process.env, AP_USER_DATA_DIR: tmpUserData },
    colorScheme: 'dark',
    timeout: 30000,
  });

  app.process().once('exit', (code) => {
    if (code !== 0) {
      throw new Error(`Electron main process exited with code ${code}`);
    }
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    // 钉几何（可选）：E2E_PIN_GEOMETRY=1024x677 时复现 CI runner 视口，见 pin-geometry.ts
    await pinWindowGeometry(app);

    // ---- 1. 首启空态：跳过引导向导 → 创建 workspace → 激活（im 视图带浏览器侧栏） ----
    await win.getByRole('button', { name: '跳过引导' }).click({ timeout: 15000 });
    await win.getByLabel('名称').fill('E2E 浏览器');
    await win.getByPlaceholder('选择或输入目录路径').fill(tmpWsDir);
    await win.getByRole('button', { name: '创建', exact: true }).click();

    const sidebar = win.getByTestId('browser-sidebar');
    await expect(sidebar).toBeVisible({ timeout: 20000 });
    // 先等主区就绪（IM 空态）
    await expect(win.getByText('未选择会话')).toBeVisible({ timeout: 15000 });

    // ---- 1b. 会话建立（v2.x 链路，composer-context.spec 同款 fixture 种子 + 快速会话）：
    // 浏览器侧栏可见性按会话存储（isVisible(sessionId)，sessionId=null 恒 false）——
    // 必须先建立会话，浏览器 tab 的 chrome（地址栏 / tab 条）才渲染 ----
    await win.evaluate(async () => {
      const w = window as unknown as {
        api: {
          workspace: { list(): Promise<Array<{ id: string }>> };
          agent: {
            createCustom(input: {
              name: string; slug: string; description: string; systemPrompt: string;
              scope: 'global'; modelProviderId: string; modelName: string;
            }): Promise<{ id: string }>;
            assign(workspaceId: string, defId: string, agentUserId: string): Promise<{ instanceId: string }>;
            stop(instanceId: string): Promise<{ ok: boolean }>;
          };
        };
      };
      const ws = (await w.api.workspace.list())[0];
      if (!ws) throw new Error('workspace 列表为空');
      const def = await w.api.agent.createCustom({
        name: 'E2E 浏览助手', slug: 'e2e-browser-helper', description: 'browser e2e fixture',
        systemPrompt: '你是 e2e 测试助手', scope: 'global',
        modelProviderId: 'e2e-fixture-provider', modelName: 'e2e-fixture-model',
      });
      const member = await w.api.agent.assign(ws.id, def.id, '@e2e-browser-helper');
      await w.api.agent.stop(member.instanceId);
    });
    await win.getByLabel('快速会话').click();
    const picker = win.getByRole('dialog');
    const radio = picker.getByRole('radio');
    await expect(radio).toHaveCount(1, { timeout: 10000 });
    await radio.first().click();
    await picker.getByRole('button', { name: '设为默认并继续' }).click();
    await expect(win.getByRole('textbox', { name: '消息输入框' })).toBeEnabled({ timeout: 15000 });

    // 会话建立后浏览器 chrome 才可展开。UX rev2 ④ 起独立浏览器侧栏并入右侧 Dock
    // （「浏览器 | 运行」tab 条）：tab=browser 即用户要看浏览器，per-session visible
    // 由 RightDock 订阅式补置拉回 true——旧「竖条展开钮」是独立侧栏时代语义，已不可达
    //（BrowserSidebar 的 !visible 分支只剩异常残留自愈）。此处按当前界面点浏览器 tab
    //（未选中时切换，已选中 no-op），判据仍是地址栏与空态占位区可见。
    const dockBrowserTab = win.getByTestId('dock-tab-browser');
    await dockBrowserTab.click({ timeout: 15000 });
    await expect(dockBrowserTab).toHaveAttribute('aria-selected', 'true');
    await expect(win.getByLabel('地址栏')).toBeVisible({ timeout: 15000 });
    // 侧栏空态：无 tab 时占位区显示引导文案
    await expect(win.getByText('浏览器待命')).toBeVisible();

    // ---- 2. 地址栏导航（第二接管入口：userNavigate 隐式接管） ----
    const addressBar = win.getByLabel('地址栏');
    await addressBar.fill(baseUrl);
    await addressBar.press('Enter');

    // tab 断言收窄到侧栏作用域——TitleBar 的 workspace tab 同为 role=tab（G 陷阱）
    await expect(sidebar.getByRole('tab', { name: FIXTURE_TITLE })).toBeVisible({
      timeout: 20000,
    });
    // userNavigate 隐式接管：user 态徽标可见
    await expect(win.getByText('用户接管中')).toBeVisible();

    // ---- 3. user 态点击计数按钮（overlay 摘除后输入直达页面） ----
    await expect
      .poll(async () => evalInFixturePage<number>(app, 'window.__count'))
      .toBe(0);
    await clickFixtureAt(app, await fixturePoint(app, 'counter'));
    await expect
      .poll(async () => evalInFixturePage<number>(app, 'window.__count'), { timeout: 10000 })
      .toBe(1);

    // ---- 4. target=_blank → 收编新 tab 且无新 OS 窗口（C6） ----
    // OS 窗口计数走主进程 BrowserWindow.getAllWindows——Playwright app.windows() 基于
    // CDP targets，会把 WebContentsView 的 webContents 一并计入（非 OS 窗口语义）
    const osWindowsBefore = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length,
    );
    await clickFixtureAt(app, await fixturePoint(app, 'blank-link'));
    await expect(sidebar.getByRole('tab', { name: BLANK_TITLE })).toBeVisible({
      timeout: 20000,
    });
    await expect(sidebar.getByRole('tab')).toHaveCount(2);
    const osWindowsAfter = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length,
    );
    expect(osWindowsAfter, 'popup 不产生新 OS 窗口').toBe(osWindowsBefore);

    // 切回 fixture tab（user 态 tabs 放行——G4 调用方甄别）
    await sidebar.getByRole('tab', { name: FIXTURE_TITLE }).click();
    await expect
      .poll(async () => evalInFixturePage<string>(app, 'document.visibilityState'))
      .toBe('visible');

    // ---- 5. 下载链接 → notice 拦截（will-download preventDefault → 推送） ----
    // download-blocked 无 UI 消费方——经 renderer 侧订阅捕获。两段式防竞态：
    // ipcRenderer.on 不回溯，若点击先于订阅注册到达，通知即丢失（实测偶发）——
    // 先 await 订阅安装确认，再点击，最后取页内暂存的 Promise 结果
    await win.evaluate(() => {
      const w = window as unknown as {
        __e2eNotice?: Promise<{ kind: string; text: string }>;
        api: {
          browser: {
            onBrowserNotice: (cb: (n: { kind: string; text: string }) => void) => () => void;
          };
        };
      };
      w.__e2eNotice = new Promise((resolve) => {
        const unsub = w.api.browser.onBrowserNotice((n) => {
          unsub();
          resolve(n);
        });
      });
    });
    await clickFixtureAt(app, await fixturePoint(app, 'download-link'));
    // 页内 Promise 加超时兜底：没有 race 时点击没命中会挂到整条用例超时（180s），
    // 失败现场只剩「Test timeout exceeded」——15s 内没收到通知就当场报出来
    const notice = await win.evaluate(
      () =>
        Promise.race([
          (window as unknown as { __e2eNotice: Promise<{ kind: string; text: string }> })
            .__e2eNotice,
          new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('15s 内未收到 download-blocked 通知')), 15000);
          }),
        ]),
    );
    expect(notice.kind).toBe('download-blocked');
    expect(notice.text).toContain('下载已拦截');

    // ---- 6. overlay 页内点击接管（DoD 17——状态断言层，见文件头降级说明） ----
    // 释放 → agent 态 → overlay 视图挂栈顶（about:blank 子视图）且 bounds 与浏览器视图一致
    await win.getByRole('button', { name: '释放' }).click();
    await expect(win.getByText('用户接管中')).toBeHidden();

    await expect
      .poll(async () => (await viewChildren(app)).filter((c) => c.url === 'about:blank').length)
      .toBe(1);
    const agentChildren = await viewChildren(app);
    const tabChild = agentChildren.find((c) => c.url === fixtureUrl());
    const overlayChild = agentChildren.find((c) => c.url === 'about:blank');
    expect(tabChild, '浏览器视图在栈中').toBeDefined();
    expect(overlayChild, 'agent 态 overlay 视图在栈中').toBeDefined();
    expect(overlayChild?.width).toBe(tabChild?.width);
    expect(overlayChild?.height).toBe(tabChild?.height);

    // overlay 命中：sendInputEvent 到 overlay 视图 → preload 桥 → userTakeover → overlay 摘除
    await app.evaluate(async ({ BrowserWindow }, { prefix }) => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (!win) throw new Error('主窗口不存在');
      const children = win.contentView.children as unknown as Array<{
        webContents?: {
          getURL(): string;
          executeJavaScript(code: string): Promise<unknown>;
          sendInputEvent(event: { type: string; x: number; y: number; button: string; clickCount: number }): void;
        };
        getBounds(): { width: number; height: number };
      }>;
      const overlay = children.find((c) => c.webContents?.getURL() === 'about:blank');
      if (!overlay?.webContents) throw new Error('overlay 视图不存在');
      // 等 preload 注入完成（momoOverlay 暴露后命中链路才成立）
      const deadline = Date.now() + 8000;
      for (;;) {
        const kind = await overlay.webContents.executeJavaScript('typeof window.momoOverlay');
        if (kind === 'object') break;
        if (Date.now() > deadline) throw new Error('overlay preload 注入超时');
        await new Promise((r) => setTimeout(r, 100));
      }
      const b = overlay.getBounds();
      overlay.webContents.sendInputEvent({
        type: 'mouseDown',
        x: Math.floor(b.width / 2),
        y: Math.floor(b.height / 2),
        button: 'left',
        clickCount: 1,
      });
      overlay.webContents.sendInputEvent({
        type: 'mouseUp',
        x: Math.floor(b.width / 2),
        y: Math.floor(b.height / 2),
        button: 'left',
        clickCount: 1,
      });
      void prefix;
    }, { prefix: baseUrl });

    // 命中 → user 态徽标回归 + overlay 摘除（user 态整视图移出挂载树）
    await expect(win.getByText('用户接管中')).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () => (await viewChildren(app)).filter((c) => c.url === 'about:blank').length)
      .toBe(0);

    // ---- 7. 主窗口 resize → 浏览器视图 bounds 同步（占位区上报 → setBounds） ----
    // 侧栏是固定 380px 右列：窗口变宽只影响 chat 列，浏览器视图宽度恒定、随窗口
    // 变化的是高度。方向选择（M3.0 T6 几何适配）：原「先 1100×700 再增高 240」
    // 在 CI 双重翻车——(a) 增高被 AppKit visible-frame 钳制（workarea 上限 677，
    // 677 起步 +240 请求无效 → ResizeObserver 不触发 → view bounds 不动，run
    // 40676120418 实锤）；(b) 基准捕获竞态：钉几何本地实测暴露原收敛窗 (400,620)
    // 同时匹配前置几何与目标布局（且窗口 chrome 偏移实测 183 而非假设的 130，
    // 绝对收敛窗不可移植）。
    //
    // 现编舞（稳定性收敛，偏移无关）：规范化 1100×600（minHeight 下限，CI 也有
    // 677-600=77px 真实变化余量）→ 定基准 1100×700（CI 钳 677；本机 700）→
    // 收缩 1100×600。每阶段等「视图高相对上一阶段发生变化且稳定 600ms」——
    // 不依赖任何绝对像素（chrome 偏移、标题栏、字体渲染跨机差异全部免疫），
    // 多级过渡（unmaximize 还原态 → 目标态）也被稳定性条件自然滤过。
    const initial = await app.evaluate(async ({ BrowserWindow }, { url }) => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (!win) throw new Error('主窗口不存在');
      const deadline = Date.now() + 8000;
      const children = win.contentView.children as unknown as Array<{
        webContents?: { getURL(): string };
        getBounds(): { x: number; y: number; width: number; height: number };
      }>;
      const heightOf = () => {
        const t = children.find((c) => c.webContents?.getURL() === url);
        return t ? t.getBounds().height : null;
      };
      // 超时诊断：打印窗口实际 bounds 与全部子视图（错误路径必须可读）
      const diag = () =>
        JSON.stringify({
          window: win.getContentBounds(),
          views: children.map((c) => ({ url: c.webContents?.getURL() ?? '', ...c.getBounds() })),
        });
      // 等视图高「不等于 from 且连续 600ms 不变」——过渡报告链（还原态→目标态）
      // 中途值不会满足稳定性，收敛必为最终布局
      const waitSettled = async (from: number | null, minShift: number, what: string) => {
        let last: number | null = null;
        let stableSince = 0;
        for (;;) {
          const h = heightOf();
          if (h !== null && h !== last) {
            last = h;
            stableSince = Date.now();
          }
          if (
            h !== null &&
            last !== null &&
            h === last &&
            Date.now() - stableSince >= 600 &&
            from !== null &&
            Math.abs(h - from) >= minShift
          ) {
            return h;
          }
          if (Date.now() > deadline) throw new Error(`${what}: ${diag()}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      // 前置态基线（最大化/钉几何均可能——采样后再动窗口）
      const h0 = heightOf();
      // 阶段一（规范化）：1100×600——视图高相对前置态位移 ≥40（前置内容高 677+，
      // 与 600 至少差 77；unmaximize 还原过渡被稳定性条件滤过）
      if (win.isMaximized()) win.unmaximize();
      const c0 = win.getContentBounds();
      win.setContentBounds({ x: c0.x, y: c0.y, width: 1100, height: 600 });
      const h1 = await waitSettled(h0, 40, '浏览器视图 bounds 未随窗口规范化收敛');
      // 阶段二（定基准）：1100×700（CI 钳 677）——相对规范化态净增 ≥40
      // （本机 +100 / CI +77），稳定后作为收缩基准
      const c1 = win.getContentBounds();
      win.setContentBounds({ x: c1.x, y: c1.y, width: c1.width, height: 700 });
      const h2 = await waitSettled(h1, 40, '浏览器视图 bounds 未随窗口定基准收敛');
      if (h2 <= h1) throw new Error(`定基准阶段视图高未净增: h1=${h1} h2=${h2} ${diag()}`);
      const tab = children.find((c) => c.webContents?.getURL() === url);
      return { tabBounds: tab!.getBounds() };
    }, { url: fixtureUrl() });

    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (!win) throw new Error('主窗口不存在');
      const b = win.getContentBounds();
      win.setContentBounds({ x: b.x, y: b.y, width: b.width, height: 600 });
    });

    // 占位区 ResizeObserver → 上报 → main setBounds（轮询视图高度位移；收缩
    // 幅 CI ≈-77 / 本机 =-100，阈值 -50 两侧皆稳）
    await expect
      .poll(
        async () => {
          const now = (await viewChildren(app)).find((c) => c.url === fixtureUrl());
          return now ? now.height - initial.tabBounds.height : -1;
        },
        { timeout: 10000 },
      )
      .toBeLessThanOrEqual(-50);
    const resized = (await viewChildren(app)).find((c) => c.url === fixtureUrl());
    expect(Math.abs(resized!.x - initial.tabBounds.x), '收缩时 x 不位移').toBeLessThanOrEqual(2);
    expect(Math.abs(resized!.width - initial.tabBounds.width), '收缩时宽度不变').toBeLessThanOrEqual(4);
  } finally {
    await app.close();
  }
});
