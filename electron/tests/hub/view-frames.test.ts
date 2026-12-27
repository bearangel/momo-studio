// view-frames 帧聚合纯函数测试（wire v2 投影单点，spec 2026-11-17 §4）。
// 锁什么：
//   text 聚合     delta 游程拼接 / final.body 定稿 / 无终态 streaming=true /
//                owner 消息 → user 帧
//   thinking 裁剪 thinking_delta / thinking 整族丢弃且不污染正文
//   工具配对     callId 配对回填 / 无 callId 栈序配对 / result 截断 truncated /
//                argsExcerpt 截 200
//   steer 帧     steer 事件 → kind='steer' role='user' content=body
//   远端面板去重  防御性规则：里程碑文本帧与 steer 帧同文 → 丢弃 steer 帧（真实链路不触发，设计 2026-12-16 R7）
//   健壮性       payload 非对象行跳过不断流 / 未知事件类型丢弃
//   tail 伴生    aggregateTail 输出 openStarts（未终态帧 → 帧首 rowid）
import { beforeEach, describe, expect, it } from 'vitest';
import { aggregateFrames, aggregateTail, type FrameEventRow } from '../../src/main/hub/view-frames';
import { aggregateFramesDetailed } from '../../src/main/hub/view-frames';

let rowSeq = 0;
beforeEach(() => { rowSeq = 0; });
/** 顺序递增 rowid 的行构造器（seq 即 rowid 语义） */
function row(over: Partial<FrameEventRow> & Pick<FrameEventRow, 'eventType'>): FrameEventRow {
  rowSeq += 1;
  return {
    seq: rowSeq, at: 1_700_000_000_000 + rowSeq, messageId: 'm1', sender: 'agent',
    payload: {}, ...over,
  };
}

describe('text 帧聚合', () => {
  it('delta 游程拼接 + final.body 定稿 + 无 streaming', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '你' } }),
      row({ eventType: 'text_delta', payload: { delta: '好' } }),
      row({ eventType: 'final', payload: { body: '你好世界', status: 'done' } }),
    ];
    const frames = aggregateFrames(rows);
    // T-070 语义：帧位=段末正文事件行（final 只终态不占位；final.body 与拼接
    // 不一致时以其为准——本用例 '你好'≠'你好世界' 走权威定稿）
    expect(frames).toEqual([
      { frameId: 'm1', seq: 2, at: rows[1]!.at, role: 'assistant', kind: 'text', content: '你好世界' },
    ]);
  });

  it('T-070 拍板：同消息正文遇工具边界分段（段 0 无后缀，段 n≥1 带 #n；段/工具交错序）+ final 全文一致时分段保持', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '我先看看数据。' } }),
      row({ eventType: 'tool_call_start', payload: { toolName: 'query', callId: 'c1' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c1', result: 'ok' } }),
      row({ eventType: 'text_delta', payload: { delta: '数据核对清楚。' } }),
      row({ eventType: 'tool_call_start', payload: { toolName: 'write_file', callId: 'c2' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c2', result: 'done' } }),
      row({ eventType: 'text_delta', payload: { delta: '交付物已生成。' } }),
      row({ eventType: 'final', payload: { body: '我先看看数据。数据核对清楚。交付物已生成。', status: 'done' } }),
    ];
    const frames = aggregateFrames(rows);
    const seq = frames.map((f) => [f.kind, f.frameId]);
    expect(seq).toEqual([
      ['text', 'm1'],        // 段 0
      ['tool', 'c1'],
      ['text', 'm1#1'],      // 段 1
      ['tool', 'c2'],
      ['text', 'm1#2'],      // 段 2
    ]);
    expect(frames[0]!.content).toBe('我先看看数据。');
    expect(frames[2]!.content).toBe('数据核对清楚。');
    expect(frames[4]!.content).toBe('交付物已生成。');
    for (const f of frames) {
      if (f.kind === 'text') expect(f.streaming).toBeUndefined(); // final 一致 → 全段终态
    }
  });

  it('T-070 兜底：final 全文与分段拼接不一致（delta 丢失）→ 退化单帧全文（final 权威）', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '段一' } }),
      row({ eventType: 'tool_call_start', payload: { toolName: 'q', callId: 'c1' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c1', result: 'r' } }),
      row({ eventType: 'text_delta', payload: { delta: '段二（部分丢失）' } }),
      row({ eventType: 'final', payload: { body: '段一段二全文权威版', status: 'done' } }),
    ];
    const frames = aggregateFrames(rows);
    const texts = frames.filter((f) => f.kind === 'text');
    expect(texts).toHaveLength(1);
    expect(texts[0]!.frameId).toBe('m1');
    expect(texts[0]!.content).toBe('段一段二全文权威版');
  });

  it('无终态 → streaming=true；content 为已到增量', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '生' } }),
      row({ eventType: 'text_delta', payload: { delta: '成中' } }),
    ];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'm1', seq: 2, at: rows[1]!.at, role: 'assistant', kind: 'text', content: '生成中', streaming: true },
    ]);
  });

  it('status_change 终态收敛 streaming', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: 'x' } }),
      row({ eventType: 'status_change', payload: { status: 'done' } }),
    ];
    expect(aggregateFrames(rows)[0]?.streaming).toBeUndefined();
  });

  it('owner 消息 → kind=user 帧（body 承载事件）；owner 永不 streaming', () => {
    const rows = [row({ eventType: 'message', sender: 'owner', payload: { body: '任务书原文' } })];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'm1', seq: 1, at: rows[0]!.at, role: 'user', kind: 'user', content: '任务书原文' },
    ]);
  });

  it('多消息各自成帧，帧序按末行 rowid', () => {
    const rows = [
      row({ eventType: 'text_delta', messageId: 'mA', payload: { delta: 'A' } }),
      row({ eventType: 'message', sender: 'owner', messageId: 'mU', payload: { body: '问' } }),
      row({ eventType: 'final', messageId: 'mA', payload: { body: 'A 全文' } }),
    ];
    const frames = aggregateFrames(rows);
    // T-070 语义：帧位=段末正文事件行（final 不占位——mA 段末=行 1）
    expect(frames.map((f) => [f.frameId, f.seq])).toEqual([['mA', 1], ['mU', 2]]);
  });
});

