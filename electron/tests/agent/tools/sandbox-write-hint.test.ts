// electron/tests/agent/tools/sandbox-write-hint.test.ts
// 检测通用化（spec 2026-10-03 §5.2）：detectWriteBlocked（HOME 特征降级为提取辅助）
// + extractBlockedPaths（实录语料）+ normalizeGrantDirs（显示即所授归一）+ 通用文案。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectWriteBlocked,
  decideWriteBlock,
  extractBlockedPaths,
  isDirCovered,
  normalizeGrantDirs,
  splitProtectedPaths,
  WRITE_BLOCKED_HINT,
  PROTECTED_WRITE_HINT,
} from '../../../src/main/agent/tools/sandbox-write-hint';
import { autostartProtectedPaths } from '../../../src/main/sandbox/policy';

// 2026-10-03 hello-rust 会话实录（seq 964 形态）：cargo 错误全在 stdout、带完整路径
const CARGO_STDOUT = [
  '    Updating crates.io index',
  'error: failed to download `fastrand v2.5.0`',
  '',
  'Caused by:',
  '  failed to open /Users/tester/.cargo/registry/cache/index.crates.io-6f17d22bba15001f/fastrand-2.5.0.crate',
  '',
  'Caused by:',
  '  Operation not permitted (os error 1)',
].join('\n');

describe('detectWriteBlocked（通用化，spec §5.2）', () => {
  it('cargo 实录：stdout-only EPERM + 路径 → 触发（原 P0 形态回归锁）', () => {
    expect(detectWriteBlocked('seatbelt/net-on', '', CARGO_STDOUT)).toBe(true);
  });

  it('cp stderr EPERM（非 HOME 路径）→ 触发（通用化：HOME 特征不再是必要条件）', () => {
    expect(
      detectWriteBlocked('bwrap/net-on', 'cp: /opt/local/lib/x.txt: Operation not permitted', ''),
    ).toBe(true);
  });

  it('非沙箱 tag 不触发；无写拒绝签名不触发', () => {
    expect(detectWriteBlocked('win-powershell', '', CARGO_STDOUT)).toBe(false);
    expect(detectWriteBlocked('unsandboxed:reason', 'Operation not permitted', '')).toBe(false);
    expect(detectWriteBlocked('seatbelt/net-on', 'some noise', '')).toBe(false);
  });

  it('stderr 签名保持触发（seatbelt + EPERM）', () => {
    expect(
      detectWriteBlocked('seatbelt/net-off', 'error: Permission denied (os error 13)', ''),
    ).toBe(true);
  });

  // 2026-11-30 验收实录：设置已是「整台电脑」（tag 带 /fdw），子 agent 跑 `ls -la ~`
  // 撞到受保护的 .ssh / .kube 读遮蔽，输出 EPERM → 被误判成写拦截，弹了两张
  // 「写授权」卡并挂起命令 66 秒。全盘写域下剩余拒绝只可能是不可授予的受保护路径，
  // 授权卡没有可授予对象——不得触发。
  it('full-disk 写域（tag 带 /fdw）：受保护路径的 EPERM 不触发写拦截', () => {
    const stderr = 'ls: .ssh: Operation not permitted\nls: .kube: Operation not permitted';
    expect(detectWriteBlocked('seatbelt/net-on/fdw', stderr, '')).toBe(false);
    expect(detectWriteBlocked('seatbelt/net-off/fdw', '', stderr)).toBe(false);
  });

  it('confined 写域同输出仍触发（既有行为不回归）', () => {
    const stderr = 'ls: .ssh: Operation not permitted\nls: .kube: Operation not permitted';
    expect(detectWriteBlocked('seatbelt/net-on', stderr, '')).toBe(true);
  });
});

