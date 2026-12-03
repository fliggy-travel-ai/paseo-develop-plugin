import { z } from 'zod';
import { createSettingsStore, type SettingsStore } from '../../core/settings-store.ts';

const schema = z.strictObject({ groups: z.array(z.string()).optional() });

/** 同一插件实例的所有通知共用。控制台显示当前冲突，日志按排序后的编号集合跨重载去重。 */
export class EscalationTargetAlerts {
  private readonly store: SettingsStore<{ groups: string[] }>;
  private readonly log: (line: string) => void;
  private readonly reported: Set<string>;
  private current: string | null = null;

  constructor(path: string, log: (line: string) => void = line => console.warn(`[开发自动化·升级通知] ${line}`)) {
    this.store = createSettingsStore(path, schema, { groups: [] as string[] });
    this.log = log;
    this.reported = new Set(this.store.read().groups);
    if (this.store.error()) this.log('幕僚长候选告警记录无法读取，请检查状态文件');
  }

  observe(ids: readonly string[]) {
    const group = [...new Set(ids)].sort();
    this.current = group.length > 1 ? `幕僚长工作区有多个总协调候选（${group.join('、')}）` : null;
    if (!this.current) return;
    const key = JSON.stringify(group);
    if (this.reported.has(key)) return;
    this.reported.add(key);
    if (!this.store.error()) {
      try { this.store.update({ groups: [...this.reported] }); }
      catch { this.log('幕僚长候选告警记录无法写入，请检查状态文件'); }
    }
    this.log(this.current);
  }

  alert() { return this.current; }
}
