// electron/tests/agent/tools/shell-tool-description.test.ts
// shell 工具描述按实测 shell 生成（spec 2026-11-02 §5.5）：
//   描述必须与模型实际拿到的 shell 一致——sandbox/windows.ts 的 detectWindowsShell
//   优先 pwsh.exe，pwsh 7 支持 && 且默认 UTF-8，绝不能对 PS 7 硬写「不支持 &&」。
//   反过来，win32 描述也不得携带 bwrap/seatbelt 专属断言（/tmp 写面、ps/kill 拦截、
//   & 后台、LaunchServices）——PowerShell 里照做只会拿到 CommandNotFoundException。
// 平台经显式参数进入（不 mock process.platform，见 tests/platform/paths.win32.test.ts 文件头）。
import { describe, it, expect } from 'vitest';
import { shellToolDescription } from '../../../src/main/agent/tools/shell-tools';

describe('shellToolDescription', () => {
  it('win32 + Windows PowerShell 5.1：串联用 ;，明确不支持 &&', () => {
    const d = shellToolDescription('win32', 'powershell.exe');
    expect(d).toContain('Windows PowerShell 5.1');
    expect(d).toContain('串联用 ;');
    expect(d).toContain('不支持 &&');
    // 5.1 文案不得混入 7 的事实（否则两分支互换测试仍绿）
    expect(d).not.toContain('PowerShell 7');
  });

  it('win32 + pwsh 7：明确支持 &&', () => {
    const d = shellToolDescription('win32', 'pwsh.exe');
    expect(d).toContain('PowerShell 7（pwsh.exe）');
    expect(d).toContain('支持 &&');
    // 关键回归锁：把 pwsh 与 powershell.exe 两支文案互换，本用例必须变红
    expect(d).not.toContain('不支持');
    expect(d).not.toContain('Windows PowerShell 5.1');
  });

  it('win32 + 未探测：说明回退到 powershell.exe，并保留版本自检指引', () => {
    const d = shellToolDescription('win32', null);
    expect(d).toContain('$PSVersionTable.PSVersion');
    // 未探测时 sandbox/index.ts 的 win32 分支实际回退到系统自带 powershell.exe
    expect(d).toContain('回退到');
    expect(d).toContain('powershell.exe');
    expect(d).toContain('node / python / npm / git 可直接调用');
  });

  it('win32 未知 shell 值（如 cmd.exe）与未探测同文案', () => {
    expect(shellToolDescription('win32', 'cmd.exe')).toBe(shellToolDescription('win32', null));
  });

  it('win32 三种形态都写清写文件用无 BOM UTF-8，并警示不要用 >', () => {
    for (const s of ['powershell.exe', 'pwsh.exe', null] as const) {
      const d = shellToolDescription('win32', s);
      expect(d).toContain('UTF8Encoding');
      expect(d).toContain('不要用');
    }
  });

  it('win32 三形态都不携带 POSIX 专属断言（/tmp、ps/kill/lsof、& 后台、LaunchServices）', () => {
    for (const s of ['powershell.exe', 'pwsh.exe', null] as const) {
      const d = shellToolDescription('win32', s);
      for (const banned of ['/tmp', 'lsof', 'pkill', 'LaunchServices', '& 启动', '只传 PATH/HOME']) {
        expect(d, `win32/${String(s)} 不应包含 ${banned}`).not.toContain(banned);
      }
      // 反过来必须说清 Windows 的真实姿态：无 OS 沙箱
      expect(d).toContain('Windows 无 OS 沙箱');
    }
  });

  it('env 白名单提示按平台陈述真实变量名（win32 清单里没有 HOME）', () => {
    const win = shellToolDescription('win32', 'pwsh.exe');
    expect(win).toContain('Path / PATHEXT');
    expect(win).not.toContain('只传 PATH/HOME');
    const posix = shellToolDescription('linux', null);
    expect(posix).toContain('只传 PATH/HOME');
  });

  it('posix：不提 PowerShell / BOM，且声明支持 &&', () => {
    const d = shellToolDescription('linux', null);
    expect(d).not.toContain('PowerShell');
    expect(d).toContain('&&');
  });

  // 逐字快照锁（沙箱「默认放行、只拒核心」设计 §8.1，2026-12-19）：posix 文本自此
  // 按平台分开——linux 与 darwin 只在 macOS 事实那一段不同。win32 拆分不得削弱
  // posix 文本（顺序与措辞均不动）。
  it('linux：公共段逐字', () => {
    const expected = [
      '在 workspace 根目录执行 shell 命令',
      '（受 OS 沙箱约束：读全盘但凭据目录不可读；能写哪里取决于设置里的「文件写入范围」——「仅工作空间」时只能写 workspace 与临时目录，「整台电脑」时可写绝大多数位置、系统目录与凭据目录除外，命令结果里 sandbox 一行带 /fdw 即为「整台电脑」；网络出站按沙箱设置双态——永久允许（默认）/拒绝）。需要打开网页时用 browser_navigate 等浏览器工具。',
      '默认在前台等待 30s（timeoutMs 可调，最长 120s）；到点还没结束不会杀进程，而是转入后台并返回编号——之后用 bgId 读取它的后续输出与退出状态。不会自行结束的命令（服务、dev server、watch）和已知很耗时的命令，直接传 run_in_background: true。stdout+stderr 每次各截断 10KB。退出码非 0 不抛错。每条命令独立 shell，cd 不持久。',
      'bash 启动的所有进程（含 & 启动的后台进程与转入后台的命令）都在本回合内有效，回合结束时由平台统一回收；要留到后续回合的服务用 process_keep 保留——不要依赖未经保留的后台服务（下回合需重启）。',
      '支持 && 串联；外部程序从 PATH 解析——PATH 已并入用户登录 shell 的工具链目录（如 sdkman、homebrew），出现 command not found 通常确属未安装而非工具链不可见。',
      '环境变量是受限白名单：只传 PATH/HOME 等基础变量，不要依赖 PATH 以外的自定义变量（自设的 API key 等取不到，需要时走专用工具）。',
    ].join('');
    expect(shellToolDescription('linux', null)).toBe(expected);
  });

  it('darwin：在 linux 文本的基础上多一段 macOS 事实，位置在进程生命周期段之后', () => {
    const darwinFacts = 'macOS 沙箱内 ps、sudo、top 等 setuid 程序与 launchctl 不可用：查自己启动的进程用 process_list，也可以用 pgrep 或 lsof。可以给自己启动的子进程发信号（如 kill $!）；给沙箱外的进程发信号会被拒。自启动位置（LaunchAgents 与 shell 启动文件）不可写，需要改动请交给用户。不能用 osascript 让其它应用替你干活。让系统打开应用、文件或网页（open、code 等）需要用户同意：先用 request_open_external 申请；命令结果 sandbox 一行带 /open 即为已同意；未同意时 open 会失败，code 等命令行可能没有任何报错。';
    expect(shellToolDescription('darwin', null)).toBe(shellToolDescription('linux', null).replace('支持 && 串联；', `${darwinFacts}支持 && 串联；`));
  });

  it('darwin 描述含「打开外部应用需要用户同意」申请指引那一句；linux 与 win32 描述不含（逐字不变）', () => {
    const sentence = '让系统打开应用、文件或网页（open、code 等）需要用户同意：先用 request_open_external 申请；命令结果 sandbox 一行带 /open 即为已同意；未同意时 open 会失败，code 等命令行可能没有任何报错。';
    const darwin = shellToolDescription('darwin', null);
    expect(darwin.endsWith(sentence)).toBe(false); // 段落后面还跟着「支持 && 串联…」与 env 白名单提示
    expect(darwin).toContain(sentence);
    const linux = shellToolDescription('linux', null);
    expect(linux).not.toContain(sentence);
    expect(linux).not.toContain('request_open_external');
    for (const s of ['powershell.exe', 'pwsh.exe', null] as const) {
      const d = shellToolDescription('win32', s);
      expect(d).not.toContain(sentence);
      expect(d).not.toContain('request_open_external');
    }
  });

  it('posix 不再有三处与事实不符的说法', () => {
    for (const p of ['linux', 'darwin'] as const) {
      const d = shellToolDescription(p, null);
      expect(d).not.toContain('LaunchServices');
      expect(d).not.toContain('必失败');
      expect(d).not.toContain('仅可写 workspace 与 /tmp');
    }
    expect(shellToolDescription('linux', null)).not.toContain('osascript');
    expect(shellToolDescription('linux', null)).not.toContain('launchctl');
  });

  it('三平台共有段都讲了转后台与显式后台，且 win32 仍不携带 POSIX 专属断言', () => {
    for (const [p, s] of [['linux', null], ['darwin', null], ['win32', 'pwsh.exe'], ['win32', null]] as const) {
      const d = shellToolDescription(p, s);
      expect(d).toContain('转入后台并返回编号'); expect(d).toContain('run_in_background: true'); expect(d).toContain('bgId');
    }
    expect(shellToolDescription('win32', 'pwsh.exe')).not.toContain('& 启动');
  });
});