describe('thinking 裁剪', () => {
  it('thinking_delta / thinking 整族丢弃且不污染正文', () => {
    const rows = [
      row({ eventType: 'thinking_delta', payload: { delta: '思考碎片' } }),
      row({ eventType: 'text_delta', payload: { delta: '正文' } }),
      row({ eventType: 'thinking', payload: { delta: '旧类型' } }),
      row({ eventType: 'final', payload: { body: '正文' } }),
    ];
    const frames = aggregateFrames(rows);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ kind: 'text', content: '正文' });
  });
});

describe('工具帧配对', () => {
  it('callId 配对：start 开帧 result 回填', () => {
    const rows = [
      row({ eventType: 'tool_call_start', payload: { callId: 'c1', toolName: 'bash', args: 'ls -la' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c1', result: 'file1\nfile2', success: true } }),
    ];
    expect(aggregateFrames(rows)).toEqual([
      {
        frameId: 'c1', seq: 2, at: rows[1]!.at, role: 'assistant', kind: 'tool',
        tool: { name: 'bash', argsExcerpt: 'ls -la', result: 'file1\nfile2', success: true },
      },
    ]);
  });

  it('在途工具（无 result）→ 无 result 字段的工具帧', () => {
    const rows = [row({ eventType: 'tool_call_start', payload: { callId: 'c2', toolName: 'edit' } })];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'c2', seq: 1, at: rows[0]!.at, role: 'assistant', kind: 'tool', tool: { name: 'edit' } },
    ]);
  });

  it('无 callId 栈序配对（FIFO——顺序调用形态；真实链路恒带 callId，此路纯防御）', () => {
    const rows = [
      row({ eventType: 'tool_call_start', payload: { toolName: 'a' } }),
      row({ eventType: 'tool_call_start', payload: { toolName: 'b' } }),
      row({ eventType: 'tool_call_result', payload: { result: 'rb', success: false } }),
      row({ eventType: 'tool_call_result', payload: { result: 'ra', success: true } }),
    ];
    const frames = aggregateFrames(rows);
    expect(frames.map((f) => [f.tool?.name, f.tool?.result])).toEqual([
      ['a', 'rb'],
      ['b', 'ra'],
    ]);
  });

  it('result 超 800 字符截断 + truncated；args 对象序列化截 200', () => {
    const long = 'x'.repeat(900);
    const argObj = { path: 'y'.repeat(300) };
    const rows = [
      row({ eventType: 'tool_call_start', payload: { callId: 'c3', toolName: 'bash', args: argObj } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c3', result: long, success: true } }),
    ];
    const f = aggregateFrames(rows)[0]!;
    expect(f.tool?.result).toHaveLength(800);
    expect(f.tool?.truncated).toBe(true);
    expect(f.tool?.result).toBe('x'.repeat(800));
    expect(f.tool?.argsExcerpt).toHaveLength(200);
  });

  it('孤 result（无 start）→ 丢弃不炸', () => {
    const rows = [row({ eventType: 'tool_call_result', payload: { callId: 'ghost', result: 'r', success: true } })];
    expect(aggregateFrames(rows)).toEqual([]);
  });
});

describe('steer 帧', () => {
  it('steer 事件 → kind=steer role=user content=body（独立 frameId）', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '工作中' } }),
      row({ eventType: 'steer', payload: { body: '补充指令内容' } }),
    ];
    const frames = aggregateFrames(rows);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toEqual({
      frameId: `m1:steer:${rows[1]!.seq}`, seq: rows[1]!.seq, at: rows[1]!.at,
      role: 'user', kind: 'steer', content: '补充指令内容',
    });
  });

  it('steer 事件带 context 不外泄（只投影 body）', () => {
    const rows = [row({ eventType: 'steer', payload: { body: 'b', context: { files: ['秘密'] } } })];
    expect(aggregateFrames(rows)[0]?.content).toBe('b');
  });
});

