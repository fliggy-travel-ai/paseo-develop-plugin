import type { PluginButtonContentProps } from '@getpaseo/plugin/client';
import { useEffect, useState, useSyncExternalStore, type ComponentType } from 'react';
import { Text, View } from 'react-native';
import { AutoResumeToggle } from './auto-resume-toggle.tsx';
import { quotaWaitHint } from './format.ts';
import type { QuotaWaitsStore } from './waits-store.ts';

/** 额度标签的弹出层：倒计时说明和「额度恢复后自动继续」开关，与消息卡片共用同一份会话选择。 */
export function createQuotaPillPopover(store: QuotaWaitsStore): ComponentType<PluginButtonContentProps> {
  return function QuotaPillPopover(props: PluginButtonContentProps) {
    const { theme, layout } = props;
    const agentId = props.context === 'agent' ? props.agentId : null;
    const state = useSyncExternalStore(store.subscribe, store.getState);
    const wait = agentId ? state.waits.get(agentId) ?? null : null;
    const [now, setNow] = useState(Date.now());
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [readFailed, setReadFailed] = useState(false);
    // 保存中先显示用户刚选的值，失败时恢复。
    const [pending, setPending] = useState<boolean | null>(null);

    useEffect(() => {
      if (!agentId) return;
      let active = true;
      store.refreshAgent(agentId).then(() => { if (active) setReadFailed(false); }, () => { if (active) setReadFailed(true); });
      const clock = setInterval(() => setNow(Date.now()), 1000);
      return () => { active = false; clearInterval(clock); };
    }, [agentId]);

    const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
    const box = { padding: layout.compact ? 14 : 16, gap: 10, minWidth: layout.compact ? 0 : 320 };
    if (!agentId || !wait) {
      return <View style={box}>
        <Text style={{ color: theme.colors.foreground, fontWeight: '600' }}>Claude 额度</Text>
        <Text style={muted}>{readFailed || state.error ? '无法确认自动继续状态，请稍后再试' : '这个会话已不在等额度。'}</Text>
      </View>;
    }

    const enabled = pending ?? wait.autoResume;
    const toggle = async () => {
      const next = !enabled;
      setPending(next);
      setSaving(true);
      setSaveFailed(false);
      try {
        await store.setAutoResume(agentId, next);
      } catch {
        setSaveFailed(true);
      } finally {
        setPending(null);
        setSaving(false);
      }
    };

    return <View style={box}>
      <Text style={{ color: theme.colors.foreground, fontWeight: '600' }}>Claude 额度已用尽</Text>
      <AutoResumeToggle theme={theme} enabled={enabled} saving={saving} onToggle={() => void toggle()} />
      <Text style={muted}>{saveFailed ? '保存失败，请重试' : quotaWaitHint({ ...wait, autoResume: enabled }, now)}</Text>
      {readFailed || state.error ? <Text style={muted}>状态可能不是最新，正在重试读取</Text> : null}
    </View>;
  };
}