describe('extractBlockedPaths（spec §5.2 路径提取器）', () => {
  it('cargo 实录：提取 ~/.cargo/registry/... crate 路径', () => {
    const paths = extractBlockedPaths('cargo build', '', CARGO_STDOUT);
    expect(paths).toContain('/Users/tester/.cargo/registry/cache/index.crates.io-6f17d22bba15001f/fastrand-2.5.0.crate');
  });

  it('cp stderr：提取错误行路径', () => {
    expect(extractBlockedPaths('cp a /opt/x', 'cp: /opt/x: Operation not permitted', ''))
      .toContain('/opt/x');
  });

  it('无路径错误 → 空数组（降级路径语料）', () => {
    expect(extractBlockedPaths('something', 'Operation not permitted', '')).toEqual([]);
  });

  it('去重 + 上限 3', () => {
    const many = [
      'failed to open /a/1: Operation not permitted',
      'failed to open /b/2: denied',
      'cannot create /c/3: error',
      'failed /d/4: error',
    ].join('\n');
    const out = extractBlockedPaths('x', many, '');
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);
  });
});

describe('normalizeGrantDirs（spec §5.2 归一：显示即所授）', () => {
  const home = os.homedir();

  it('HOME 下路径归并到 HOME 第一级（~/.cargo/registry/x → ~/.cargo）', () => {
    expect(normalizeGrantDirs([path.join(home, '.cargo/registry/cache/a.crate')], home))
      .toEqual([path.join(home, '.cargo')]);
  });

  it('非 HOME 路径取最近存在祖先（/tmp 必存在；realpath 一致化——darwin 为 /private/tmp）', () => {
    expect(normalizeGrantDirs(['/tmp/momo-sb-123/a/b/c.sb'], '/nonexistent-home'))
      .toEqual([fs.realpathSync('/tmp')]);
  });

  it('安全归一（终审 C1）：symlink 候选解析为真实目标——显示=所授=存储', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hint-sym-'));
    try {
      const realDir = path.join(tmp, 'real-target');
      fs.mkdirSync(realDir);
      const link = path.join(tmp, 'pass');
      fs.symlinkSync(realDir, link);
      const out = normalizeGrantDirs([path.join(link, 'x.crate')], home);
      expect(out).toEqual([fs.realpathSync(realDir)]); // 不是 link 字面串
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安全归一（终审 C1）：.. 段词法消解后再展示——不授含 .. 的原始串', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hint-dot-'));
    try {
      const a = path.join(tmp, 'a');
      fs.mkdirSync(a);
      // tmp/a/../a 深路径 statSync 命中 tmp/a（含 ..）→ 归一后必须等于 realpath(tmp/a)
      const out = normalizeGrantDirs([path.join(a, '..', 'a', 'f.crate')], '/nonexistent-home');
      expect(out).toEqual([fs.realpathSync(a)]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安全归一（终审 I4）：文件命中不算目录——上溯到目录；系统根目录拒绝', () => {
    // /bin/ls 是存在文件：候选 /bin/ls 不应原样授权，上溯 /bin 是系统根 → 拒绝
    const out1 = normalizeGrantDirs(['/bin/ls'], '/nonexistent-home');
    expect(out1).toEqual([]);
    // 系统根目录（/, /etc, /usr, /usr/bin 精确命中）拒绝
    expect(normalizeGrantDirs(['/etc/hosts2/deep/x'], '/nonexistent-home')).toEqual([]);
    // /usr/local（非系统根黑名单项）放行——homebrew 等合法场景
    fs.mkdirSync('/usr/local', { recursive: true }); // 幂等（宿主已存在）
    expect(normalizeGrantDirs(['/usr/local/foo/bar'], '/nonexistent-home')).toEqual(['/usr/local']);
  });

  it('HOME 一级天然去重 + 上限 3', () => {
    const out = normalizeGrantDirs([
      path.join(home, '.cargo/registry/a'),
      path.join(home, '.cargo/git/db/b'),
      path.join(home, '.rustup/toolchains/c'),
      path.join(home, '.go/d'),
    ], home);
    expect(out).toEqual([
      path.join(home, '.cargo'),
      path.join(home, '.rustup'),
      path.join(home, '.go'),
    ]);
  });
});

