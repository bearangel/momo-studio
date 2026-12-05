// renderer/src/components/agent/RegisterMcpDialog.tsx
// P2.4：快速创建 MCP（spec §4，D7 原地升级——文件/组件名保留）。
// 传输二态（Segmented）：本地 stdio（名称/命令/参数一行一个/高级：env+cwd）；
// 远程 streamable HTTP（名称/URL http(s)/高级：headers）。切换清空对方态字段。
// env/headers 用 KeyValueRows（D5）；同名二段确认（D2：预检命中 → 警示条 +
// 「确认覆盖」，改任一字段重置）。提交 → resource:registerMcp → mcp:start →
// onSuccess 刷新 + onClose；定义落库即回调 onSaved（2026-12-05：启动失败 /
// 401 转授权时弹窗留在原地，已入库条目靠它进列表——该通道不广播 resource:changed）。
// P2.5 Task 3：edit 模式（spec §3.4/D4）——mount 经 getMcpEditView 预填全
// 字段，提交分流 updateMcpEntry（保 id/source/installed_at 的 UPDATE）。
// name 是 agent 引用键，编辑不可改；编辑语义即覆盖自身，跳过同名二段确认。
// version '1.0.0' 是 electron 缺省值不回显（提交省略→主进程回落 1.0.0，
// 与非缺省回显回传恰好闭环，避免全字段 UPDATE 静默降级）。
// Task 16（spec §13，预览 v2 区块 G）：内联认证——远程态与 stdio 高级区渲染
// McpAuthSection；启动 401（needs_reauth）→ McpNeedsAuthNotice 横幅 → 去授权
// 就地完成 beginAuthorizationForMcp + AuthorizeDialog，成功后重试 mcp.start。
// Task 8（MCP OAuth 界面 P3，预览 v2 §1）：远程态 URL 下方加「认证方式」选择器
// （无/OAuth，Segmented 同款）——选 OAuth 出预注册字段组（McpOAuthFieldSet）、
// 按钮变「注册并授权」；设置随表单一次提交：镜像校验先行（有错清旧表单级错误、
// 落字段下方、不发任何请求）→ 注册/覆盖更新 → setMcpClientConfig（新建态草稿全空不保存；
// 编辑未绑定态一律保存——清空即清空，是撤销预注册的唯一入口；已绑定态跳过；
// 被拒 → OAuthErrorBlock、不启动）→ mcp.start。切换传输复位 OAuth 态（切回本地
// 清 authMode/草稿/错误，按钮与保存判定再各加一道传输门做纵深防御）。已绑定编辑态
// 认证方式只读（绑定即 OAuth），字段组由认证区块的「高级：OAuth 设置」接管。
// Task 9（预览 v2 §2「点『注册并授权』之后」/「401 兜底」）：启动 401 后三路——
// OAuth 态自动 beginAuthorizationForMcp（等待框弹出；发起失败 → 错误留表单 OAuth 组、
// 不留横幅）；「无」兜底自动切到 OAuth（横幅带「已为你切到 OAuth」提示，不自动授权）；
// stdio 维持既有横幅（去授权走 envVar 重试）。横幅「去授权」在 OAuth 态改走底部按钮
// 同一条提交路径（先存设置再授权）；等待框失败推送经 onFailure 落表单错误块。
// 评审轮 1：提交入口与横幅共用同步防重入守卫（submitting 置位晚于预检 await）；
// 远程 OAuth 态的错误块排在认证方式行之后（预览顺序）；兜底提示随传输切换复位。
// 复审残余窗口（2026-12-02）：提交入口快照「就绪位 / 草稿 / 认证方式 / 绑定态」——本流程的
// await 是真实 IPC 往返，期间撤销授权的重读可落定，读实时值会让这次提交拿空草稿覆盖设置；
// 撤销后到重读落定之间 OAuth 字段组禁用（手输必被重读结果覆写或清掉）。
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { ipc } from '../../ipc/client';
import type { McpOAuthClientConfigView } from '../../ipc/types';
import { ipcErrorMessage } from '../../lib/ipc-error';
import { isSupportedRemoteUrl } from '../../lib/mcp-json';
import {
  draftFromView,
  draftIsBlank,
  draftToInput,
  EMPTY_MCP_OAUTH_DRAFT,
  validateMcpOAuthDraft,
  type McpOAuthAuthMode,
  type McpOAuthDraft,
  type McpOAuthDraftErrors,
} from '../../lib/mcp-oauth-draft';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { Segmented } from '../ui/Segmented';
import { KeyValueRows, type KVRow } from '../ui/KeyValueRows';
import { AuthorizeDialog } from '../oauth/AuthorizeDialog';
import { McpAuthSection } from '../oauth/McpAuthSection';
import { McpOAuthFieldSet } from '../oauth/McpOAuthFieldSet';
import { McpNeedsAuthNotice } from '../oauth/McpNeedsAuthNotice';
import { OAuthErrorBlock } from '../oauth/OAuthErrorBlock';

type Transport = 'stdio' | 'http';

/** 表单级错误（Task 8）：general = 单行红字（注册/启动/读取失败等既有路径）；
 *  oauth = 主进程拒绝保存 OAuth 预注册设置的多行消息（首行结论 + 轨迹） */
