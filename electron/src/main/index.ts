// electron/src/main/index.ts
//
// Electron 主进程入口——app 生命周期编排。
//
// task-driven runtime 初始化逻辑已抽取到 ./agent/init-runtime.ts（便于测试 + 关注点分离）。
// 本文件仅负责：migrations → TaskScheduler → IPC → Window → runtime 初始化 → cleanup。
//
// v2.0 P1 Task 12：Matrix/Conduit 全家已删——启动链无外部服务进程，无 /sync，
// 无登录/会话恢复（单用户本地应用 sender='owner'），SQLite 是唯一状态源。
import { app, BrowserWindow, ipcMain, protocol } from 'electron';
import path from 'node:path';
import { createMainWindow } from './window';
import { registerIpcHandlers } from './ipc';
import { runMigrations } from './storage/db';
import { captureBootInterruptedSnapshot } from './task/resume';
import { initPluginBus, getPluginBus } from './plugin/bus-instance';
import { wirePluginEventSources } from './plugin/event-sources';
import { reactivatePluginsOnBoot } from './plugin/boot';
import { PLUGIN_PANEL_SCHEME, registerPluginPanelProtocol } from './plugin/protocol';
import { MOMO_FILE_SCHEME, registerFilePreviewProtocol } from './files/protocol';
import { wirePanelEventPush } from './plugin/panel-sync';
import { wireHookBridgeAudit } from './plugin/hook-bridge-main';
import { stopAllPluginServices } from './plugin/service-manager';
import { runLegacyUpgradeIfNeeded, writeLegacyUpgradeNotice } from './upgrade/legacy-upgrade';
import { broadcastRuntimeChanged } from './im/session-service';
import { initTaskRuntime, stopTaskRuntime } from './task/runtime-init';
import { logger } from './logger';
import { destroyAllTaskDrivenRuntimes } from './agent/runtime-registry';
import { initTaskDrivenRuntime } from './agent/init-runtime';
import { destroyRouterService } from './agent/router-bootstrap';
import { loadBuiltinSuggestionsOnly, syncBuiltinPresetVersions } from './agent/builtin';
import { ensureShanhaiTeamsBootstrapped } from './agent/preset-team-bootstrap';
import { clearBashBgDirAtBoot, startBashBgLogSweeper } from './agent/bash-bg-logs';
import { tokenizeForIndex } from './storage/memories/tokenize';
import { ensureSandboxProbe } from './sandbox/probe';
import { enforceQuota } from './journal/quota';
import { listWorkspaces } from './workspace/crud';
import { sweepStaleStreaming } from './task/resume';
import { reconcileDispatchTasksAtBoot } from './agent/dispatch-task-ledger';
import { sweepTaggedOrphans, winEngine } from './sandbox/process-registry';
import { closeFileIoForQuit } from './files/file-io';
import { getFileIndexManager } from './files/index/file-index-manager';
import {
  createQuitHandler,
  fileIndexStopStep,
  PLUGIN_STOP_TIMEOUT_MS,
  QUIT_BUDGET_MS,
  runExitNowCleanup,
  runQuitSequence,
  winSweepTwice,
  type QuitStep,
} from './quit-sequence';
import { backfillAllCompactSnapshotsInBackground } from './storage/messages/event-compaction';
import { sweepOrphanRows } from './storage/workspace-teardown';
import { assembleBrowserSubsystem, type BrowserBootHandle } from './browser/boot';
import { initRealViewFactory } from './browser/view-factory';
import { BROWSER_SHOT_SCHEME } from './browser/protocol';
// browser 工具 IPC 桥（主机验收 P0 修复）：runtime 子进程 browser-op 请求的
// 主进程路由——assembleBrowserSubsystem 产出的真实 policy/manager 在此注册
import { initBrowserOpRouter } from './browser/op-router';
// M0 节点互联（spec 2026-10-23）：hub 连接生命周期（app ready 后自动连接 / 退出前断开）
import { initHub, stopHub } from './hub/index';
// M3.0 T5：keychain 门面实例作用域（服务名分域）——hub token 之外的四族
// 账户键（provider / agent / plugin）同受其隔离
import { wireKeychainScope } from './storage/keychain';
// OAuth 模块（spec 2026-11-10）：MCP 认证解析器接线 + 令牌生命周期扫描
import { wireMcpOAuth } from './oauth/adapters/mcp';
import { startOAuthLifecycle, stopOAuthLifecycle } from './oauth/lifecycle';
// 系统托盘（spec 2026-12-29-system-tray Task 11）：Electron 装配层 + 信号汇总
import { createSystemTray, bringToFrontActivated } from './tray/tray-electron';
import { connectTraySignals } from './tray/tray-signals';
import type { TrayController } from './tray/tray-controller';
// 关闭协调器：窗口 close 按设置决定缩回托盘 / 退出 / 弹询问；退出放行闩
import { installCloseBehavior, markAppQuitting, resolveCloseBehavior, resolveCloseDecisionPlatform } from './close-behavior';
import { getGlobalSettings, updateGlobalSettings } from './settings/crud';