describe('WRITE_BLOCKED_HINT 文案（spec hard-gate §9 三态文案）', () => {
  it('新前缀句 + 授权卡指引 + 放行/拒绝双态交代 + 反绕过双要素', () => {
    // 前缀句——开场警告 + 沙箱拦截措辞必须保留
    expect(WRITE_BLOCKED_HINT).toContain('⚠');
    expect(WRITE_BLOCKED_HINT).toContain('工作空间外路径写入被沙箱拦截');
    // 授权卡引导 + 放行后自动重试承诺（硬门控新增：自动重试非自由探索）
    expect(WRITE_BLOCKED_HINT).toContain('授权');
    expect(WRITE_BLOCKED_HINT).toContain('用户放行后本命令会自动重试');
    // 拒绝三态——明确告知 LLM 等待期间被拒会收到拒绝结果（避免 LLM 重试同一目标）
    expect(WRITE_BLOCKED_HINT).toContain('用户拒绝时');
    expect(WRITE_BLOCKED_HINT).toContain('拒绝结果');
    // 反绕过双要素：禁止缓存重定向 + 禁止等待期间另寻写入路径
    expect(WRITE_BLOCKED_HINT).toContain('请勿用临时目录或缓存重定向绕过');
    expect(WRITE_BLOCKED_HINT).toContain('也勿在等待期间尝试其他写入路径');
  });
});

// === F6（2026-10-14 后台链授权卡死根因）：workspace 相对路径写目标提取 ===
// 真机形态：`mkdir: out: Operation not permitted`（相对路径）——旧 PATH_TOKEN
// 只认绝对路径 → 提取空 → 卡「未能定位」+ 拒绝记忆键塌缩。
describe('extractBlockedPaths 相对路径 + cwd 语境（F6）', () => {
  it('工具错误行相对路径 + cwd → 归一为绝对路径', () => {
    const out = extractBlockedPaths(
      'mkdir -p out/build',
      'mkdir: out: Operation not permitted',
      '',
      '/ws/dape',
    );
    expect(out).toEqual(['/ws/dape/out']);
  });

  it('绝对路径形态不回归（旧行为保持）', () => {
    const out = extractBlockedPaths(
      'x',
      'mkdir: /Users/u/.cache/pip: Operation not permitted',
    );
    expect(out).toEqual(['/Users/u/.cache/pip']);
  });

  it('相对路径无 cwd → 跳过（不伪造）', () => {
    const out = extractBlockedPaths('mkdir -p out', 'mkdir: out: Operation not permitted');
    expect(out).toEqual([]);
  });

  it('sed 临时文件形态（Read-only file system）+ 多行混合', () => {
    const out = extractBlockedPaths(
      'sed -i s/a/b/ src/main.ts',
      "ls: ok\nsed: couldn't open temporary file out/sedXYZ: Read-only file system",
      '',
      '/ws/proj',
    );
    // sed 报的是临时文件全路径（提取层给确切目标；目录上溯由 normalizeGrantDirs 负责）
    expect(out).toEqual(['/ws/proj/out/sedXYZ']);
  });

  // 整分支评审修复波 A11（2026-12-22，控制者裁定）：Node 的报错行是
  // `Error: EPERM: operation not permitted, open '<路径>'`——`<错误码>:` 的形态。工具错误格式（`<路径>: <errno>`）
  // 的捕获把 `Error` 当成了冒号前的路径，带 cwd 时按工作空间归一成 <cwd>/Error：自启动位置写失败时
  // protectedOnly 判不成（给工作空间目录弹卡而不是附固定提示），普通路径写失败时多出一个授权目录。
  // errno 词后面紧跟冒号的是错误码、不是行尾文案——不当成工具错误格式，路径交给后面的绝对路径 token
  // 提取（引号里的那一个）。上面 mkdir / sed 两条是真工具错误形态，提取结果不变。
  it('Node 形态（Error: EPERM: operation not permitted, open \'<路径>\'）只提出引号里的路径——不把 Error 当成相对路径', () => {
    const err = "Error: EPERM: operation not permitted, open '/Users/u/.zshrc'\n    at Object.openSync (node:fs:597:3)";
    expect(extractBlockedPaths('', err, '', '/ws')).toEqual(['/Users/u/.zshrc']);
    // mkdir / rename 形态同理（rename 的两端都提）
    expect(extractBlockedPaths('', "Error: EPERM: operation not permitted, mkdir '/Users/u/.config/fish'", '', '/ws'))
      .toEqual(['/Users/u/.config/fish']);
    expect(
      extractBlockedPaths('', "Error: EPERM: operation not permitted, rename '/Users/u/.config/fish' -> '/Users/u/fish.orig'", '', '/ws'),
    ).toEqual(['/Users/u/.config/fish', '/Users/u/fish.orig']);
  });
});