interface FormError {
  kind: 'general' | 'oauth';
  message: string;
}

const TRANSPORT_OPTIONS = [
  { value: 'stdio' as const, label: '本地（stdio）' },
  { value: 'http' as const, label: '远程（HTTP）' },
];

/** Task 8：「认证方式」二态（与传输同款 Segmented 原子件；预览 v2 §1） */
const AUTH_MODE_OPTIONS = [
  { value: 'none' as const, label: '无' },
  { value: 'oauth' as const, label: 'OAuth' },
];

/** 行数组 → Record：key/value 任一为空的行静默剔除（spec §4.2） */
function rowsToRecord(rows: KVRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.key.trim();
    if (k && r.value !== '') out[k] = r.value;
  }
  return out;
}

/** Record → 行数组（编辑预填用）：空对象给一行空行——与初始态一致 */
function recordToRows(rec: Record<string, string>): KVRow[] {
  const entries = Object.entries(rec);
  if (entries.length === 0) return [{ key: '', value: '' }];
  return entries.map(([key, value]) => ({ key, value }));
}

/** 预注册设置是否已配置（四项任一非空，或密钥环里已存 Secret）——
 *  挂载预填与「撤销授权后重读」共用同一口径（决定认证方式是否回到 OAuth） */
function oauthConfigConfigured(config: McpOAuthClientConfigView): boolean {
  return (
    config.clientId.trim() !== '' ||
    config.scope.trim() !== '' ||
    config.redirectUri.trim() !== '' ||
    config.authServerMetadataUrl.trim() !== '' ||
    config.hasClientSecret
  );
}