// 单实例锁（v2.10 Windows 全平台化 Task 4）：同一用户数据目录只允许一个实例。
// 无锁 = 已有实例在运行——app.quit() 后不进入任何 boot（whenReady 不注册、
// 生命周期 handler 不挂、子系统零初始化；次实例没有可清理的资源）。
// 有锁 = 注册 second-instance：用户再次启动时聚焦既有主窗口（最小化则先恢复）。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // 浏览器子系统句柄提升到本层：app.on('activate') 窗口重建路径需要再接线
  // （boot 期 whenReady 内组装赋值；未完成时为 null，重建路径可选链安全跳过）
  let browserBootRef: BrowserBootHandle | null = null;
  // 托盘句柄与信号断开器提升到本层（与 browserBootRef 同款）：before-quit 的
  // stop-tray 步骤要销毁托盘、断开六路信号——before-quit 注册在 whenReady 之外，
  // 闭包吃不到 boot 内的局部量。boot 未完成时为 null / no-op，stop-tray 安全跳过
  // （spec 2026-12-29-system-tray Task 11）
  let tray: TrayController | null = null;
  let disconnectTraySignals: () => void = () => {};
  // 退出序列进行中标志（设计 §5.7）：序列启动后忽略 second-instance，避免把正在退出的窗口重新拉起
  let quitting = false;

  app.on('second-instance', () => {
    if (quitting) return;
    // 兜底取第一个未销毁窗口（主窗口引用不可用时经 BrowserWindow 全局面获取）。
    // 隐藏 / 最小化也一并唤回（Task 11）：关闭到托盘后再次启动是唯一的带回前台
    // 路径，不再要求窗口可见——最小化先还原、再显示、聚焦，darwin 再显式激活
    // 应用（R-22，bringToFrontActivated 单点）
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return;
    bringToFrontActivated(win);
  });

  // v2.7 McpBrowser：browser-shot:// 截图协议注册为 privileged scheme——
  // Electron 硬约束：registerSchemesAsPrivileged 必须在 app ready 之前调用
  // （模块顶层即本进程最早时机；handler 注册在 whenReady 内 boot 组装时进行）。
  protocol.registerSchemesAsPrivileged([
    { scheme: BROWSER_SHOT_SCHEME, privileges: { standard: true, stream: true } },
    // 插件面板 P4：momo-plugin:// standard（origin = momo-plugin://<id>，插件间隔离）
    { scheme: PLUGIN_PANEL_SCHEME, privileges: { standard: true } },
    // 文件模块预览：momo-file:// 只读工作空间静态资源（corsEnabled 仅供 ES 模块 / 字体的 CORS 模式加载）
    { scheme: MOMO_FILE_SCHEME, privileges: { standard: true, stream: true, corsEnabled: true } },
  ]);

  app.whenReady().then(async () => {
    try {
      logger.info('App starting', { version: app.getVersion() });

      // P5：v1.x 旧库检测 + 自动导出 + 备份重置。必须在 runMigrations 之前——
      // 旧 schema（appliedMax < 23）一旦跑了 2.0 migrations 列名即被改写，无法再导出。
      // kv 通知标记延迟到 runMigrations 之后写入（kv_store 表在新库上才建好）。
      const legacyExportDir = await runLegacyUpgradeIfNeeded();
      if (legacyExportDir) {
        logger.info('v1.x 旧库已导出并备份重置，全新 2.0 库即将初始化', {
          exportDir: legacyExportDir,
        });
      }

      runMigrations();

      // 启动中断快照（2026-11-19）：必须在 executor 放行 / 任何任务驱动之前——
      // 恢复卡候选 = 此刻的 in_progress（上次会话遗留）；之后重新驱动的执行
      // 不再入卡（实测 T-049 误报 → 操作撞终态 → 卡死锁）
      try {
        captureBootInterruptedSnapshot();
      } catch (err) {
        logger.warn('启动中断快照失败（恢复卡降级为空）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // builtin 预置版本再同步（spec 2026-11-09 §8）：存量已启用 Momo 升级拿新
      // 工具/技能面；失败只 warn 不阻塞启动（reactivatePluginsOnBoot 同风格，
      // 钩子内部另有 per-preset try/catch，此处外层兜底是双保险）
      try {
        syncBuiltinPresetVersions();
      } catch (err) {
        logger.warn('builtin 预置再同步失败（不阻塞启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // 山海小队启动自动预置（spec 2026-11-30-builtin-shanhai-team §7.2，修订 2026-12-01）：
      // 对每个工作空间幂等预置（一次性 flag；无模型绑定来源则跳过、下次启动重试）。
      // 纯 DB 操作、不碰 runtime——成员按平台标准在线语义加入（addMember 默认），由下方
      // initTaskDrivenRuntime 与用户自建团队的成员同待遇恢复；须在窗口创建前跑完，renderer
      // 首次 listTeams 即见团队——故 await（毫秒级 DB 写）。失败只 warn 不阻塞启动：
      // 函数内按工作空间 try/catch，此处外层兜底是双保险（与上方再同步同风格）
      try {
        await ensureShanhaiTeamsBootstrapped();
      } catch (err) {
        logger.warn('预置团队启动预置失败（不阻塞启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

  // 插件系统 P3：HookBus 单例 + hook_calls 审计接线（spec §5.4）
  wireHookBridgeAudit(initPluginBus());
  // C3：15 事件源接线（emit 不再缺省 no-op）+ C1：重启再激活 hooks/service
  wirePluginEventSources(getPluginBus());
  // P4：HookBus emit 域 → renderer 面板事件桥（白名单过滤，spec §6.2）
  wirePanelEventPush(getPluginBus());
  void reactivatePluginsOnBoot().catch(() => undefined);
  // P4：momo-plugin:// 静态面板协议（只放行插件安装目录内，spec §6.1）
  registerPluginPanelProtocol(protocol);
  // 文件模块预览：momo-file:// 只读工作空间文件协议（白名单 MIME / CORS 作用域 / 50MiB 上限）
  registerFilePreviewProtocol(protocol);
      logger.info('Migrations complete');

      // v2.1 预设 agent 启用链路（spec 2026-09-22）：启动只填 suggestions Map（平台
      // 预选用），不落 agent_definitions——def 行仅在用户于资源库点「启用」时写入。
      loadBuiltinSuggestionsOnly();

      // v2.6.0 任务断点续跑：boot 陈旧流清扫（spec §5.4 + T3 移交约束：runMigrations
      // 之后、runtime 起动之前）。sweepStaleStreaming 内部 try/catch 兜底——DB
      // 未就绪 / 单行收尾失败均不阻断启动。正常关机由 finalizeStreamOnCrash 在
      // child exit 时覆盖；这里是 App 崩溃 / 强制 kill 的兜底。
      const swept = sweepStaleStreaming();
      // D4 账本：dispatch 簿记行启动对账（registry 纯内存，重启必空——非终态行复位 failed）
      reconcileDispatchTasksAtBoot();
      if (swept > 0) {
        logger.info('boot 陈旧流清扫完成', { swept });
      }

      // 历史孤儿行清扫（设计 2026-12-19 §5.5）：删工作空间、解散会话在此前留下的「归属已不存在」
      // 的行（会话已没了的消息及其事件、空间没了的账……），外加记忆索引按应用层分词无条件重建
      // （附录 C10）。谓词由拆除模块的归属清单推导。setImmediate 异步——有历史孤儿的这一次启动
      // 要删的行多（负责人库约 16 万条事件），不占启动同步段。失败只 warn、不阻塞启动。
      // **注册在压缩快照后台回填之前**（整分支评审观察 ①）：两者都排在 setImmediate 里，同一轮里
      // 先注册的先跑——孤儿消息先被清掉，回填就不会给它们白写一份快照、随即被清扫删掉
      // （行为锁：tests/storage/workspace-teardown.test.ts「清扫先于压缩快照回填」；源码锁在同文件）。
      // 日志照设计「全部 > 0 才记一条 info」：记忆索引的无条件重建每次启动都做、不是事件——
      // 没删到行时同一份报告只记 debug（文件日志的级别是 info，所以那种启动 main.log 里没有这一条）
      setImmediate(() => {
        try {
          const r = sweepOrphanRows();
          if (r.deleted > 0) logger.info('boot 历史孤儿清扫完成', r);
          else logger.debug('boot 历史孤儿清扫完成（无孤儿行；记忆索引的无条件重建是例行，不算事件）', r);
        } catch (err) {
          logger.warn('boot 历史孤儿清扫失败（不阻塞启动）', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      // C 方案（2026-09-25）：历史消息压缩快照后台回填——setImmediate 分片
      // 不阻塞启动；用户先打开旧会话时读路径惰性回填与这里幂等互备。
      // 排在上面注册的历史孤儿清扫之后：回填自己的第一片也让出一次 immediate（函数内注释）
      backfillAllCompactSnapshotsInBackground();

      // 沙箱进程生命周期（2026-09-25 立项）：boot 清扫历史泄漏孤儿（bash 工具
      // `npm start &` 类后台进程脱离沙箱生命周期孤儿化，幽灵端口跨任务累积；
      // 识别口径见 process-registry.sweepTaggedOrphans）。此刻本 app 尚未跑
      // 任何 bash 工具，命中者必为历史泄漏
      try {
        const sweptProcs = sweepTaggedOrphans(listWorkspaces().map((w) => w.directoryPath));
        if (sweptProcs.killed > 0) {
          logger.info('boot 沙箱孤儿进程清扫完成', sweptProcs);
        }
      } catch (err) {
        logger.warn('boot 沙箱孤儿清扫失败（不阻塞启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // bash 后台命令日志（设计 2026-12-07 R8/R9）：启动清空日志根目录（保留组此刻
      // 本就全部回收），并启动滚动清零（每秒把超过 1 MiB 的日志清零）
      try {
        clearBashBgDirAtBoot();
        startBashBgLogSweeper();
      } catch (err) {
        logger.warn('bash 后台日志启动清扫失败（不阻塞启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // v2.2 记忆 P2：jieba native binding 冒烟——在首次写库前暴露打包/ABI 问题
      // （better-sqlite3 之外唯一的 native 依赖）。不 exit：冒烟失败只代表记忆检索
      // 不可用，不应拖垮应用启动；运行期记忆读写会再次抛错并留痕（降级运行）。
      try {
        tokenizeForIndex('启动冒烟');
      } catch (err) {
        logger.error('jieba 分词冒烟失败（记忆检索可能不可用，应用继续运行）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (legacyExportDir) {
        try {
          writeLegacyUpgradeNotice(legacyExportDir);
        } catch (err) {
          logger.warn('旧库升级通知标记写入失败（不影响启动）', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // D 子系统：启动 TaskScheduler（调度层）——提升 pending→assigned，执行层走 v1 runtime。
      initTaskRuntime();

      // v2.7 McpBrowser：浏览器子系统组装（runMigrations 后——settings store 依赖
      // workspace_settings 表；窗口创建前——browser 工具与初始激活先行可用）。
      // 组装内部：hooks 先行 → 真视图工厂（互认共享 hooks）→ manager（截图目录注入
      // userData/browser-screenshots）→ initBrowserTools → browser-shot 协议 handler。
      const browserBoot = assembleBrowserSubsystem({
        userDataDir: app.getPath('userData'),
        createFactory: (hooks) => initRealViewFactory(hooks),
        protocol,
      });

      // browser 工具 IPC 桥主进程侧接线：子进程 browser 工具经 fork IPC 发来
      // browser-op 请求，agent-runner 的 messageHandler 分发到此路由——未注册
      // 则全部浏览器工具在子进程 60s 超时（initBrowserTools 只喂了主进程模块态）
      initBrowserOpRouter(browserBoot.policy, browserBoot.manager);

      // boot 初始激活：与 renderer load() 的默认激活同序（created_at DESC 首项）；
      // renderer 随后的 workspace:switch 通知到达时 onWorkspaceActivated 幂等收敛
      const firstWorkspace = listWorkspaces()[0];
      if (firstWorkspace) {
        browserBoot.switchWorkspace(firstWorkspace.id, firstWorkspace.directoryPath);
      }

      registerIpcHandlers({
        // workspace:switch 收口（TitleBar tab → store → IPC → main）：浏览器视图与
        // 后台文件索引生命周期在此同步切换（各自内部自动切走旧 ws）
        onWorkspaceSwitched: (wsId, dir) => {
          browserBoot.switchWorkspace(wsId, dir);
          getFileIndexManager().activateWorkspace(wsId, dir);
        },
        // workspace:delete「先停」一段的浏览器收口（设计 2026-12-19-workspace-delete-teardown
        // §5.2 ①-4）：放行驻留等待、销毁视图、丢 stash、尽力清分区数据（句柄自己吞清理失败）
        onWorkspaceDeleted: (wsId) => browserBoot.deleteWorkspace(wsId),
      });

      // 2026-12-13 文件索引 spec §4.2.4：在 registerIpcHandlers（含 file:indexReady 订阅
      // 与 initFileIo 同步 fileIoMode）之后 fire-and-forget 预热首工作空间索引，绝不阻塞窗口展示
      if (firstWorkspace) {
        getFileIndexManager().activateWorkspace(firstWorkspace.id, firstWorkspace.directoryPath);
      }

      // M3.0 T5：keychain 服务名实例作用域（自 D2 hub token 键作用域上提——
      // 门面统一分域，五族账户键全量隔离）。须在任何凭证读写（hub token /
      // provider key / plugin 配置）之前接线。默认 userData 路径 = 裸服务名
      // 'Momo Studio'（既有凭证零变化）；隔离实例（--user-data-dir=$RUN_DIR/profile
      // 等）= 'Momo Studio-<sha256 完整路径前 8 位>'（hash 全路径防同名目录互撞）
      wireKeychainScope(
        app.getPath('userData'),
        path.join(app.getPath('appData'), app.getName()),
      );

      // OAuth 模块（spec 2026-11-10）：keychain 分域之后接线——解析器惰性取凭据，
      // 生命周期扫描器启动即扫一遍临近过期连接（unref，不阻塞退出）
      wireMcpOAuth();
      startOAuthLifecycle();

      // M0 节点互联（spec 2026-10-23）：已配置 hub 且 keychain 有 device token 时
      // 自动连上（fire-and-forget——连接失败只写 lastError，不阻塞启动）。
      void initHub().catch((err) => {
        logger.warn('hub 自动连接失败（不影响应用启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      });

      // v2.5：boot 逐 workspace journal 配额清理（T6 移交）——registerIpcHandlers 内
      // registerJournalIpc 已注入 store；清理失败只 warn 不阻塞启动（安全网自身
      // 不能变成故障点，与 maybeEnforceQuota 节流触发器同处理）。
      try {
        for (const ws of listWorkspaces()) {
          try {
            enforceQuota(ws.id);
          } catch (err) {
            logger.warn('journal 配额 boot 清理失败（不影响启动）', {
              workspaceId: ws.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } catch (err) {
        logger.warn('journal 配额 boot 清理遍历失败（不影响启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // v2.4：OS 沙箱 boot 探测（fire-and-forget，不阻塞启动；失败只影响 bash 可用性）
      // 2026-11-09：走 ensureSandboxProbe 单飞入口——与 spawn 快照下传共用同一份
      // 结果，避免 boot 探测与首个 agent 启动各跑一次 PowerShell。
      void ensureSandboxProbe().catch((err) => {
        logger.warn('沙箱探测失败（不影响应用启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      });

      // 系统托盘装配（spec 2026-12-29-system-tray Task 11）：先于主窗口创建——
      // 关闭协调器的托盘可用性闸在首个 close 事件之前必须就位。托盘创建失败
      // （缺图标 / 环境不支持）返回 null：应用照常运行，只是没有托盘。
      const createdTray = createSystemTray({
        getMainWindow: () => BrowserWindow.getAllWindows()[0] ?? null,
        quit: () => app.quit(),
      });
      tray = createdTray;
      // 有托盘才接六路信号（无托盘时断开器是 no-op，退出步骤照常调用）
      disconnectTraySignals = createdTray
        ? connectTraySignals((info) => createdTray.notify(info))
        : () => {};
      installCloseBehavior({
        platform: process.platform,
        // Ruling R-9：仅验收用的决策平台覆盖——macOS 关闭恒隐藏、询问卡永不
        // 出现，借 MOMO_CLOSE_DECISION_PLATFORM 才能在 mac 真机上走完整决策流；
        // hideToTray / bringToFront 的平台分支仍用真实 platform
        decisionPlatform: resolveCloseDecisionPlatform(
          process.env.MOMO_CLOSE_DECISION_PLATFORM,
          process.platform,
        ),
        isTrayAvailable: () => tray !== null && tray.available,
        // 存储原始值经 resolveCloseBehavior 收敛（缺省 / 非法回落 'ask'）——
        // handleWindowClose 内部会再解析一次，双解析幂等
        getBehavior: () => resolveCloseBehavior(getGlobalSettings().closeBehavior),
        saveBehavior: (b) => updateGlobalSettings({ closeBehavior: b }),
        quit: () => setImmediate(() => app.quit()),
      });

      const win = createMainWindow();
      // 推送目标窗口不在此注入：session-service 各推送按推送时点动态解析当前窗口
      // （窗口销毁重建后不断链，2026-11-04 主机 P0）

      // v2.7：视图叠加接线——create/destroy 时 addChildView/removeChildView 到主窗口
      // contentView（占位区 rect 由 renderer 上报 → manager.setBounds）；
      // 推送面/IPC invoke 面定标到主窗口 webContents（16 通道注册）；
      // before-quit → disposeAll 销毁活跃视图（partition 数据落盘）
      browserBootRef = browserBoot;
      browserBoot.factory.setMountTarget(win.contentView);
      browserBoot.attachToWindow(ipcMain, win.webContents);
      browserBoot.bindLifecycle(app);

      // 启动即初始化 task-driven runtime：无登录概念，SQLite assignments.last_running
      // 是唯一状态源（Task 5：仅恢复用户意图为「在线」的 agent）
      try {
        await initTaskDrivenRuntime();
        getPluginBus().dispatch('appReady', {});
        logger.info('Task-driven runtime initialized');
        broadcastRuntimeChanged();
      } catch (err) {
        logger.warn('Task-driven runtime 初始化失败（不影响应用启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      logger.error('Fatal startup error', {
        error: err instanceof Error ? err.message : String(err),
      });
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Windows 会话结束（注销 / 关机）的退出放行闩注册在主窗口上（window.ts）——
  // Electron 44 的 query-session-end 是 BaseWindow 事件、App 没有 session-end
  // 事件：app.on('query-session-end') 能过编译（App 有通用 on(string) 重载）
  // 但运行时不触发——该事件是 BaseWindow 级。主窗口唯一出生点是
  // createMainWindow，行为锁见 tests/window-close-wiring.test.ts

  app.on('activate', () => {
    // 已有窗口（含关闭到托盘后的隐藏窗口）→ 唤回前台，不重建（Task 11）：
    // macOS 红绿灯「关闭到托盘」后 dock 重开走这里带回；darwin 再显式激活应用
    const existing = BrowserWindow.getAllWindows()[0];
    if (existing && !existing.isDestroyed()) {
      bringToFrontActivated(existing);
      return;
    }
    const win = createMainWindow();
    // 窗口重建再接线（macOS 关窗 → dock 重开，2026-11-04 姊妹 P0）：浏览器子系统
    // 挂载面换新 contentView（setMountTarget 迁移存活 tab/overlay 视图）+ 推送面
    // 重定标（attachToWindow 二次调用仅重定标不重注册——ipcRegistered 守卫）；
    // session-service 推送已按当前窗口动态解析无需处理；boot 未完成（null）时
    // 可选链安全跳过
    browserBootRef?.factory.setMountTarget(win.contentView);
    browserBootRef?.attachToWindow(ipcMain, win.webContents);
  });

  app.on(
    'before-quit',
    createQuitHandler({
      run: () => {
        // 退出放行闩（close-behavior）首行置位（Task 11）：置位不可逆，之后的
        // 窗口 close 一律放行——退出流程一旦开始就不应再被关闭拦截吞掉
        markAppQuitting();
        quitting = true;
        const quitStartedAt = Date.now();
        let pluginStopPromise: Promise<unknown> = Promise.resolve();
        const steps: QuitStep[] = [
          {
            // 托盘先行（Task 11）：退出中图标不该继续闪烁 / 响应点击，六路信号
            // 同步断开。托盘创建失败时 tray=null、断开器是 no-op——零抛错
            name: 'stop-tray',
            run: async () => {
              tray?.destroy();
              disconnectTraySignals();
            },
          },
          {
            name: 'stop-runtimes',
            run: async () => {
              // 先发起插件服务停止（与既有同步停机并行推进），在下一步预算内等待收尾
              pluginStopPromise = stopAllPluginServices().catch(() => undefined);
              destroyAllTaskDrivenRuntimes();
              destroyRouterService();
              stopTaskRuntime();
              // M0 节点互联（spec 2026-10-23）：断开 hub 长连接（幂等——stop 内部先摘连接身份）
              stopHub();
              // OAuth 令牌生命周期扫描器停扫（幂等；密钥环等资源由 OS 回收）
              stopOAuthLifecycle();
            },
          },
          {
            name: 'plugin-services',
            timeoutMs: PLUGIN_STOP_TIMEOUT_MS,
            run: async () => {
              await pluginStopPromise;
            },
          },
          // 评审裁定 R3：必须在 will-quit / exitNow 的 closeFileIoForQuit() 之前优雅停止
          // 文件索引子进程（单步超时 1000ms），避免 worker 在途代理读撞上已关闭的 FileIoService
          fileIndexStopStep((timeoutMs) => getFileIndexManager().shutdown(timeoutMs)),
        ];
        const win = winEngine();
        if (win !== null) {
          steps.push({
            name: 'win-sweep',
            run: async () => {
              // 按退出序列起点计算真实剩余预算，与设计 §5.6「剩余 ≥ 6 秒才复核第二次」对齐
              const remaining = Math.max(0, QUIT_BUDGET_MS - (Date.now() - quitStartedAt));
              await winSweepTwice(win, { budgetMs: remaining });
            },
          });
        }
        return runQuitSequence(steps, { budgetMs: QUIT_BUDGET_MS });
      },
      quit: () => app.quit(),
      exitNow: () =>
        runExitNowCleanup({
          forceKillFileIndex: () => getFileIndexManager().forceKill(),
          closeFileIo: () => closeFileIoForQuit(),
          exit: () => app.exit(0),
        }),
    }),
  );
}
