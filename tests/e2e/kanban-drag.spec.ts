// tests/e2e/kanban-drag.spec.ts
//
// 看板拖拽冒烟（看板重构 Task 14）：启动真实 Electron（构建产物）→
//   首启空态建工作空间 → 切看板视图 → 新建任务（draft → 待办列）→
//   Esc 关创建后自动弹出的详情抽屉 → 鼠标事件序列（dnd-kit PointerSensor
//   需分步 move 过激活阈值）拖到已关闭列 → 断言卡片移动到位
//   （draft → cancelled 语义动作，无确认框）。
//
// 列语义（v2 生命周期 v2，2026-11-13）：BOARD_COLUMNS 七列，
// 「待办」= 草稿+待分配、「已关闭」= 失败+已取消；拖入 closed 即 cancelTask。
//
// 运行（需先 build 双 workspace + electron-rebuild better-sqlite3；容器内 xvfb）：
//   npx pnpm@9.0.0 build && cd electron && npx electron-rebuild -f -w better-sqlite3
//   npx pnpm@9.0.0 e2e tests/e2e/kanban-drag.spec.ts
//
// 定位模式照搬 smoke.spec.ts：electron.launch(AP_USER_DATA_DIR 隔离) +
// getByLabel/getByRole 语义选择器（ActivityBar「看板」/ BoardColumn 列
// section[aria-label=列名]）。
import { test, expect, _electron as electron } from '@playwright/test';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pinWindowGeometry } from './pin-geometry';

const electronRequire = createRequire(
  path.join(__dirname, '..', '..', 'electron', 'package.json'),
);
const ELECTRON_APP_DIR = path.join(__dirname, '..', '..', 'electron');

const tmpUserData = path.join(os.tmpdir(), `momo-kanban-drag-${Date.now()}-${process.pid}`);

test.beforeAll(() => {
  fs.mkdirSync(tmpUserData, { recursive: true });
});

test.afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

