import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { StreamedText } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import type { quotaRow } from "../../shared/claude-accounts.ts";
import { AutoResumeToggle } from "./auto-resume-toggle.tsx";
import { countdown } from "./format.ts";
import type { QuotaWaitsStore } from "./waits-store.ts";

type QuotaMessageProps = PluginTimelineItemProps<z.output<typeof quotaRow>>;

/**
 * 聊天中的额度不足卡片。继续时间按消息核对（claude-accounts.retry-status），
 * 自动继续选择读写共享状态，与输入框上方标签的弹出层同时更新。
 */
export function createQuotaMessage(store: QuotaWaitsStore): ComponentType<QuotaMessageProps> {
  return function QuotaMessage({ item, agentId, theme, layout, timestamp }: QuotaMessageProps) {
    const itemTimestamp = timestamp instanceof Date && Number.isFinite(timestamp.getTime()) ? timestamp.getTime() : undefined;
    const state = useSyncExternalStore(store.subscribe, store.getState);
    const enabled = state.choices.get(agentId) ?? false;
    const [retryAt, setRetryAt] = useState<number | null>(null);
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [now, setNow] = useState(Date.now());
    const [unavailable, setUnavailable] = useState(false);
    useEffect(() => {
      let active = true;
      const release = store.retain(agentId);
      const refresh = async () => {
        try {
          const next = await store.readCard({
            agentId,
            text: item.data.text,
            messageId: item.data.messageId,
            ...(itemTimestamp !== undefined ? { timestamp: itemTimestamp } : {}),
          });
          if (!active) return;
          setRetryAt(next);
          setUnavailable(false);
        } catch {
          if (active) { setRetryAt(null); setUnavailable(true); }
        }
      };
      void refresh();
      const poll = setInterval(() => void refresh(), 10_000);
      const clock = setInterval(() => setNow(Date.now()), 1000);
      return () => { active = false; release(); clearInterval(poll); clearInterval(clock); };
    }, [agentId, item.data.text, item.data.messageId, itemTimestamp]);

    const toggle = async () => {
      setSaving(true);
      setSaveFailed(false);
      try {
        await store.setAutoResume(agentId, !enabled);
      } catch {
        setSaveFailed(true);
      } finally {
        setSaving(false);
      }
    };

    const hint = !enabled ? "已关闭，这个会话不会自动继续"
      : retryAt !== null && retryAt > now ? `预计 ${countdown(retryAt - now)}后检查并继续`
      : "正在检查会话，准备继续";
    return <View style={{ gap: 8 }}>
      <StreamedText text={item.data.text} phase={item.data.phase} />
      {(retryAt !== null || unavailable) && <View style={{ backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, padding: layout.compact ? 10 : 12, gap: 4 }}>
        {unavailable
          ? <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>无法确认自动继续状态</Text>
          : <AutoResumeToggle theme={theme} enabled={enabled} saving={saving} onToggle={() => void toggle()} />}
        {!unavailable && <Text style={{ color: theme.colors.foregroundMuted }}>{saveFailed ? "保存失败，请重试" : hint}</Text>}
      </View>}
    </View>;
  };
}
