// electron/tests/agent/tools/resource-tools.test.ts
import { describe, it, expect, vi } from 'vitest';
import { ResourceTools } from '../../../src/main/agent/tools/resource-tools';
import { ALL_BUILTIN_TOOLS } from '../../../src/main/agent/tools/catalog';

const fakeOp = (result: unknown) => async (_op: string, _args: Record<string, unknown>) => result;
const mk = (r: unknown) => new ResourceTools(fakeOp(r));

describe('ResourceTools', () => {
  it('十三工具名进目录全集（63 → 64：+ install_skill，技能包安装通道）', () => {
    const names = new ResourceTools(fakeOp(null)).getDefs().map((d) => d.name);
    expect(names).toEqual([
      'resource_list', 'create_agent', 'add_agent_member', 'create_skill', 'install_skill', 'create_mcp', 'create_team', 'list_models',
      'describe_agent', 'update_agent_capabilities', 'update_agent_profile', 'update_skill', 'update_mcp',
    ]);
    for (const n of names) expect(ALL_BUILTIN_TOOLS).toContain(n);
  });

  it('handles 精确匹配七个名', () => {
    const t = mk(null);
    expect(t.handles('create_agent')).toBe(true);
    expect(t.handles('create_agent_v2')).toBe(false);
    expect(t.handles('resource_list')).toBe(true);
    expect(t.handles('list_models')).toBe(true);
    expect(t.handles('list_model')).toBe(false);
  });

  it('execute 映射 op 并 JSON 化结果', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const t = new ResourceTools(async (op, args) => { calls.push([op, args]); return { teamId: 't1' }; });
    const out = await t.execute('create_team', { name: 'X', memberInstanceIds: ['a', 'b'], leaderInstanceId: 'a' }, ctx);
    expect(calls[0]![0]).toBe('createTeam');
    expect(out).toContain('t1');
  });

  it('create_agent description 明示 model 块必填（回归锁：曾仅写「模型缺省」被 agent 读成可省略）', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'create_agent');
    expect(def?.description).toContain('必填');
  });

  it('模型三方契约在工具 description（回归锁：agent 曾把 manifest model.provider 填成供应商名 glm-code 而非平台枚举）', () => {
    const defs = new ResourceTools(fakeOp(null)).getDefs();
    expect(defs.find((d) => d.name === 'create_agent')?.description).toContain('platform 字段');
    expect(defs.find((d) => d.name === 'list_models')?.description).toContain('modelProviderId');
  });

  it('list_models description 引导按 kind 选对话模型（kind 能力位 spec §7.4：服务端不硬过滤，筛选责任在提示词）', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'list_models')!;
    expect(def.description).toContain('kind');
    expect(def.description).toContain('kind=chat');
    // contextWindow / vision 已是 effective 口径（终审 Minor #9）：描述须同步，否则
    // agent 会以为 NULL 列 = 无窗口 / 无视觉
    expect(def.description).toContain('生效值');
  });

  it('无 IPC 通道时干净失败（默认 callOp 无 process.send → 中文 reject）', async () => {
    const t = new ResourceTools(); // 不注入——生产默认 requestResourceOp
    await expect(t.execute('resource_list', {}, ctx)).rejects.toThrow('未建立 IPC 通道');
  });
});