test('看板拖拽冒烟：新建任务落待办列 → 拖到已关闭列 → 卡片移动到位', async () => {
  const electronPath = electronRequire('electron') as string;

  const app = await electron.launch({
    // --user-data-dir 隔离 Chromium profile（同 browser/theme/composer 先例）：
    // 缺它时 Electron userData 落真实默认目录——单实例锁会与开发实例互撞
    //（次实例直接 app.quit()，launch 报「Target page … has been closed」），
    // 且测试数据会写进真实 state.db（docs/dev/testing.md 的隔离纪律）。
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

    // 1. 首启空态：引导 pending → 跳过向导落回内嵌创建表单（smoke.spec 同款两步）
    await win.getByRole('button', { name: '跳过引导' }).click({ timeout: 15000 });
    await win.getByLabel('名称').fill('拖拽冒烟', { timeout: 15000 });
    await win.getByPlaceholder('选择或输入目录路径').fill(path.join(tmpUserData, 'ws'));
    await win.getByRole('button', { name: '创建', exact: true }).click();
    // D7：目录不存在确认弹层（绝对路径 + git init 披露）——容错点穿
    //（目录预创建的用例无弹层；3s 内未现即视为直通）
    const d7Confirm = win.getByRole('button', { name: /创建目录并初始化/ });
    await d7Confirm.waitFor({ state: 'visible', timeout: 3000 }).then(() => d7Confirm.click()).catch(() => {});
    // 创建是异步 IPC 链（建目录 + git init + 落库）——等内嵌表单卸载再切视图，
    // 否则可能落在 0-ws 看板态（2026-10-28 诊断：点击后立查列表为空）。
    await expect(win.getByRole('heading', { name: '新建工作空间' })).toBeHidden({ timeout: 15000 });

    // 2. 切看板视图（ActivityBar「看板」项）
    await win.getByRole('button', { name: '看板', exact: true }).click({ timeout: 15000 });

    // 3. 新建任务（侧边栏与工具栏同名入口，任一可用）
    await win.getByRole('button', { name: '新建任务' }).first().click();
    await win.getByLabel('标题*').fill('拖拽冒烟任务');
    // 提交按钮文案随 M2.1 T8（执行位置三选/批量模式）改为「创建任务」，
    // 与首启建工作空间的「创建」区分——旧断言「创建」已失配（2026-10-28 诊断）。
    await win.getByRole('button', { name: '创建任务', exact: true }).click();

    // 4. 断言卡片在待办列（BoardColumn section aria-label=列名）
    const backlog = win.locator('section[aria-label="待办"]');
    await expect(backlog.getByText('拖拽冒烟任务')).toBeVisible({ timeout: 15000 });

    // 创建后 onCreated 自动选中 → 任务详情抽屉叠加在画板上（全屏遮罩截走指针事件），
    // 先 Esc 关抽屉再拖（TaskDetailDrawer Esc 语义）
    await win.keyboard.press('Escape');
    await expect(win.getByRole('dialog', { name: '任务详情' })).toBeHidden({ timeout: 10000 });

    // 5. 拖拽：待办列卡片 → 已关闭列（分步 move 过 PointerSensor 5px 激活阈值）。
    //    目标选已关闭而非已分配：assigned 列语义要求任务先有委派目标（move.ts
    //    「任务未设置委派目标」拒绝），首启工作空间无 agent 无法满足；closed 列
    //    （cancel 语义）与 assigned 同为跨列拖拽链路（激活/碰撞/落点/move IPC/
    //    状态迁移渲染），且 draft→closed 无确认框直落
    //
    //    CI 几何适配（M3.0 T6）：1024 视口下看板工具条（筛选 / 依赖图 / 归档 /
    //    新建任务）比中间面板宽 ≈120px，Playwright 点「新建任务」时会把该横向
    //    滚动容器滚到底——整个画板被推到左侧栏底下，待办卡片的坐标落到侧栏上，
    //    pointerdown 抓不到卡（2026-12 七列布局 + 工具条溢出后实测：拖拽根本没
    //    激活）。先收起左侧栏（产品既有 Ctrl/Cmd+B），让工具条与画板回到同一屏宽；
    //    再防御性复位祖先横向滚动。大屏无溢出时这段是 no-op。
    await win.keyboard.press('Control+b');
    await expect(win.getByTestId('view-sidebar')).toHaveCount(0);
    await win.evaluate(() => {
      const lane = document.querySelector('section[aria-label="待办"]');
      let node = lane?.parentElement ?? null;
      while (node) {
        if (node.scrollWidth > node.clientWidth) node.scrollLeft = 0;
        node = node.parentElement;
      }
    });

    //    已关闭列仍在泳道横向滚动容器之外（7 列 × 184px > 视口）——dnd-kit
    //    （6.3.1）droppable rect 在拖拽「开始时」一次性测量（MeasuringFrequency
    //    .Optimized，拖拽中不随祖先滚动重测），因此把程序化滚动放在 pointerdown
    //    之后、激活位移之前：按住卡片先把泳道滚到底，激活后的首次测量即落在滚动
    //    后几何上，已关闭列进入可达区。大屏（无横向溢出）时 scrollLeft 赋值 no-op。
    const cardBox = await backlog.getByText('拖拽冒烟任务').boundingBox();
    if (!cardBox) throw new Error('卡片不可见，无法拖拽');

    const startX = cardBox.x + cardBox.width / 2;
    const startY = cardBox.y + 10;

    await win.mouse.move(startX, startY);
    await win.mouse.down();

    // 按住未激活（未过 5px 阈值，drag 尚未开始）时把已关闭列所在的横向滚动
    // 容器滚到底（Lane overflow-x-auto；大屏无溢出则找不到、静默跳过）
    await win.evaluate(() => {
      const target = document.querySelector('section[aria-label="已关闭"]');
      let node = target?.parentElement ?? null;
      while (node) {
        if (node.scrollWidth > node.clientWidth) {
          node.scrollLeft = node.scrollWidth;
          return;
        }
        node = node.parentElement;
      }
    });

    // 过 PointerSensor 激活阈值（BoardCanvas DRAG_ACTIVATION_DISTANCE_PX=5）
    await win.mouse.move(startX + 12, startY);
    // 等 dnd-kit 边缘 autoScroll 收敛（泳道容器到边界后几何不再变）
    await win.waitForTimeout(400);

    // 落点对准 + 悬停证据：按列的实时 rect 取中心（几何稳定后一次即中），并以
    // BoardColumn 的 data-drop-state="over"（dnd-kit isOver / dropHint 命中）作为
    // 「指针确实落在目标列」的判据——只对坐标松手不证明拖拽链走到落点。
    const closedColumn = win.locator('section[aria-label="已关闭"]');
    let hoverHit = false;
    for (let attempt = 0; attempt < 6 && !hoverHit; attempt += 1) {
      const box = await closedColumn.boundingBox();
      if (!box) throw new Error('目标列不可见，无法拖拽');
      await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
      await win.waitForTimeout(150);
      hoverHit = (await closedColumn.getAttribute('data-drop-state')) === 'over';
    }
    expect(hoverHit, '指针应悬停在「已关闭」列上方（data-drop-state=over）').toBe(true);
    await win.mouse.up();

    // 6. 断言卡片移动到位（draft → cancelled 语义动作，无确认框直落）
    await expect(
      win.locator('section[aria-label="已关闭"]').getByText('拖拽冒烟任务'),
    ).toBeVisible({ timeout: 15000 });
    // 状态与列语义一致（两段式生命周期后 closed 列 = 失败 + 已取消；拖入 closed 走 cancel）
    await expect(win.locator('section[aria-label="待办"]').getByText('拖拽冒烟任务')).toHaveCount(0);
  } finally {
    await app.close();
  }
});
