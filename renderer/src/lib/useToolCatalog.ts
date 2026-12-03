// renderer/src/lib/useToolCatalog.ts
// 工具目录 hook（v2.x 单一真相源，spec §4.3）：数据来自 IPC tools:getCatalog，
// 模块级缓存 + 单飞去重——多组件共享一次请求。失败置 error 不抛出，
// 消费方（能力配置区）降级为错误提示，不阻塞表单其余字段。
import { useEffect, useState } from 'react';
import { ipc } from '../ipc/client';
import type { ToolCatalogEntry, ToolCatalogPayload } from '../ipc/types';

export interface ToolCatalogGroup {
  label: string;
  emoji: string;
  tools: string[];
}

export interface ToolCatalogData {
  entries: ToolCatalogEntry[];
  categories: ToolCatalogGroup[];
  safeMinimum: string[];
  allTools: string[];
  /** 协作机制工具名单（只读；不是可勾选项——用于「未识别」判定排除，见 catalog-entry.ts） */
  mechanismTools: ReadonlySet<string>;
  /** 工具英文名 → 中文显示名；目录未含的名字回退英文名（勾选值/提交仍是英文 name） */
  displayName: (name: string) => string;
}

let cache: ToolCatalogData | null = null;
let inFlight: Promise<ToolCatalogData> | null = null;

function derive(payload: ToolCatalogPayload): ToolCatalogData {
  const entries = payload.tools;
  const order: string[] = [];
  const byCat = new Map<string, ToolCatalogGroup>();
  const displayByTool = new Map<string, string>(entries.map((e) => [e.name, e.displayName]));
  for (const e of entries) {
    let g = byCat.get(e.category);
    if (!g) {
      g = { label: e.category, emoji: e.categoryEmoji, tools: [] };
      byCat.set(e.category, g);
      order.push(e.category);
    }
    g.tools.push(e.name);
  }
  return {
    entries,
    categories: order.map((c) => byCat.get(c)!),
    safeMinimum: entries.filter((e) => e.defaultOn).map((e) => e.name),
    allTools: entries.map((e) => e.name),
    mechanismTools: new Set(payload.mechanismTools),
    displayName: (name: string) => displayByTool.get(name) ?? name,
  };
}

export function useToolCatalog(): { data: ToolCatalogData | null; error: string | null } {
  const [data, setData] = useState<ToolCatalogData | null>(cache);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cache) {
      setData(cache);
      return;
    }
    if (!inFlight) {
      // 失败后允许重试：inFlight 复位（缓存只记成功）
      inFlight = ipc.tools
        .getCatalog()
        .then(derive)
        .then((d) => {
          cache = d;
          return d;
        });
      inFlight.catch(() => {
        inFlight = null;
      });
    }
    let cancelled = false;
    void inFlight
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { data, error };
}