describe('资源管理工具面（spec 2026-11-12 §5）', () => {
  it('五工具齐备且 handles/op 映射正确', () => {
    const tools = new ResourceTools(vi.fn(async () => ({})));
    const names = tools.getDefs().map((d) => d.name);
    for (const n of ['describe_agent', 'update_agent_capabilities', 'update_agent_profile', 'update_skill', 'update_mcp']) {
      expect(names).toContain(n);
      expect(tools.handles(n)).toBe(true);
    }
  });

  it('update_agent_capabilities 的 scope 缺省语义写进 description', () => {
    const def = new ResourceTools(vi.fn(async () => ({}))).getDefs().find((d) => d.name === 'update_agent_capabilities')!;
    expect(def.description).toContain('member');
    expect(def.description).toContain('definition');
  });

  it('update_agent_profile 生效表述与实现一致（F3 条件化 + T6：池内重配置不停机）', () => {
    const def = new ResourceTools(vi.fn(async () => ({}))).getDefs().find((d) => d.name === 'update_agent_profile')!;
    expect(def.description).toContain('若目标是发起者自身（或其定义）则回合结束后自动生效');
    expect(def.description).toContain('其它运行实例池内重配置，下一轮生效');
    // 旧「立即停止（需重启拉起新配置）」表述不得回潮——实现已是池内重配置零停机
    expect(def.description).not.toContain('立即停止');
    expect(def.description).not.toContain('需重启拉起新配置');
  });

  // F3 修复波：create_skill 的口径与 schema 回归锁（台账 L109 / L116）
  it('create_skill schema：category 可选且 type=string、required 只钉 slug/skillMd', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'create_skill')!;
    expect(def.inputSchema.type).toBe('object');
    const props = def.inputSchema.properties as Record<string, { type: string }>;
    expect(props['category']?.type).toBe('string');
    expect(props['slug']?.type).toBe('string');
    expect(props['skillMd']?.type).toBe('string');
    expect(def.inputSchema.required).toEqual(['slug', 'skillMd']);
    expect(def.inputSchema.required).not.toContain('category');
  });

  it('create_skill description 口径：留空沿用旧分类（不再说「留空则为未分类」）、问清归属、结果带生效分类', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'create_skill')!;
    // 问清归属（规格 §6.2 字面要求，台账 L116）
    expect(def.description).toContain('问清归属');
    // 新口径：留空 = 不改动此前的分类；旧口径「留空则为未分类」不得回潮
    expect(def.description).toContain('留空 = 不改动这个 slug 此前的分类');
    expect(def.description).not.toContain('留空则为未分类');
    // 结果带生效分类（agent 的建完报告依据）
    expect(def.description).toContain('category 是生效分类');
    const categoryProp = (def.inputSchema.properties as Record<string, { description: string }>)['category'];
    expect(categoryProp?.description).toContain('留空 = 不改动这个 slug 此前的分类');
    expect(categoryProp?.description).not.toContain('留空则为未分类');
  });

  // 技能包安装通道（spec 2026-12-22 §6.8）：create_skill 只管起草，现成的包指路 install_skill
  // ——与 install_skill 说明末句「自己起草的新技能用 create_skill」互为反向指引
  it('create_skill description 分流：安装现成的技能包（仓库地址 / zip）指路 install_skill', () => {
    const tools = new ResourceTools(fakeOp(null));
    const def = tools.getDefs().find((d) => d.name === 'create_skill')!;
    expect(def.description).toContain('安装现成的技能包（仓库地址 / zip）用 install_skill。');
    // 指过去的工具得真实存在——指错名字的指路等于没指
    expect(tools.handles('install_skill')).toBe(true);
  });

  it('catalog：分类「资源管理」、defaultOn 全 false、riskNote 就位（buildCatalog fail-fast 兜底）', () => {
    const cat = new ResourceTools(vi.fn(async () => ({}))).getCatalog();
    const upd = cat.find((c) => c.name === 'update_agent_capabilities')!;
    expect(upd.category).toBe('资源管理');
    expect(upd.categoryEmoji).toBe('🧱');
    expect(upd.defaultOn).toBe(false);
    expect(upd.riskNote).toBeTruthy();
    expect(cat.find((c) => c.name === 'update_mcp')!.riskNote).toBeTruthy();
    // 五条 meta 全量就位（buildCatalog 缺 meta 即抛——到达即证明无漏项）
    for (const n of ['describe_agent', 'update_agent_profile', 'update_skill']) {
      expect(cat.find((c) => c.name === n)!.category).toBe('资源管理');
      expect(cat.find((c) => c.name === n)!.defaultOn).toBe(false);
    }
  });

  it('execute 经 callOp 透传 op 与 args', async () => {
    const callOp = vi.fn(async () => ({ ok: 1 }));
    await new ResourceTools(callOp).execute('describe_agent', { agent: 'x' }, ctx);
    expect(callOp).toHaveBeenCalledWith('describeAgent', { agent: 'x' });
  });

  // 回合所在会话随请求带给主进程（spec 2026-12-15-member-session-model-override §5.3 #12）：
  // describeAgent 据此报成员在**本会话**的实际模型（会话临时 ?? 成员配置 ?? 定义）。
  // 协议面收窄：只有 describeAgent 带会话（第三参），其它 op 不带——写入类 op 不需要知道会话
  it('execute 只在 describeAgent 时把回合所在会话（ctx.roomId）作为第三参带给 callOp；其它 op 两参', async () => {
    const callOp = vi.fn(async () => ({ ok: 1 }));
    const inSession = { ...ctx, roomId: 'sess-1' };
    await new ResourceTools(callOp).execute('describe_agent', { agent: 'x' }, inSession);
    expect(callOp).toHaveBeenCalledWith('describeAgent', { agent: 'x' }, 'sess-1');

    for (const [tool, op] of [
      ['update_agent_profile', 'updateProfile'],
      ['update_agent_capabilities', 'updateCapabilities'],
      ['resource_list', 'list'],
    ] as const) {
      callOp.mockClear();
      await new ResourceTools(callOp).execute(tool, { agent: 'x' }, inSession);
      expect(callOp, tool).toHaveBeenCalledWith(op, { agent: 'x' });
    }

    // 夹具 ctx 没有 roomId：describeAgent 也是两参
    callOp.mockClear();
    await new ResourceTools(callOp).execute('describe_agent', { agent: 'x' }, ctx);
    expect(callOp).toHaveBeenCalledWith('describeAgent', { agent: 'x' });
  });

  it('默认 callOp 的线协议：带会话时消息多一个 sessionId 键，不带时消息形状不变；配对键真实唯一', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const originalSend = process.send;
    process.send = ((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      return true;
    }) as NonNullable<typeof process.send>;
    // 结果回喂：拿到发送方注册的 message 监听器直接调用——不在真实 process 上 emit
    //（vitest worker 自己的 IPC 监听器会把这条消息当成通道消息处理）
    const onSpy = vi.spyOn(process, 'on');
    /** 最近一次注册的 message 监听器（requestResourceOp 在 Promise 执行器里同步注册） */
    const lastMessageListener = (): ((msg: unknown) => void) => {
      const calls = onSpy.mock.calls.filter((c) => c[0] === 'message');
      const last = calls[calls.length - 1];
      if (!last) throw new Error('发送方没有注册 message 监听器');
      return last[1] as (msg: unknown) => void;
    };
    try {
      const bridge = await import('../../../src/main/agent/resource-ops-bridge');
      const p1 = bridge.requestResourceOp('describeAgent', { agent: 'x' }, 'sess-1');
      const listener1 = lastMessageListener();
      const p2 = bridge.requestResourceOp('list', {});
      const listener2 = lastMessageListener();
      expect(sent.map((m) => ({ ...m, id: '<uuid>' }))).toEqual([
        { type: 'resource-op', id: '<uuid>', op: 'describeAgent', args: { agent: 'x' }, sessionId: 'sess-1' },
        { type: 'resource-op', id: '<uuid>', op: 'list', args: {} },
      ]);
      // 配对键由发送方真实生成（randomUUID）——两次请求不串扰；结果按 id 回配
      expect(sent[0]!.id).not.toBe(sent[1]!.id);
      listener1({ type: 'resource-op', id: sent[1]!.id, result: 7 }); // 不配对：另一条请求的 id
      listener1({ type: 'resource-op', id: sent[0]!.id, result: { model: null } });
      listener2({ type: 'resource-op', id: sent[1]!.id, result: 7 });
      await expect(p1).resolves.toEqual({ model: null });
      await expect(p2).resolves.toBe(7);
    } finally {
      onSpy.mockRestore();
      process.send = originalSend;
    }
  });

  it('工具说明写准：update_agent_profile 的 model 改的是成员配置（不是定义），builtin 只带 model 可改', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'update_agent_profile')!;
    expect(def.description).toContain('model 改的是该成员在当前工作空间的模型配置');
    expect(def.description).toContain('只带 model 可以改');
    // 旧口径「模型绑定」写定义不得回潮
    expect(def.description).not.toContain('模型绑定');
    const describe = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'describe_agent')!;
    expect(describe.description).toContain('model 是该成员在本会话实际使用的模型');
    expect(describe.description).toContain('modelOverride');
  });
});