// === 2026-10-15 会话验收 P1-3 回归锁：授权覆盖子路径语义（与 OS 沙箱 subpath 对齐）===
describe('isDirCovered（授权目录覆盖判定）', () => {
  it('精确命中', () => {
    expect(isDirCovered('/private/tmp', ['/private/tmp'])).toBe(true);
  });
  it('子路径命中（授权父目录覆盖其下路径——旧成员判定此处 false，P1-3 根因）', () => {
    expect(isDirCovered('/private/tmp/momo-grant-live', ['/private/tmp'])).toBe(true);
    expect(isDirCovered('/private/tmp/a/b/c.txt', ['/private/tmp'])).toBe(true);
  });
  it('非子路径不命中（前缀字符串陷阱：/private/tmp-x 不是 /private/tmp 子路径）', () => {
    expect(isDirCovered('/private/tmp-x', ['/private/tmp'])).toBe(false);
    expect(isDirCovered('/private/var/tmp', ['/private/tmp'])).toBe(false);
  });
  it('空授权清单恒 false', () => {
    expect(isDirCovered('/anything', [])).toBe(false);
  });
});

// === 2026-12-19 设计 §5.3：自启动位置写失败不弹授权卡 ===
// LaunchAgents / shell 启动文件两种写域下都拒写、没有授权出口——授权卡放不开它，
// 弹了只会空转到轮次上限。不带 tag 的核心是 splitProtectedWrite（提取 → 剔 → 归一 →
// 空判），带 tag 的封装是 decideWriteBlock；子进程三处收尾与主进程迟到兜底都经它们
//（「只住在一处」由文末的源码读取型锁钉住）。接入处的真跑锁见 shell-tools.test.ts、
// shell-background.test.ts、tests/sandbox/write-blocked-emit.test.ts。
describe('splitProtectedPaths / decideWriteBlock（自启动位置不弹卡，设计 §5.3）', () => {
  const PROTECTED = ['/h/Library/LaunchAgents', '/h/.zshrc'];

  it('splitProtectedPaths：文件与前缀命中，其余留给授权', () => {
    expect(splitProtectedPaths(['/h/.zshrc', '/h/Library/LaunchAgents/x.plist', '/h/.cargo/registry/a'], PROTECTED))
      .toEqual({ others: ['/h/.cargo/registry/a'], protectedHit: true });
    expect(splitProtectedPaths(['/h/.zshrc.bak', '/h/Library/Caches'], PROTECTED))
      .toEqual({ others: ['/h/.zshrc.bak', '/h/Library/Caches'], protectedHit: false });
  });

  it('只含自启动位置 → 不弹卡（confined 与 full-disk 的 tag 都判 protectedOnly；错误行自带的 /bin/bash 是系统根噪声，不算普通路径）', () => {
    const err = `/bin/bash: /h/.zshrc: Operation not permitted`;
    for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
      expect(decideWriteBlock(tag, 'true >> ~/.zshrc', err, '', '/ws', '/h'))
        .toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });

  // 2026-12-21 控制者裁定（评审前的正确性修复）：protectedOnly 只在沙箱化 tag 下成立。
  // 提示针对的是沙箱拒绝；宽松模式（unsandboxed:*）下没有沙箱，同样的 EPERM 是真实的
  // 文件系统权限——附「沙箱始终不允许 Agent 写入」是假话。修复前这条返回 protectedOnly: true。
  it('非沙箱 tag（宽松模式）→ 同样的输出不算 protectedOnly：没有沙箱，EPERM 是真实权限，不附提示', () => {
    expect(decideWriteBlock('unsandboxed:x', 'true >> ~/.zshrc', '/bin/bash: /h/.zshrc: Operation not permitted', '', '/ws', '/h'))
      .toEqual({ blocked: false, dirs: [], protectedOnly: false });
  });

  // 2026-12-21 评审修复：LaunchAgents 目录形态。.zshrc 文件形态对「先剔再归一」的顺序不敏感
  //（归一成 /h/.zshrc 后仍精确命中清单），目录形态归一后会变成可授权的 /h/Library——只有
  // 先剔再归一才判得成 protectedOnly。顺序被改掉的变异只让这一条红、文件形态用例照绿。
  it('LaunchAgents 目录形态同样只算 protectedOnly（归一后会变成可授权的 /h/Library——必须先剔再归一）', () => {
    const err = `mkdir: /h/Library/LaunchAgents/x.plist: Operation not permitted`;
    for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
      expect(decideWriteBlock(tag, 'mkdir -p ~/Library/LaunchAgents', err, '', '/ws', '/h'))
        .toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });

  // 2026-12-26 自启动清单扩充：新条目在提示侧同样先剔除再归一（不弹卡）；邻居路径照常留给授权。
  it('新增自启动条目：splitProtectedPaths 命中、邻居不命中、decideWriteBlock 判 protectedOnly', () => {
    const home = '/h';
    for (const rel of ['.curlrc', '.inputrc', '.config/fish/functions', '.config/fish/completions', '.config/fish/functions/evil.fish', '.config/fish/completions/evil.fish']) {
      const p = `${home}/${rel}`;
      expect(splitProtectedPaths([p], autostartProtectedPaths(home)), p).toEqual({ others: [], protectedHit: true });
    }
    for (const rel of ['.curlrc.bak', '.inputrc.bak', '.config/fish/momo-newdir']) {
      const p = `${home}/${rel}`;
      expect(splitProtectedPaths([p], autostartProtectedPaths(home)), p).toEqual({ others: [p], protectedHit: false });
    }
    const cases: Array<[string, string]> = [['.curlrc', 'echo x >> ~/.curlrc'], ['.config/fish/functions/evil.fish', 'echo x > ~/.config/fish/functions/evil.fish']];
    for (const [rel, cmd] of cases) {
      const err = `/bin/bash: /h/${rel}: Operation not permitted`;
      expect(decideWriteBlock('seatbelt/net-on', cmd, err, '', '/ws', '/h')).toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });

  it('混有普通路径 → 只对普通路径弹卡', () => {
    const err = '/bin/bash: /h/.zshrc: Operation not permitted\ncp: /h/.cargo/registry/a: Operation not permitted';
    expect(decideWriteBlock('seatbelt/net-on', 'cp x ~/.cargo/registry/a', err, '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: ['/h/.cargo'], protectedOnly: false });
  });

  // 整分支评审修复波 A10（2026-12-22，控制者裁定）：bash 侧与文件写侧同一判法。APFS 归一化不敏感——家目录名
  // 含可分解字符时 HOME 取 NFC、路径用 NFD 拼写（或反过来）是同一个目录；提示层此前只做精确比较，另一种拼写
  // 的自启动路径认不出，写失败照常走授权卡（授权卡放不开它，只会空转到轮次上限）。darwin 上两侧归一到 NFC
  // 再比（与 isProtectedWritePath 同一个 nfcIfDarwin）；linux / win32 不归一——按平台写条件期望，不 mock。
  it('NFD 拼写的自启动路径 → 同样只算 protectedOnly（darwin）；linux / win32 精确比较，不命中', () => {
    const nfcHome = '/Users/café';
    const nfdHome = nfcHome.normalize('NFD');
    expect(nfdHome).not.toBe(nfcHome); // 前提：确实是两种拼写
    const tags = ['seatbelt/net-on', 'seatbelt/net-on/fdw'] as const;
    // 清单按 NFC 的 home 建、错误行里的路径用 NFD 拼写——文件形态与目录形态
    for (const err of [
      `/bin/bash: ${nfdHome}/.zshrc: Operation not permitted`,
      `mkdir: ${nfdHome}/Library/LaunchAgents/x.plist: Operation not permitted`,
    ]) {
      for (const tag of tags) {
        const d = decideWriteBlock(tag, 'true >> ~/.zshrc', err, '', '/ws', nfcHome);
        if (process.platform === 'darwin') {
          expect(d, `${tag}：${err}`).toEqual({ blocked: false, dirs: [], protectedOnly: true });
        } else {
          expect(d.protectedOnly, `${tag}：${err}`).toBe(false);
          expect(d.blocked, `${tag}：${err}`).toBe(true);
        }
      }
    }
    // 反方向：清单按 NFD 的 home 建、路径用 NFC 拼写
    for (const tag of tags) {
      expect(decideWriteBlock(tag, 'true >> ~/.zshrc', `/bin/bash: ${nfcHome}/.zshrc: Operation not permitted`, '', '/ws', nfdHome).protectedOnly)
        .toBe(process.platform === 'darwin');
    }
    // splitProtectedPaths 的 others 保留原拼写（归一化只用于比较）
    expect(splitProtectedPaths([`${nfdHome}/.cargo/registry/a`], [`${nfcHome}/.zshrc`]))
      .toEqual({ others: [`${nfdHome}/.cargo/registry/a`], protectedHit: false });
  });

  // 整分支评审修复波 A11（2026-12-22，控制者裁定）：bash 里跑 node / python 之外的 Node 系工具时，报错行是
  // `Error: EPERM: operation not permitted, open '<路径>'`。修前提取器把 `Error` 当成相对路径、按 cwd 归一成
  // <cwd>/Error——自启动位置写失败时 protectedOnly 判不成（给工作空间目录弹卡而不是附固定提示），普通路径写
  // 失败时授权目录里多出工作空间。cwd 用磁盘上真实存在的临时目录：归一时上溯到它才停——生产里的工作空间
  // 目录就是存在的，不存在的 cwd 会让这条误提取在归一处被系统根拒绝清单吞掉、看不出来。
  it('Node 形态的报错行：自启动位置 → 只算 protectedOnly；普通路径 → 只对那个路径弹卡（不多出 <cwd>/Error）', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hint-node-'));
    const nodeErr = (target: string): string => `Error: EPERM: operation not permitted, open '${target}'`;
    try {
      for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
        expect(decideWriteBlock(tag, 'node -e "…"', nodeErr('/h/.zshrc'), '', cwd, '/h'), tag)
          .toEqual({ blocked: false, dirs: [], protectedOnly: true });
      }
      // 普通路径：照常弹卡，授权目录只有它归一后的那一个——没有 <cwd>/Error 归出来的工作空间
      expect(decideWriteBlock('seatbelt/net-on', 'node -e "…"', nodeErr('/h/.cargo/registry/a'), '', cwd, '/h'))
        .toEqual({ blocked: true, dirs: ['/h/.cargo'], protectedOnly: false });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // 残留修复 R2（2026-12-22，整分支评审修复波留下的回归）：祖先目录的内核拒绝没有提示层对应面。整分支
  // 评审修复波 A1 起 profile 对条目的真祖先目录（~、~/Library、~/.config、~/.config/fish）各有一条 literal 写 deny
  // （堵目录改名落位）——对这四个目录自身的操作（mkdir ~/.config、xattr -w … ~/.config、touch ~、chmod ~）被内核
  // 拒绝，报错行给的是祖先路径。提示层此前只认「等于条目或在条目之下」，祖先路径判成普通越界 → 默认写域下弹
  // ~/.config 或 ~ 的授权卡；用户放行后 allow 排在 literal deny 之前、仍 EPERM，空转到轮次上限——一张放不开的
  // 死卡（修前〔A1 之前〕这张卡放得开）。修法：splitProtectedPaths 加反向规则——归一后的路径是条目的真祖先也算
  // 受保护（与文件写侧 isProtectedWritePath 的反向规则同一判法，tests/sandbox/policy.test.ts 的同步锁）。报错行
  // 是真实 seatbelt 下的原样（fix-wave-evidence/r2-probe-before.log）。
  it('祖先目录形态：mkdir / xattr / touch / chmod 对 ~ 与 ~/.config 的报错行 → 只算 protectedOnly（两种写域的 tag）；非沙箱 tag 不算', () => {
    const errs = [
      'mkdir: /h/.config: Operation not permitted',
      "xattr: [Errno 1] Operation not permitted: '/h/.config'",
      'touch: /h: Operation not permitted',
      'chmod: Unable to change file mode on /h: Operation not permitted',
      "xattr: [Errno 1] Operation not permitted: '/h'",
    ];
    for (const err of errs) {
      for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
        expect(decideWriteBlock(tag, 'mkdir ~/.config', err, '', '/ws', '/h'), `${tag}：${err}`)
          .toEqual({ blocked: false, dirs: [], protectedOnly: true });
      }
    }
    // 负控制：宽松模式下同样的输出不算 protectedOnly（没有沙箱，EPERM 是真实权限，不附提示）
    expect(decideWriteBlock('unsandboxed:x', 'mkdir ~/.config', errs[0]!, '', '/ws', '/h'))
      .toEqual({ blocked: false, dirs: [], protectedOnly: false });
  });

  // `cp -Rp src/. ~/` 的报错行是 `cp: utimensat: <home>/.: Operation not permitted`——路径带 `.` 段。
  // 比较前词法消解（path.resolve）才等于家目录、命中反向规则；不消解的话原样拼写落到归一处变成可授权的 ~，
  // 弹的就是 ~ 的死卡。others 保留原拼写（归一化只用于比较）。
  it('带 . 段的祖先路径（<home>/.）比较前词法归一 → 同样命中；splitProtectedPaths 的 others 保留原拼写', () => {
    for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
      expect(decideWriteBlock(tag, 'cp -Rp src/. ~/', 'cp: utimensat: /h/.: Operation not permitted', '', '/ws', '/h'), tag)
        .toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
    expect(splitProtectedPaths(['/h/.', '/h/./'], ['/h/.zshrc']))
      .toEqual({ others: [], protectedHit: true });
    // 四个祖先目录逐个命中（清单按 /h 建）；条目之下的路径仍是正向命中、与条目无关的照常留给授权
    for (const p of ['/h', '/h/Library', '/h/.config', '/h/.config/fish', '/h/Library/LaunchAgents', '/h/.zshrc']) {
      expect(splitProtectedPaths([p], autostartProtectedPaths('/h')), p).toEqual({ others: [], protectedHit: true });
    }
    for (const p of ['/h/dev', '/h/.config/foo', '/h/.config/f', '/h/L', '/h/.zshrc.bak', '/h/Library/Caches']) {
      expect(splitProtectedPaths([p], autostartProtectedPaths('/h')), p).toEqual({ others: [p], protectedHit: false });
    }
    // 普通路径带 . 段：others 保留原拼写、留给归一（不因比较用的归一而改写）
    expect(splitProtectedPaths(['/h/.cargo/registry/a'], ['/h/.zshrc']))
      .toEqual({ others: ['/h/.cargo/registry/a'], protectedHit: false });
  });

  it('祖先路径混有普通路径 → 只对普通路径弹卡（dirs 里没有祖先目录）', () => {
    const err = 'mkdir: /h/.config: Operation not permitted\ncp: /h/.cargo/registry/a: Operation not permitted';
    expect(decideWriteBlock('seatbelt/net-on', 'mkdir -p ~/.config && cp x ~/.cargo/registry/a', err, '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: ['/h/.cargo'], protectedOnly: false });
    // 家目录自身混有普通路径同样：~ 不进 dirs
    const errHome = 'touch: /h: Operation not permitted\ncp: /h/.cargo/registry/a: Operation not permitted';
    expect(decideWriteBlock('seatbelt/net-on', 'touch ~ && cp x ~/.cargo/registry/a', errHome, '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: ['/h/.cargo'], protectedOnly: false });
    // 祖先目录之下的普通路径不是祖先——照常弹卡（卡是 ~/.config，放行后子项写得进）。反向规则落地后「先剔再归一」
    // 仍不可换：这条路径归一后就是 HOME 第一级的 /h/.config、本身是祖先，先归一的话它被当成自启动位置剔掉、不弹卡
    expect(decideWriteBlock('seatbelt/net-on', 'mkdir ~/.config/momo-probe', 'mkdir: /h/.config/momo-probe: Operation not permitted', '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: ['/h/.config'], protectedOnly: false });
  });

  it('签名命中但提取不到路径 → 行为不变（blocked、dirs 空）', () => {
    expect(decideWriteBlock('seatbelt/net-on', 'make', 'Operation not permitted', '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: [], protectedOnly: false });
  });

  it('未命中签名 → 全空', () => {
    expect(decideWriteBlock('seatbelt/net-on', 'ls', '', 'ok', '/ws', '/h'))
      .toEqual({ blocked: false, dirs: [], protectedOnly: false });
  });

  it('PROTECTED_WRITE_HINT 文案', () => {
    expect(PROTECTED_WRITE_HINT).toContain('自启动位置');
    expect(PROTECTED_WRITE_HINT).toContain('告诉用户');
    expect(PROTECTED_WRITE_HINT).toContain('不要换路径');
  });
});

// === 2026-12-21 评审修复：判定只住在一处（源码读取型锁，先例 win-process-registry.test.ts 的「两端契约」）===
// 评审发现：子进程与主进程的两处调用点各拼了一份「提取 → 剔 → 归一 → 空判」，与
// decideWriteBlock 的函数体逐字同形——任何一份单独演化都无声（LaunchAgents 目录形态下
// 顺序被换掉，当时的全部锁照绿）。收敛成 splitProtectedWrite 之后用这把锁钉住：自启动
// 位置剔除的两个原语（splitProtectedPaths / autostartProtectedPaths）只许在判定模块与
// 清单模块（permissions/protected-configs.ts 的定义与派生、policy.ts 的 buildPolicy）里被调，调用点一律经 splitProtectedWrite /
// decideWriteBlock。新增合法调用点要同步改 ALLOWED。
// 文件写侧用的是 policy.ts 里的 isProtectedWritePath——叶子模块，import 不了本文件（会成环），
// 由 WorkspaceFS 的写模式调用；命中规则在那里另有一份，两份由 tests/sandbox/policy.test.ts 的
// 同步锁钉成同一个答案。
describe('判定只住在一处（源码读取型锁）', () => {
  const SRC_MAIN = path.resolve(__dirname, '../../../src/main');
  /** 允许直接调原语的文件：判定模块本体、清单叶子及 buildPolicy */
  const ALLOWED = new Set(['agent/tools/sandbox-write-hint.ts', 'sandbox/policy.ts', 'sandbox/permissions/protected-configs.ts']);
  const PRIMITIVES = ['splitProtectedPaths(', 'autostartProtectedPaths('];

  function listTs(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) return listTs(full);
      return ent.name.endsWith('.ts') ? [full] : [];
    });
  }

  it('调用点不得直接调剔除原语——只经 splitProtectedWrite / decideWriteBlock', () => {
    const offenders: string[] = [];
    for (const file of listTs(SRC_MAIN)) {
      const rel = path.relative(SRC_MAIN, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      // 剥除注释后再找（注释里提到名字不算调用；剥法同 win-process-registry.test.ts）
      const code = fs.readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      for (const prim of PRIMITIVES) {
        if (code.includes(prim)) offenders.push(`${rel}: ${prim}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