describe('远端面板去重（R7）', () => {
  // 防御性规则（设计 2026-12-16 R7 / 附录 B3）：同一聚合内 steer 帧正文与里程碑
  // 文本帧（sender='system'、body 承载的直落行）完全相同时丢弃 steer 帧。执行方的
  // 里程碑行只 insertMessage、没有事件行，真实链路上不触发；里程碑行将来带上
  // 事件行时生效。
  // 夹具：里程碑行取 body 承载事件的形态（同「健壮性」的 system 里程碑行用例）
  // ——即里程碑行带上事件行时的形状。
  const NOTICE = '【发起方指令】先补测试';
  const noticeRow = (): FrameEventRow =>
    row({ eventType: 'message', messageId: 'mNotice', sender: 'system', payload: { body: NOTICE } });

  it('里程碑行与 steer 帧同文 → 丢弃 steer 帧，只留里程碑文本帧', () => {
    const rows = [noticeRow(), row({ eventType: 'steer', payload: { body: NOTICE } })];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'mNotice', seq: rows[0]!.seq, at: rows[0]!.at, role: 'assistant', kind: 'text', content: NOTICE },
    ]);
  });

  it('对照组：里程碑行与 steer 帧不同文 → 两帧都保留', () => {
    const rows = [noticeRow(), row({ eventType: 'steer', payload: { body: '另一条指令' } })];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'mNotice', seq: rows[0]!.seq, at: rows[0]!.at, role: 'assistant', kind: 'text', content: NOTICE },
      {
        frameId: `m1:steer:${rows[1]!.seq}`, seq: rows[1]!.seq, at: rows[1]!.at,
        role: 'user', kind: 'steer', content: '另一条指令',
      },
    ]);
  });

  it('steer 行先于里程碑行同样去重（rows 顺序不保证——判定在成帧后）；aggregateTail 出口同享', () => {
    const rows = [row({ eventType: 'steer', payload: { body: NOTICE } }), noticeRow()];
    expect(aggregateTail(rows).frames).toEqual([
      { frameId: 'mNotice', seq: rows[1]!.seq, at: rows[1]!.at, role: 'assistant', kind: 'text', content: NOTICE },
    ]);
    expect(aggregateFrames(rows).filter((f) => f.kind === 'steer')).toHaveLength(0);
  });

  it('空正文的 system 行不成帧 → 空正文的 steer 帧不因它被丢（集合只收非空里程碑正文）', () => {
    const rows = [
      row({ eventType: 'message', messageId: 'mEmpty', sender: 'system', payload: { body: '' } }),
      row({ eventType: 'steer', payload: { body: '' } }),
    ];
    // 里程碑行正文为空 → emit 处「空正文不占帧」不成帧；改前空串进了集合，
    // 空正文的 steer 帧（如只带引用、无文字的插话）被误丢、又没有帧替它
    expect(aggregateFrames(rows)).toEqual([
      {
        frameId: `m1:steer:${rows[1]!.seq}`, seq: rows[1]!.seq, at: rows[1]!.at,
        role: 'user', kind: 'steer', content: '',
      },
    ]);
  });
});