// 技能包安装通道（spec 2026-12-22-skill-external-install-and-bundled-files §6.4）：
// install_skill 让 agent 装别人做好的技能包（带脚本 / 资源 / 二进制的大包）。
// 本组只锁工具声明与目录元数据——op installSkill 的本体（下载扫描、确认卡、落盘）在
// agent/resource-ops 里，由 resource-ops 测试覆盖。
describe('install_skill（技能包安装通道）', () => {
  /** 设计稿 §6.4 定稿的工具说明（派单裁定逐字使用） */
  const INSTALL_SKILL_DESCRIPTION =
    '安装别人做好的技能包。用户给出 GitHub / GitLab 仓库地址、GitHub Release 的 zip 地址，或本地 zip 文件路径时使用。url 与 zipPath 二选一。先下载并扫描，再弹用户确认卡，卡上列出将安装的技能（安装第三方技能 = 把它的指令和脚本写到本机）。同名技能会被覆盖，内容没变则跳过。装完的技能还没挂到任何智能体——要让它生效，再调 update_agent_capabilities（add.skills），会再弹一次确认卡。自己起草的新技能用 create_skill，不要用本工具。';

  it('工具名映射到 op installSkill；execute 经 callOp 透传（两参——写入类 op 不带会话）', async () => {
    const callOp = vi.fn(async () => ({}));
    const t = new ResourceTools(callOp);
    await t.execute('install_skill', { url: 'https://github.com/octo/skills' }, ctx);
    expect(callOp).toHaveBeenCalledWith('installSkill', { url: 'https://github.com/octo/skills' });

    callOp.mockClear();
    await t.execute('install_skill', { zipPath: './pack.zip' }, { ...ctx, roomId: 'sess-1' });
    expect(callOp).toHaveBeenCalledWith('installSkill', { zipPath: './pack.zip' });
  });

  it('handles 认 install_skill；近似名不认', () => {
    const t = mk(null);
    expect(t.handles('install_skill')).toBe(true);
    expect(t.handles('install_skills')).toBe(false);
    expect(t.handles('Install_Skill')).toBe(false);
  });

  it('目录条目：显示名「安装技能包」、分类「资源创建」、defaultOn false（写操作，不进 Tier 1 公共默认集）', () => {
    const entry = new ResourceTools(fakeOp(null)).getCatalog().find((c) => c.name === 'install_skill')!;
    expect(entry.displayName).toBe('安装技能包');
    expect(entry.category).toBe('资源创建');
    expect(entry.categoryEmoji).toBe('🧱');
    expect(entry.defaultOn).toBe(false);
  });

  it('schema：url / zipPath / category 三个属性都是可选字符串，不带 required（二选一由 op 校验）', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'install_skill')!;
    expect(def.inputSchema.type).toBe('object');
    const props = def.inputSchema.properties as Record<string, { type: string; description: string }>;
    expect(Object.keys(props).sort()).toEqual(['category', 'url', 'zipPath']);
    for (const key of ['url', 'zipPath', 'category']) {
      expect(props[key]?.type, key).toBe('string');
      expect(props[key]?.description, `${key} 缺说明`).toBeTruthy();
    }
    expect(def.inputSchema.required).toBeUndefined();
    // category 留空 = 未分类（安装现成的包不要求 agent 为分类打断安装）
    expect(props['category']?.description).toContain('留空 = 未分类');
  });

  it('说明文字逐字 = 设计稿 §6.4 定稿（分流：现成的包用本工具，自己起草的用 create_skill）', () => {
    const def = new ResourceTools(fakeOp(null)).getDefs().find((d) => d.name === 'install_skill')!;
    expect(def.description).toBe(INSTALL_SKILL_DESCRIPTION);
  });
});

// ToolContext 最小占位：本模块只消费 ctx.roomId（回合所在会话，随请求带给主进程；没有时不传）
const ctx = {} as Parameters<ResourceTools['execute']>[2];