export function RegisterMcpDialog({
  onClose,
  onSuccess,
  onSaved,
  edit,
}: {
  onClose: () => void;
  onSuccess: () => void;
  /** 定义已落库（新建注册 / 编辑保存成功）时立刻调用一次——早于 OAuth 设置保存与 mcp.start；
   *  父层据此刷新列表。启动成功后仍照旧 onSuccess + onClose；启动失败时弹窗留在原地报错，
   *  但已落库的条目不能因此从列表里缺席 */
  onSaved?: () => void;
  /** 编辑模式：name 指向已注册 MCP（mount 拉视图预填；名称锁定） */
  edit?: { name: string };
}) {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);

  const [transport, setTransport] = useState<Transport>('stdio');
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [url, setUrl] = useState('');
  const [envRows, setEnvRows] = useState<KVRow[]>([{ key: '', value: '' }]);
  const [headerRows, setHeaderRows] = useState<KVRow[]>([{ key: '', value: '' }]);
  // 同名二段确认态：null=一段；命中后存同名（警示条展示 + 按钮变「确认覆盖」）
  const [overwriteWarning, setOverwriteWarning] = useState<string | null>(null);
  const [error, setError] = useState<FormError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 编辑视图加载中（mount 起，视图就位或失败止——期间表单体渲染占位）
  const [loadingEdit, setLoadingEdit] = useState<boolean>(Boolean(edit));
  // 组⑤：编辑对象当前启停态（视图就位时捕获；禁用态保存后跳过 mcp.start 预热）
  const [editEnabled, setEditEnabled] = useState<boolean>(true);
  // Task 16：内联认证态——OAuth 绑定（编辑回显）、授权等待、401 横幅
  const [oauthConnectionId, setOauthConnectionId] = useState<string | undefined>(undefined);
  const [oauthEnvVar, setOauthEnvVar] = useState<string | undefined>(undefined);
  const [authorizing, setAuthorizing] = useState<{ pendingId: string; authorizationUrl: string; redirectUri: string } | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  // Task 8：认证方式（新建默认无；编辑态在视图就位后判定）+ 预注册设置草稿与逐字段校验错误
  const [authMode, setAuthMode] = useState<McpOAuthAuthMode>('none');
  const [oauthDraft, setOauthDraft] = useState<McpOAuthDraft>(EMPTY_MCP_OAUTH_DRAFT);
  // 草稿就绪锁存（终审修复 2026-12-02）：false = 当前 oauthDraft 不可信（编辑预填在途，
  // 或撤销授权后的重读在途），提交时不得落库——空草稿不等于「用户清空」。
  // 新建态没有要读的库里初值，恒就绪；编辑态由预填链 / 撤销后重读落定时置真。
  const oauthDraftReadyRef = useRef(edit === undefined);
  // 就绪位的渲染镜像（复审残余窗口修复 2026-12-02）：撤销授权 → 重读落定之间字段组要禁用
  // （否则用户此刻的输入会被重读结果覆写或清掉）。ref 仍是同步真相源——submitFlow 入口
  // 快照读它，state 只负责把同一刻的值带进渲染；每次改就绪位两处必须成对写
  const [oauthDraftReady, setOauthDraftReady] = useState(edit === undefined);
  // 草稿代际：撤销授权后重读设置时 ++，在途读取落定后按代际判断是否作废
  // （写法同 Task 8 的 cancelled：由最新一代接管就绪位与草稿）
  const oauthDraftGenerationRef = useRef(0);
  // 默认回调地址（oauth:getMcpOAuthDefaults）；空串 = 读取中（字段组回调行显示「读取中…」）
  const [oauthDefaults, setOauthDefaults] = useState('');
  const [oauthErrors, setOauthErrors] = useState<McpOAuthDraftErrors>({});
  // 读取预注册设置失败（非「未注册」原因，如密钥环不可用）的可关闭黄色提示：
  // 认证方式仍保持「无」（读不到 ≠ 用户没配过），但不该静默吞掉这个原因
  const [oauthConfigWarning, setOauthConfigWarning] = useState<string | null>(null);
  // Task 9：401 兜底自动切到 OAuth 的提示态——横幅追加「，已为你切到 OAuth」；
  // 用户随后手动切认证方式即复位（横幅回基础文案）
  const [authSwitched, setAuthSwitched] = useState(false);
  // 编辑对象的引用键（name 是 agent 引用键，编辑期不变）。effect 依赖收窄到它：
  // 父层内联 `{}` 每次渲染都是新对象，依赖整个 edit 会在父层每次重渲染时重跑预填、
  // 冲掉用户刚填的 OAuth 草稿（评审 2026-12-02）
  const editName = edit?.name;
  // edit 模式 mount 预填：getMcpEditView 全字段回显（cancelled 防卸载后 setState）
  useEffect(() => {
    if (editName === undefined) return;
    let cancelled = false;
    const generation = oauthDraftGenerationRef.current;
    ipc.resource
      .getMcpEditView(editName)
      .then((view) => {
        if (cancelled) return;
        setTransport(view.transport === 'streamable_http' ? 'http' : 'stdio');
        setName(view.name);
        // 缺省版本 '1.0.0' 不回显——提交省略后主进程回落同值，闭环不降级
        setVersion(view.version === '1.0.0' ? '' : view.version);
        setCommand(view.command);
        setArgsText(view.args.join('\n'));
        setCwd(view.cwd ?? '');
        setUrl(view.url ?? '');
        setEnvRows(recordToRows(view.env));
        setHeaderRows(recordToRows(view.headers));
        setEditEnabled(view.enabled);
        setOauthConnectionId(view.oauthConnectionId);
        setOauthEnvVar(view.oauthEnvVar);
        // Task 8：认证方式判定——已绑定 → OAuth（只读行，字段组由认证区块接管）；
        // 未绑定读预注册设置，任一字段非空或已存 Secret → OAuth 且草稿预填；
        // 读取失败（未注册）→ 保持「无」。配置读取链入外层 promise（return）：
        // 表单等初值落定再渲染，避免「先画无后翻 OAuth」窗口内手输被 setOauthDraft 覆写
        if (view.oauthConnectionId) {
          setAuthMode('oauth');
          return;
        }
        // OAuth 预注册设置只属于远程态（认证方式选择器只在远程态渲染）——stdio 编辑
        // 不发起这次读取，也不为它多等一次 IPC（review 2026-12-02 Minor）
        if (view.transport !== 'streamable_http') {
          return;
        }
        return ipc.oauth
          .getMcpClientConfig(editName)
          .then((config) => {
            if (cancelled) return;
            setOauthDraft(draftFromView(config));
            if (oauthConfigConfigured(config)) setAuthMode('oauth');
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            // 「未注册」是正常空态：认证方式保持「无」（吞掉使外层 promise 走 resolve）。
            // 其它原因（密钥环不可用等）不能当成「没有设置」静默——认证方式仍保持「无」，
            // 但落一条可关闭的黄色提示（不是 general 红字：表单其余字段照常可编辑提交）
            const message = ipcErrorMessage(err);
            if (!message.includes('未注册')) setOauthConfigWarning(message);
          })
      })
      .catch((err) => {
        if (!cancelled) setError({ kind: 'general', message: `读取 MCP 配置失败：${(err as Error).message}` });
      })
      .finally(() => {
        if (cancelled) return;
        setLoadingEdit(false);
        // 预填链落定（读到设置 / 确认未注册 / 已绑定或 stdio 早退）→ 草稿可信。
        // 代际已变说明撤销后重读接管了，就绪位归最新一代管，这里不抢
        if (oauthDraftGenerationRef.current === generation) {
          oauthDraftReadyRef.current = true;
          setOauthDraftReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [editName]);

  // Task 8：远程态挂载读取界面默认值（默认回调地址——字段组展示「登记时回调地址」用）。
  // 失败保留现值：拿到过正确地址就不被后一次失败覆写成永久「读取中…」；
  // 从未拿到过（初值 ''）则字段组回调行显示「读取中…」，注册照常可提交
  useEffect(() => {
    if (transport !== 'http') return;
    let cancelled = false;
    ipc.oauth
      .getMcpOAuthDefaults()
      .then((defaults) => {
        if (!cancelled) setOauthDefaults(defaults.defaultCallbackUri);
      })
      .catch(() => {
        // 失败保留现值（含空串）——空串时无需置回 ''
      });
    return () => {
      cancelled = true;
    };
  }, [transport]);

  // scheme 双态：非 http(s) 才阻断；http（自建/本地测试）放行但给明文告警
  const urlInvalid = transport === 'http' && url.trim() !== '' && !isSupportedRemoteUrl(url.trim());
  const urlInsecure = transport === 'http' && url.trim().startsWith('http://');
  const valid =
    transport === 'stdio'
      ? name.trim() !== '' && command.trim() !== ''
      : name.trim() !== '' && isSupportedRemoteUrl(url.trim());
  // OAuth 错误块位置（裁定 R22，预览 v2 §2 顺序：URL → 认证方式 → 错误块 → OAuth 组）：
  // 远程态、认证方式选择器在场且选了 OAuth（字段组随之渲染）时排在选择器之后；
  // 已绑定编辑态（只读行）与其余形态仍落表单底部槽位
  const inlineOAuthError =
    transport === 'http' && authMode === 'oauth' && !(edit && oauthConnectionId);

  const switchTransport = (next: Transport): void => {
    if (next === transport) return;
    setTransport(next);
    setOverwriteWarning(null);
    // 兜底提示随传输切换作废（评审轮 1）：切到 stdio 后认证方式选择器消失，
    // 横幅若留着「已为你切到 OAuth」就是在说一件界面上不存在的事
    setAuthSwitched(false);
    // 清空对方态专属字段（防脏数据残留误提交，spec §4.1）
    if (next === 'http') {
      setCommand(''); setArgsText(''); setCwd(''); setEnvRows([{ key: '', value: '' }]);
    } else {
      setUrl(''); setHeaderRows([{ key: '', value: '' }]);
      // OAuth 态属远程态（控制器裁定 2026-12-02）：切回本地一并复位——切回远程
      // 从「无」开始，与 URL 等字段被清空同款（防脏草稿残留在不可见处误提交）
      setAuthMode('none');
      setOauthDraft(EMPTY_MCP_OAUTH_DRAFT);
      setOauthErrors({});
    }
  };

  /** Task 8：切「无」→ 字段组隐藏、草稿保留在 state（不落库）；切 OAuth → 字段组出现。
   *  Task 9：手动切过认证方式即复位兜底提示（横幅回基础文案） */
  const switchAuthMode = (next: McpOAuthAuthMode): void => {
    if (next === authMode) return;
    setAuthMode(next);
    setAuthSwitched(false);
  };

  /** Task 8：字段组草稿变动——改哪个字段就清哪个字段的校验错误
   *  （secretInput / clearSecret 的变化都对应 clientSecret 键；口径与 OAuth 设置面板一致） */
  const patchOauthDraft = (next: McpOAuthDraft): void => {
    setOauthDraft(next);
    setOauthErrors((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const nextErrors: McpOAuthDraftErrors = { ...prev };
      if (next.clientId !== oauthDraft.clientId) delete nextErrors.clientId;
      if (next.scope !== oauthDraft.scope) delete nextErrors.scope;
      if (next.redirectUri !== oauthDraft.redirectUri) delete nextErrors.redirectUri;
      if (next.authServerMetadataUrl !== oauthDraft.authServerMetadataUrl) delete nextErrors.authServerMetadataUrl;
      if (next.secretInput !== oauthDraft.secretInput || next.clearSecret !== oauthDraft.clearSecret) delete nextErrors.clientSecret;
      return nextErrors;
    });
  };

  /** 认证区块（McpAuthSection）绑定态变更：撤销授权（编辑已绑定 → 绑定列被清）时，
   *  草稿在绑定期从未预填（预填链对已绑定条目早退）——若直接提交空草稿，
   *  主进程会整体覆盖库里的 oauth_client_json（撤销只清绑定列、不清设置），
   *  即「撤销授权」把用户的预注册设置一起抹掉。处置：先锁住就绪位、重读设置，
   *  落定后再放行保存（终审修复 2026-12-02）。envVar 变化与授权完成不触发重读 */
  const handleAuthSectionChange = (next: { connectionId: string; envVar: string }): void => {
    const hadBinding = oauthConnectionId !== undefined;
    setOauthConnectionId(next.connectionId || undefined);
    setOauthEnvVar(next.envVar || undefined);
    if (!edit || transport !== 'http' || !hadBinding || next.connectionId !== '') return;
    const generation = (oauthDraftGenerationRef.current += 1);
    oauthDraftReadyRef.current = false;
    setOauthDraftReady(false);
    void ipc.oauth
      .getMcpClientConfig(edit.name)
      .then((config) => {
        if (oauthDraftGenerationRef.current !== generation) return;
        setOauthDraft(draftFromView(config));
        setAuthMode(oauthConfigConfigured(config) ? 'oauth' : 'none');
      })
      .catch(() => {
        if (oauthDraftGenerationRef.current !== generation) return;
        // 读不到（未注册 / 密钥环不可用等）按「未设置」处理：草稿清空、认证方式回「无」；
        // 就绪位在 finally 置真——此时库里的真相就是「没有可保留的设置」
        setOauthDraft(EMPTY_MCP_OAUTH_DRAFT);
        setAuthMode('none');
      })
      .finally(() => {
        if (oauthDraftGenerationRef.current === generation) {
          oauthDraftReadyRef.current = true;
          setOauthDraftReady(true);
        }
      });
  };

  // 401 自动授权与横幅「去授权」共用同一把防重入锁（Task 9）：同 tick 双触发只发一次
  // beginAuthorizationForMcp（横幅按钮无禁用态，handler 侧自守）
  const authorizeRetryBusyRef = useRef(false);
  // 提交流程防重入（评审轮 1）：底部按钮的 disabled 依赖 submitting，而 submitting 在
  // 同步前缀（必填/镜像校验、同名预检 await）之后才置 true——双击的第二击会在此窗口内
  // 再走一轮注册 → 存设置 → 启动。底部按钮与横幅「去授权」共用这一道同步守卫
  const submitBusyRef = useRef(false);

  /** Task 9（预览 v2 §2）：选了 OAuth 的远程注册启动报「需要授权」后自动发起授权——
   *  等待框弹出（复用连接则直接重试启动）；发起失败不留横幅（横幅的「去授权」此刻
   *  无处可去），错误留在表单 OAuth 组引导手填预注册设置 */
  const autoAuthorize = async (targetName: string): Promise<void> => {
    if (authorizeRetryBusyRef.current) return;
    authorizeRetryBusyRef.current = true;
    try {
      const result = await ipc.oauth.beginAuthorizationForMcp(targetName, null);
      if (result.existingConnectionId) {
        // 复用连接（重授权场景）：主进程已回写绑定，直接重试启动。
        // 启动失败不是 OAuth 设置问题——内层 catch 落 general（与 authorizeAndRetry /
        // 等待框 onSuccess 同口径），不能掉进外层「发起授权失败」的 OAuth 分支
        if (!activeWorkspaceId) return;
        try {
          await ipc.mcp.start(activeWorkspaceId, targetName);
          setNeedsAuth(false);
          onSuccess();
        } catch (err) {
          setError({ kind: 'general', message: (err as Error).message });
        }
        return;
      }
      if (result.pendingId && result.authorizationUrl && result.redirectUri) {
        setAuthorizing({
          pendingId: result.pendingId,
          authorizationUrl: result.authorizationUrl,
          redirectUri: result.redirectUri,
        });
      }
    } catch (err) {
      // 只包 beginAuthorizationForMcp——上面的重试启动失败已由内层 catch 消化
      setNeedsAuth(false);
      setError({ kind: 'oauth', message: (err as Error).message });
    } finally {
      authorizeRetryBusyRef.current = false;
    }
  };

  // 本弹窗会话里自己刚注册成功的名字：兜底/授权失败后改完再点「注册并授权」时
  // 免同名预检——对自己刚建的条目做覆盖更新（registerMcp 覆盖语义），不再要求确认。
  // ref 随弹窗卸载丢弃；编辑态预检行为不变
  const registeredInSessionRef = useRef<string | null>(null);

  /** 提交全流程（Task 9：兜底横幅「去授权」在 OAuth 态也走这条——先存设置再授权） */
  const submitFlow = async (): Promise<void> => {
    // 防重入（评审轮 1）：submitting 在预检 await 之后才置 true，底部按钮在那之前未禁用。
    // 守卫在入口同步置位、包住全函数体（四个提前 return 都在 try 内），finally 清零；
    // 底部按钮与横幅「去授权」共用这一道
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    // 入口快照（复审残余窗口修复 2026-12-02）：就绪位 / 草稿 / 认证方式 / 绑定态一律取
    // 点击这一刻的值，下面的判定与落库都读快照。本流程里的 await 是真实 IPC 往返，期间
    // 「撤销授权 → 重读设置」可以落定并改写这几项——读实时值会让这次提交拿撤销后的空草稿
    // 去整体覆盖 oauth_client_json（数据丢失）。语义：用户看到哪份草稿，就提交哪份
    const draftReadyAtSubmit = oauthDraftReadyRef.current;
    const draftAtSubmit = oauthDraft;
    const authModeAtSubmit = authMode;
    const boundAtSubmit = oauthConnectionId !== undefined;
    try {
      if (!valid) return;
      const trimmedName = name.trim();
      const targetName = edit ? edit.name : trimmedName;
      // Task 8：镜像校验先行——OAuth 模式且有错 → 落字段下方并返回（不发任何请求，含同名预检）。
      // 返回前清掉旧的表单级错误：字段级红字才是可操作的，两路错误不同现
      if (authMode === 'oauth') {
        const fieldErrors = validateMcpOAuthDraft(oauthDraft);
        if (Object.keys(fieldErrors).length > 0) {
          setOauthErrors(fieldErrors);
          setError(null);
          return;
        }
        setOauthErrors({});
      }
      if (!activeWorkspaceId) { setError({ kind: 'general', message: '未激活的工作空间，无法启动 MCP' }); return; }
      // 一段态先做同名预检（与 JSON 导入流同手法）；list 失败不阻塞（主进程覆盖语义兜底）。
      // 编辑模式跳过——UPDATE 语义即覆盖自身条目，不存在「覆盖他人」歧义。
      // 本会话刚注册成功的名字也跳过（兜底/授权失败改完再点一次即可，预览口径）；
      // 用户改名后重新按「是否有同名」预检
      if (!edit && overwriteWarning === null && trimmedName !== registeredInSessionRef.current) {
        try {
          const installed = await ipc.resource.list({ type: 'mcp' });
          const names = new Set(installed.map((i) => i.slug));
          if (names.has(trimmedName)) { setOverwriteWarning(trimmedName); return; }
        } catch { /* 预检失败放行 */ }
      }
      setSubmitting(true);
      setError(null);
      setNeedsAuth(false);
      try {
        const parsedArgs = argsText.split('\n').map((s) => s.trim()).filter(Boolean);
        const payload = transport === 'http'
          ? {
              version: version.trim() || undefined,
              command: '',
              transport: 'streamable_http' as const,
              url: url.trim(),
              headers: rowsToRecord(headerRows),
            }
          : {
              version: version.trim() || undefined,
              command: command.trim(),
              args: parsedArgs,
              env: rowsToRecord(envRows),
              cwd: cwd.trim() || undefined,
            };
        if (edit) {
          await ipc.resource.updateMcpEntry(edit.name, payload);
          // 定义已落库：立刻通知父层刷新列表（启动失败 / 401 转授权时条目不能从列表缺席）
          onSaved?.();
        } else {
          await ipc.resource.registerMcp({ name: trimmedName, ...payload });
          // 定义已落库：立刻通知父层刷新列表（启动失败 / 401 转授权时条目不能从列表缺席）
          onSaved?.();
          // 注册成功即记住：本会话内对该名的再提交免同名预检（见上）
          registeredInSessionRef.current = trimmedName;
        }
        // Task 8：OAuth 预注册设置随表单一次保存（注册/覆盖成功之后、启动之前）。
        // 传输门是纵深防御：switchTransport 切回本地已复位 OAuth 态，这里再挡一道。
        // 保存判定（终审修复 2026-12-02）：
        //   - 已绑定编辑态跳过——认证方式只读、字段组由认证区块的「高级：OAuth 设置」接管，
        //     这里的空草稿不是「用户清空」，落库会抹掉已存 Client ID；
        //   - 编辑未绑定态**一律保存**——清空四项即清空（用户「撤销预注册、回到动态注册」
        //     的唯一入口；本表单是该条目编辑设置的全部界面）；
        //   - 新建态沿用「草稿全空不保存」（选了 OAuth 但什么都没填不写库）
        //   - 草稿未就绪（编辑预填 / 撤销授权后的重读在途）一律不保存——此刻的
        //     空草稿不是「用户清空」，落库会抹掉已存设置（终审修复 2026-12-02）
        // 四项判定全读入口快照（复审残余窗口修复 2026-12-02）：重读在这次提交的 IPC
        // 往返里落定也不改变裁定——那次提交拿的是撤销后的空草稿，不落库
        const shouldSaveOauth =
          transport === 'http' &&
          authModeAtSubmit === 'oauth' &&
          draftReadyAtSubmit &&
          !(edit && boundAtSubmit) &&
          (edit !== undefined || !draftIsBlank(draftAtSubmit));
        if (shouldSaveOauth) {
          try {
            await ipc.oauth.setMcpClientConfig(targetName, draftToInput(draftAtSubmit));
          } catch (err) {
            setError({ kind: 'oauth', message: (err as Error).message });
            return;
          }
        }
        // 组⑤：禁用态编辑保存后跳过预热（mcp.start 对禁用条目会抛「已禁用」）
        if (edit && !editEnabled) {
          onSuccess();
          onClose();
          return;
        }
        await ipc.mcp.start(activeWorkspaceId, targetName);
        onSuccess();
        onClose();
      } catch (err) {
        const message = (err as Error).message;
        // 401 → needs_reauth：原始报错（「MCP … 需要授权（HTTP 401）」）不再走红字（R9）。
        // 非 401 失败仍走红字。判定口径沿用主进程文案「需要授权」/错误码 needs_reauth。
        // Task 9 三分支（预览 v2 §2）：选了 OAuth 的远程注册自动发起授权；「无」兜底切到
        // OAuth（横幅带提示、不自动授权）；stdio 无认证方式选择器，维持既有横幅
        // （「去授权」走 envVar 重试——预注册设置与 stdio 无关，认证方式切了也不可见）
        if (message.includes('需要授权') || message.includes('needs_reauth')) {
          if (transport === 'http' && authMode === 'oauth') {
            await autoAuthorize(targetName);
          } else if (transport === 'http') {
            // 兜底：没选 OAuth、服务器却要授权——自动切到 OAuth（草稿保持为空不预填）、
            // 横幅说明原因；用户填好设置再提交，或直接点横幅「去授权」走自动注册
            setAuthMode('oauth');
            setNeedsAuth(true);
            setAuthSwitched(true);
          } else {
            setNeedsAuth(true);
          }
        } else {
          setError({ kind: 'general', message });
        }
      } finally {
        setSubmitting(false);
      }
    } finally {
      submitBusyRef.current = false;
    }
  };

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    void submitFlow();
  };

  /** 401 横幅「去授权」（非 OAuth 态）：就地发起授权（复用连接直接重试启动，否则开授权等待框） */
  const authorizeAndRetry = async (): Promise<void> => {
    if (authorizeRetryBusyRef.current) return;
    // 无活动工作空间是纯前置条件，不占用锁：先判再置位（评审轮 1——否则该 return
    // 留下 busy=true，后续 autoAuthorize / 本函数在同周期内全部 no-op）
    const targetName = edit ? edit.name : name.trim();
    if (!activeWorkspaceId) { setError({ kind: 'general', message: '未激活的工作空间，无法启动 MCP' }); return; }
    authorizeRetryBusyRef.current = true;
    try {
      const result = await ipc.oauth.beginAuthorizationForMcp(targetName, oauthEnvVar?.trim() || null);
      if (result.existingConnectionId) {
        await ipc.mcp.start(activeWorkspaceId, targetName);
        setNeedsAuth(false);
        onSuccess();
        return;
      }
      if (result.pendingId && result.authorizationUrl && result.redirectUri) {
        setAuthorizing({
          pendingId: result.pendingId,
          authorizationUrl: result.authorizationUrl,
          redirectUri: result.redirectUri,
        });
      }
    } catch (err) {
      setError({ kind: 'general', message: (err as Error).message });
    } finally {
      authorizeRetryBusyRef.current = false;
    }
  };

  const submitLabel = edit
    ? (submitting ? '保存中…' : '保存')
    : overwriteWarning !== null
      ? '确认覆盖'
      : submitting
        ? '注册中…'
        // Task 8：新建态选了 OAuth → 按钮预告「注册并授权」（授权发起 = 401 后自动，见 Task 9）；
        // 传输门防「切回本地后 authMode 残留」——switchTransport 已复位，这里再挡一道
        : transport === 'http' && authMode === 'oauth'
          ? '注册并授权'
          : '注册并启动';

  return (
    <Dialog open onClose={onClose} title={edit ? '编辑 MCP' : '快速创建 MCP'} width={448}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {loadingEdit ? (
          <div className="text-center text-tertiary text-sm py-8">加载中…</div>
        ) : (
        <>
        {edit ? (
          <div className="text-sm text-secondary">
            传输类型：<span className="text-primary">{transport === 'http' ? '远程（HTTP）' : '本地（stdio）'}</span>
          </div>
        ) : (
          <Segmented
            options={TRANSPORT_OPTIONS}
            value={transport}
            onChange={switchTransport}
            aria-label="传输类型"
          />
        )}
        {/* 名称是 agent 引用键（defaultMcps[].ref），编辑模式锁定不可改 */}
        <Input label="名称" value={name} onChange={(e) => { setOverwriteWarning(null); setName(e.target.value); }} placeholder="如：github" autoFocus disabled={Boolean(edit)} />
        <Input label="版本" value={version} onChange={(e) => { setOverwriteWarning(null); setVersion(e.target.value); }} placeholder="如：1.0.0（可选）" />

        {transport === 'stdio' ? (
          <>
            <Input label="命令" value={command} onChange={(e) => { setOverwriteWarning(null); setCommand(e.target.value); }} placeholder="如：npx" />
            <div className="flex flex-col gap-1">
              <label htmlFor="mcp-args" className="text-sm text-secondary">参数</label>
              <textarea
                id="mcp-args"
                value={argsText}
                onChange={(e) => { setOverwriteWarning(null); setArgsText(e.target.value); }}
                placeholder={'一行一个参数，如：\n-y\n@modelcontextprotocol/server-github'}
                rows={6}
                className="rounded-md border border-subtle bg-surface-2 px-3 py-2 text-[13px] font-mono text-primary placeholder:text-disabled focus:border-focus focus:outline-none resize-y"
              />
            </div>
            <details className="border border-subtle rounded-md px-3 py-2">
              <summary className="text-sm text-secondary cursor-pointer select-none">高级：环境变量与工作目录</summary>
              <div className="flex flex-col gap-2 pt-2">
                <KeyValueRows rows={envRows} onChange={(rows) => { setOverwriteWarning(null); setEnvRows(rows); }} keyPlaceholder="变量名" valuePlaceholder="值" addLabel="添加环境变量" ariaLabel="环境变量" />
                <Input label="工作目录" value={cwd} onChange={(e) => { setOverwriteWarning(null); setCwd(e.target.value); }} placeholder="如：/opt/project（可选，子进程 cwd）" />
                {edit && (
                  <McpAuthSection
                    mcpName={edit.name}
                    transport="stdio"
                    connectionId={oauthConnectionId}
                    envVar={oauthEnvVar}
                    onChange={handleAuthSectionChange}
                  />
                )}
              </div>
            </details>
          </>
        ) : (
          <>
            <Input label="URL" value={url} onChange={(e) => { setOverwriteWarning(null); setUrl(e.target.value); }} placeholder="https://mcp.example.com/mcp（自建本地服务可用 http://）" />
            {urlInvalid && <div className="text-status-error text-sm">URL 必须以 http:// 或 https:// 开头</div>}
            {urlInsecure && (
              <div className="text-status-warning text-sm">
                当前为非加密 http 连接，请求头（含 API Key）将明文传输，建议仅用于本地或可信内网的自建服务
              </div>
            )}
            {/* Task 8（预览 v2 §1）：认证方式行——已绑定编辑态只读（绑定即 OAuth，
                字段组由认证区块的「高级：OAuth 设置」接管）；未绑定给二态选择器，
                选 OAuth 出预注册字段组，切回「无」组隐藏、草稿保留在 state（不落库） */}
            {edit && oauthConnectionId ? (
              <div className="text-sm text-secondary">
                认证方式：<span className="text-primary">OAuth</span>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <span className="text-sm text-secondary">认证方式</span>
                  <Segmented
                    options={AUTH_MODE_OPTIONS}
                    value={authMode}
                    onChange={switchAuthMode}
                    aria-label="认证方式"
                  />
                </div>
                {/* 预注册设置读取失败（非「未注册」原因，如密钥环不可用）：认证方式仍按
                    「无」处理，但把原因留在表单里——黄色小字 + 可关闭，不占红字位 */}
                {oauthConfigWarning !== null && (
                  <div className="flex items-start gap-1.5 text-xs text-status-warning">
                    <span className="min-w-0 flex-1">
                      读取 OAuth 预注册设置失败：{oauthConfigWarning}（暂按「无」处理，可照常注册）
                    </span>
                    <button
                      type="button"
                      aria-label="关闭提示"
                      className="shrink-0 leading-none text-tertiary hover:text-primary"
                      onClick={() => setOauthConfigWarning(null)}
                    >
                      <X size={12} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                )}
                {/* 裁定 R22：错误块紧跟认证方式行、在字段组之前（预览 v2 §2） */}
                {inlineOAuthError && error?.kind === 'oauth' && <OAuthErrorBlock message={error.message} />}
                {authMode === 'oauth' && (
                  <McpOAuthFieldSet
                    draft={oauthDraft}
                    onChange={patchOauthDraft}
                    defaultCallbackUri={oauthDefaults}
                    errors={oauthErrors}
                    idPrefix="register-mcp-oauth"
                    // 撤销授权后重读在途：草稿马上会被重读结果整体替换，此刻的手输
                    // 要么被覆写（成功）、要么被清掉（拒绝）——禁用到期让用户白填
                    disabled={!oauthDraftReady}
                    footerHint="注册后自动打开浏览器完成授权；回调地址默认用上面这条，服务端登记了别的地址就在「更多设置」里覆盖。"
                  />
                )}
              </>
            )}
            <details className="border border-subtle rounded-md px-3 py-2">
              <summary className="text-sm text-secondary cursor-pointer select-none">高级：请求头</summary>
              <div className="pt-2">
                <KeyValueRows rows={headerRows} onChange={(rows) => { setOverwriteWarning(null); setHeaderRows(rows); }} keyPlaceholder="Header 名" valuePlaceholder="值" addLabel="添加请求头" ariaLabel="请求头" />
              </div>
            </details>
            {/* R12：binding 即标记——仅已绑定的编辑态展示 OAuth 管理点；
                未绑定时零 OAuth 痕迹（无认证/手填 Authorization 的 MCP 不被误导），
                绑定主路径 = 提交后 401 横幅。stdio 的高级区入口保留（无 401 触发器） */}
            {edit && oauthConnectionId && (
              <McpAuthSection
                mcpName={edit.name}
                transport="streamable_http"
                connectionId={oauthConnectionId}
                envVar={oauthEnvVar}
                onChange={handleAuthSectionChange}
              />
            )}
          </>
        )}

        {overwriteWarning !== null && (
          <div className="text-status-warning text-sm">将覆盖同名服务器：{overwriteWarning}</div>
        )}
        {needsAuth && (
          <McpNeedsAuthNotice
            hint={authSwitched ? '，已为你切到 OAuth' : undefined}
            onAuthorize={() => {
              // Task 9：OAuth 态「去授权」= 底部按钮同一条提交路径（先存设置再授权——
              // 兜底态填好 Client ID 后从横幅直接重提）；否则走既有就地授权重试
              if (transport === 'http' && authMode === 'oauth') void submitFlow();
              else void authorizeAndRetry();
            }}
          />
        )}
        {/* Task 8：错误分两路——OAuth 设置保存被拒走多行错误块；其余保持既有单行红字。
            R22：远程未绑定 OAuth 态的错误块已上移到认证方式行下（inlineOAuthError），
            此处只兜其余形态（已绑定编辑态 / stdio / 认证方式为「无」） */}
        {error?.kind === 'oauth' && !inlineOAuthError && <OAuthErrorBlock message={error.message} />}
        {error?.kind === 'general' && <div className="text-status-error text-sm">{error.message}</div>}
        <div className="flex gap-2 justify-end mt-2">
          <Button variant="ghost" type="button" onClick={onClose}>取消</Button>
          <Button type="submit" disabled={submitting || !valid}>{submitLabel}</Button>
        </div>
        </>
        )}
        {authorizing && (
          <AuthorizeDialog
            pendingId={authorizing.pendingId}
            authorizationUrl={authorizing.authorizationUrl}
            redirectUri={authorizing.redirectUri}
            onSuccess={() => {
              setAuthorizing(null);
              // 授权完成即绑定 + 驱逐池（主进程回写）——重试启动后走 onSuccess 刷新
              if (!activeWorkspaceId) return;
              void (async () => {
                try {
                  await ipc.mcp.start(activeWorkspaceId, edit ? edit.name : name.trim());
                  setNeedsAuth(false);
                  onSuccess();
                } catch (err) {
                  setError({ kind: 'general', message: (err as Error).message });
                }
              })();
            }}
            // Task 9：等待框里失败（换令牌被拒等）→ 经 onFailure 上抛，错误留在表单
            // OAuth 组（OAuthErrorBlock）；弹窗自身保持打开（§17-10）
            onFailure={(error) => setError({ kind: 'oauth', message: error.message })}
            onClose={() => setAuthorizing(null)}
          />
        )}
      </form>
    </Dialog>
  );
}