describe('健壮性', () => {
  it('payload 非对象行跳过不断流', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '前' } }),
      { ...row({ eventType: 'text_delta' }), payload: null },
      row({ eventType: 'text_delta', payload: { delta: '后' } }),
    ];
    const f = aggregateFrames(rows)[0]!;
    expect(f.content).toBe('前后');
  });

  it('未知事件类型丢弃（todo_update/dispatch 等）', () => {
    const rows = [
      row({ eventType: 'todo_update', payload: { items: [] } }),
      row({ eventType: 'dispatch_start', payload: {} }),
      row({ eventType: 'segment_boundary', payload: {} }),
    ];
    expect(aggregateFrames(rows)).toEqual([]);
  });

  it('system 里程碑行（body 承载）→ assistant 文本帧（legacy 可见性对齐——wire2 不丢行）', () => {
    const rows = [row({ eventType: 'message', sender: 'system', payload: { body: '【发起方指令】写完后追加标记' } })];
    expect(aggregateFrames(rows)).toEqual([
      { frameId: 'm1', seq: 1, at: rows[0]!.at, role: 'assistant', kind: 'text', content: '【发起方指令】写完后追加标记' },
    ]);
  });

  it('corrupt final（payload=null）→ 行跳过：不建帧、不误判终态（终审 minor #10）', () => {
    const rows = [
      row({ eventType: 'text_delta', payload: { delta: '流' } }),
      { ...row({ eventType: 'final' }), payload: null },
    ];
    const frames = aggregateFrames(rows);
    // 流式帧保持 streaming（corrupt final 不定稿）且内容不丢
    expect(frames).toEqual([
      { frameId: 'm1', seq: 1, at: rows[0]!.at, role: 'assistant', kind: 'text', content: '流', streaming: true },
    ]);
  });

  it('空正文终态帧不推（final 无 body 且无 delta——tool-only 回合零空气泡）', () => {
    const rows = [
      row({ eventType: 'tool_call_start', payload: { callId: 'c1', toolName: 'bash' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c1', result: 'ok', success: true } }),
      row({ eventType: 'final', payload: { status: 'done' } }),
    ];
    const frames = aggregateFrames(rows);
    expect(frames.map((f) => f.kind)).toEqual(['tool']);
  });

  it('空行集 → 空帧集', () => {
    expect(aggregateFrames([])).toEqual([]);
  });
});

describe('aggregateTail 伴生输出', () => {
  it('steer 帧不入 openStarts（单行自终态——入列即窗口永久锚定+每拍重发，终审 C2）', () => {
    const rows = [
      row({ eventType: 'text_delta', messageId: 'mA', payload: { delta: '流' } }),
      row({ eventType: 'steer', payload: { body: '指令' } }),
      row({ eventType: 'text_delta', messageId: 'mA', payload: { delta: '中' } }),
    ];
    const { frames, openStarts } = aggregateTail(rows);
    expect(openStarts.has('m1:steer:2')).toBe(false);
    expect([...openStarts.keys()]).toEqual(['mA']);
    expect(frames.filter((f) => f.kind === 'steer')).toHaveLength(1);
  });

  it('openStarts：未终态 text 帧与在途 tool 帧 → 帧首 rowid；终态帧不入', () => {
    const rows = [
      row({ eventType: 'text_delta', messageId: 'mA', payload: { delta: '流' } }),
      row({ eventType: 'tool_call_start', payload: { callId: 'c1', toolName: 'bash' } }),
      row({ eventType: 'text_delta', messageId: 'mB', payload: { delta: '完' } }),
      row({ eventType: 'final', messageId: 'mB', payload: { body: '完' } }),
    ];
    const { frames, openStarts } = aggregateTail(rows);
    expect(openStarts.get('mA')).toBe(rows[0]!.seq);
    expect(openStarts.get('c1')).toBe(rows[1]!.seq);
    expect(openStarts.has('mB')).toBe(false);
    expect(frames.filter((f) => f.streaming)).toHaveLength(1);
  });
});

describe('帧增量（ext）', () => {
  it('ext 缺省：既有帧对象逐字段不变，无新帧种、无新字段键；firstRowids 旁路覆盖每个帧', () => {
    const rows = [
      row({ eventType: 'thinking_delta', messageId: 'mThink', source: 'local', payload: { delta: '秘密思考' } }),
      row({ eventType: 'text_delta', messageId: 'm1', source: 'local', payload: { delta: '你' } }),
      row({ eventType: 'text_delta', messageId: 'm1', source: 'local', payload: { delta: '好' } }),
      row({ eventType: 'final', messageId: 'm1', source: 'local', payload: { status: 'done' } }),
      row({ eventType: 'tool_call_start', messageId: 'm1', source: 'local', payload: { callId: 'c1', toolName: 'bash', args: 'ls' } }),
      row({ eventType: 'tool_call_result', messageId: 'm1', source: 'local', payload: { callId: 'c1', result: 'ok', success: true } }),
      row({ eventType: 'steer', messageId: 'm1', source: 'local', payload: { body: '插话' } }),
      row({ eventType: 'direct_body', messageId: 'mO', sender: 'owner', source: 'hub', payload: { body: '问' } }),
      row({ eventType: 'direct_body', messageId: 'mS', sender: 'system', source: 'local', payload: { body: '【发起方指令】x' } }),
    ];
    const expected = [
      { frameId: 'm1', seq: rows[2]!.seq, at: rows[2]!.at, role: 'assistant', kind: 'text', content: '你好' },
      {
        frameId: 'c1', seq: rows[5]!.seq, at: rows[5]!.at, role: 'assistant', kind: 'tool',
        tool: { name: 'bash', argsExcerpt: 'ls', result: 'ok', success: true },
      },
      {
        frameId: `m1:steer:${rows[6]!.seq}`, seq: rows[6]!.seq, at: rows[6]!.at,
        role: 'user', kind: 'steer', content: '插话',
      },
      { frameId: 'mO', seq: rows[7]!.seq, at: rows[7]!.at, role: 'user', kind: 'user', content: '问' },
      { frameId: 'mS', seq: rows[8]!.seq, at: rows[8]!.at, role: 'assistant', kind: 'text', content: '【发起方指令】x' },
    ];
    const frames = aggregateFrames(rows);
    expect(frames).toEqual(expected);
    expect(aggregateFrames(rows, { ext: false })).toEqual(expected);
    expect(aggregateTail(rows).frames).toEqual(expected);

    for (const f of frames) {
      expect(f.kind).not.toBe('message');
      expect(f.kind).not.toBe('thinking');
      const keys = Object.keys(f);
      for (const k of ['messageId', 'senderSlug', 'senderName', 'origin', 'system', 'status', 'error', 'firstRowid']) {
        expect(keys).not.toContain(k);
      }
      expect(JSON.stringify(f)).not.toContain('秘密思考');
    }

    const firstRowidByFrame: Record<string, number> = {
      m1: rows[1]!.seq,
      c1: rows[4]!.seq,
      [`m1:steer:${rows[6]!.seq}`]: rows[6]!.seq,
      mO: rows[7]!.seq,
      mS: rows[8]!.seq,
    };
    const tail = aggregateTail(rows);
    expect(tail.firstRowids.size).toBe(expected.length);
    for (const [frameId, firstRowid] of Object.entries(firstRowidByFrame)) {
      expect(tail.firstRowids.get(frameId)).toBe(firstRowid);
    }
    const detailed = aggregateFramesDetailed(rows);
    expect(detailed).toHaveLength(expected.length);
    for (const [i, f] of detailed.entries()) {
      const { firstRowid, ...wire } = f;
      expect(firstRowid).toBe(firstRowidByFrame[wire.frameId]);
      expect(wire).toEqual(expected[i]);
    }
  });

  it('ext 打开：thinking_delta → text_delta → final 产 message / thinking 帧，思考正文不外泄', () => {
    const rows = [
      row({ eventType: 'thinking_delta', payload: { delta: '秘密思考片段' } }),
      row({ eventType: 'text_delta', payload: { delta: '回答' } }),
      row({ eventType: 'final', payload: { status: 'done' } }),
    ];
    const frames = aggregateFrames(rows, { ext: true });
    const message = frames.find((f) => f.kind === 'message');
    const thinking = frames.find((f) => f.kind === 'thinking');
    if (message === undefined) throw new Error('缺 message 帧');
    if (thinking === undefined) throw new Error('缺 thinking 帧');
    expect(message).toMatchObject({ frameId: 'msg:m1', messageId: 'm1', status: 'done', role: 'assistant' });
    expect('content' in message).toBe(false);
    expect(thinking).toMatchObject({
      frameId: 'think:m1', messageId: 'm1', streaming: false, seq: rows[0]!.seq, role: 'assistant',
    });
    expect('content' in thinking).toBe(false);
    for (const f of frames) expect(JSON.stringify(f)).not.toContain('秘密思考片段');
  });

  it('ext 打开：思考后出正文但无 final → message 帧 streaming、thinking 帧 streaming=false，思考帧仍在 openStarts', () => {
    const rows = [
      row({ eventType: 'thinking_delta', payload: { delta: '想' } }),
      row({ eventType: 'text_delta', payload: { delta: '正文' } }),
    ];
    const { frames, openStarts } = aggregateTail(rows, { ext: true });
    const message = frames.find((f) => f.kind === 'message');
    const thinking = frames.find((f) => f.kind === 'thinking');
    expect(message?.status).toBe('streaming');
    expect(thinking?.streaming).toBe(false);
    // 未终态的思考帧恒进 openStarts（否则正文开始后思考事件滑出重读窗口）
    expect(openStarts.get('think:m1')).toBe(rows[0]!.seq);
  });

  it('ext 打开：只有 thinking_delta → thinking 帧 streaming=true 且 openStarts 锚定首条思考事件；终态后不再进 openStarts', () => {
    const rows = [
      row({ eventType: 'thinking_delta', payload: { delta: '想一' } }),
      row({ eventType: 'thinking_delta', payload: { delta: '想二' } }),
    ];
    const tail = aggregateTail(rows, { ext: true });
    const message = tail.frames.find((f) => f.kind === 'message');
    const thinking = tail.frames.find((f) => f.kind === 'thinking');
    expect(message?.status).toBe('streaming');
    expect(thinking?.streaming).toBe(true);
    expect(thinking?.seq).toBe(rows[1]!.seq);
    expect(tail.firstRowids.get('think:m1')).toBe(rows[0]!.seq);
    expect(tail.firstRowids.get('msg:m1')).toBe(rows[0]!.seq);
    expect(tail.openStarts.get('think:m1')).toBe(rows[0]!.seq);

    const terminalRows = [
      row({ eventType: 'thinking_delta', payload: { delta: '想一' } }),
      row({ eventType: 'thinking_delta', payload: { delta: '想二' } }),
      row({ eventType: 'final', payload: { status: 'done' } }),
    ];
    const terminalTail = aggregateTail(terminalRows, { ext: true });
    expect(terminalTail.frames.find((f) => f.kind === 'thinking')?.streaming).toBe(false);
    expect(terminalTail.openStarts.has('think:m1')).toBe(false);
    expect(terminalTail.openStarts.has('msg:m1')).toBe(false);
  });

  it('ext 打开：final failed 带 error 进 message 帧；status_change 终态同口径；未知 status 回落 done', () => {
    const failedRows = [
      row({ eventType: 'text_delta', payload: { delta: '半截' } }),
      row({ eventType: 'final', payload: { status: 'failed', error: '模型未配置' } }),
    ];
    const failed = aggregateFrames(failedRows, { ext: true }).find((f) => f.kind === 'message');
    expect(failed).toMatchObject({ frameId: 'msg:m1', status: 'failed', error: '模型未配置' });

    const abortedRows = [
      row({ eventType: 'text_delta', payload: { delta: '半截' } }),
      row({ eventType: 'status_change', payload: { status: 'aborted' } }),
    ];
    expect(aggregateFrames(abortedRows, { ext: true }).find((f) => f.kind === 'message'))
      .toMatchObject({ status: 'aborted' });

    const fallbackRows = [
      row({ eventType: 'final', payload: { status: 'unexpected' } }),
    ];
    const fallback = aggregateFrames(fallbackRows, { ext: true }).find((f) => f.kind === 'message');
    expect(fallback?.status).toBe('done');
    expect(fallback?.error).toBeUndefined();
  });

  it('ext 打开：工具帧带 messageId；agentLabel 给 agent 帧带发言者字段，返回 null 不带', () => {
    const rows = [
      row({ eventType: 'thinking_delta', payload: { delta: '想' } }),
      row({ eventType: 'text_delta', payload: { delta: '答' } }),
      row({ eventType: 'tool_call_start', payload: { callId: 'c1', toolName: 'bash' } }),
      row({ eventType: 'tool_call_result', payload: { callId: 'c1', result: 'ok', success: true } }),
      row({ eventType: 'final', payload: { status: 'done' } }),
    ];
    const labeled = aggregateFrames(rows, {
      ext: true,
      agentLabel: () => ({ slug: 'architect', name: '架构师' }),
    });
    expect(labeled.find((f) => f.kind === 'tool')?.messageId).toBe('m1');
    for (const kind of ['message', 'thinking', 'text', 'tool'] as const) {
      expect(labeled.find((f) => f.kind === kind)).toMatchObject({
        senderSlug: 'architect', senderName: '架构师',
      });
    }

    const unlabeled = aggregateFrames(rows, { ext: true, agentLabel: () => null });
    for (const f of unlabeled) {
      expect(Object.keys(f)).not.toContain('senderSlug');
      expect(Object.keys(f)).not.toContain('senderName');
    }
    const noLabelOption = aggregateFrames(rows, { ext: true });
    for (const f of noLabelOption) {
      expect(Object.keys(f)).not.toContain('senderSlug');
      expect(Object.keys(f)).not.toContain('senderName');
    }
  });

  it('ext 打开：owner 的 direct_body 成 user 帧带 origin（hub→owner / local→local）；system 行带 system 标记', () => {
    const rows = [
      row({ eventType: 'direct_body', messageId: 'u1', sender: 'owner', source: 'hub', payload: { body: '你好' } }),
      row({ eventType: 'direct_body', messageId: 'u2', sender: 'owner', source: 'local', payload: { body: '本机说' } }),
      row({ eventType: 'direct_body', messageId: 's1', sender: 'system', source: 'local', payload: { body: '【系统】提示' } }),
    ];
    const frames = aggregateFrames(rows, { ext: true });
    expect(frames).toHaveLength(3);
    expect(frames.find((f) => f.frameId === 'u1')).toMatchObject({
      kind: 'user', role: 'user', origin: 'owner', content: '你好',
    });
    expect(frames.find((f) => f.frameId === 'u2')).toMatchObject({
      kind: 'user', origin: 'local', content: '本机说',
    });
    const sys = frames.find((f) => f.frameId === 's1');
    expect(sys).toMatchObject({ kind: 'text', role: 'assistant', system: true, content: '【系统】提示' });
    expect(sys && Object.keys(sys)).not.toContain('origin');
    expect(frames.some((f) => f.kind === 'message' || f.kind === 'thinking')).toBe(false);
  });

  it('ext 打开：aggregateFramesDetailed 与 aggregateTail().firstRowids 给出每帧首事件 rowid（含 message / thinking）', () => {
    const rows = [
      row({ eventType: 'thinking_delta', messageId: 'm1', payload: { delta: '想' } }),
      row({ eventType: 'text_delta', messageId: 'm1', payload: { delta: '答' } }),
      row({ eventType: 'tool_call_start', messageId: 'm1', payload: { callId: 'c1', toolName: 'bash' } }),
      row({ eventType: 'tool_call_result', messageId: 'm1', payload: { callId: 'c1', result: 'ok', success: true } }),
      row({ eventType: 'final', messageId: 'm1', payload: { status: 'done' } }),
      row({ eventType: 'direct_body', messageId: 'u1', sender: 'owner', source: 'hub', payload: { body: '你好' } }),
    ];
    const expected: Record<string, number> = {
      'msg:m1': rows[0]!.seq,
      'think:m1': rows[0]!.seq,
      m1: rows[1]!.seq,
      c1: rows[2]!.seq,
      u1: rows[5]!.seq,
    };
    const tail = aggregateTail(rows, { ext: true });
    const detailed = aggregateFramesDetailed(rows, { ext: true });
    expect(tail.frames).toHaveLength(Object.keys(expected).length);
    expect(detailed).toHaveLength(tail.frames.length);
    expect(tail.firstRowids.size).toBe(tail.frames.length);
    for (const [i, f] of detailed.entries()) {
      const { firstRowid, ...wire } = f;
      expect(firstRowid).toBe(expected[wire.frameId]);
      expect(wire).toEqual(tail.frames[i]);
      expect(tail.firstRowids.get(wire.frameId)).toBe(firstRowid);
    }
    for (const f of tail.frames) expect(Object.keys(f)).not.toContain('firstRowid');
  });
});
