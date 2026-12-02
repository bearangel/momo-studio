// renderer/src/components/oauth/McpNeedsAuthNotice.tsx
// 「需要授权」横幅（spec §13.4 / 预览 v2 区块 E）：注册或启动返回 needs_reauth 时展示。
import { AlertTriangle } from 'lucide-react';
import { Button } from '../ui/Button';

export function McpNeedsAuthNotice({ onAuthorize, hint }: { onAuthorize: () => void; hint?: string }) {
  return (
    <div className="flex items-center gap-2 rounded-md bg-status-warning-tint px-3 py-2 text-sm text-status-warning">
      <AlertTriangle size={16} strokeWidth={1.75} aria-hidden />
      {/* hint（Task 9）：401 兜底自动切到 OAuth 时追加「，已为你切到 OAuth」 */}
      <span className="grow">该服务器需要 OAuth 授权{hint}</span>
      {/* 2026-12-02 验收 D2：hint 让整行变长时按钮曾被挤成两行——按钮自身不收缩、不折行，
          长文案由左侧 grow 的 span 消化 */}
      <Button size="sm" variant="secondary" onClick={onAuthorize} className="shrink-0 whitespace-nowrap">去授权</Button>
    </div>
  );
}
