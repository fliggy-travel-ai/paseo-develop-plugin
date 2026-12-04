import { chmod, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TaskOverviewNeedFileSchema, type TaskOverviewNeedFile } from '../../../shared/task-overview.ts';

/** 需求文件损坏：保留原文件，停写这个需求，直到文件能通过校验。 */
export class NeedFileCorruptError extends Error {
  readonly need: string;
  constructor(need: string, reason: string) {
    super(`需求 ${need} 的任务概览文件损坏，已停止写入，原文件保留：${reason}`);
    this.need = need;
  }
}

const NEED = /^\d{1,9}$/;

/**
 * 需求文件 `<目录>/<need>.json`。目录 0700，文件 0600，原子替换写入。
 * 同一需求的写入在进程内串行；`stop()` 之后不再写盘，并等已开始的写入结束。
 */
export class NeedStore {
  readonly directory: string;
  private readonly cache = new Map<string, TaskOverviewNeedFile>();
  /** 需求 → 上次读到时的文件修改时间和大小；没变时直接用缓存（或上次的损坏错误），不重新解析。 */
  private readonly stamps = new Map<string, { mtimeMs: number; size: number; error?: NeedFileCorruptError }>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(directory: string) {
    this.directory = directory;
  }

  private path(need: string): string {
    if (!NEED.test(need)) throw new Error(`需求键 ${need} 不是纯数字`);
    return join(this.directory, `${need}.json`);
  }

  /**
   * 读需求文件；不存在时返回 null；损坏时抛 `NeedFileCorruptError`。
   * 按文件修改时间和大小缓存：没变时不重新读盘解析；人工修好文件后修改时间变化，立即恢复。
   */
  async read(need: string): Promise<TaskOverviewNeedFile | null> {
    const path = this.path(need);
    let info: { mtimeMs: number; size: number };
    try { info = await stat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.forget(need); return null; }
      throw error;
    }
    const stamp = this.stamps.get(need);
    if (stamp && stamp.mtimeMs === info.mtimeMs && stamp.size === info.size) {
      if (stamp.error) throw stamp.error;
      const cached = this.cache.get(need);
      if (cached) return cached;
    }
    let text: string;
    try { text = await readFile(path, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.forget(need); return null; }
      throw error;
    }
    const corrupt = (reason: string) => {
      const error = new NeedFileCorruptError(need, reason);
      this.cache.delete(need);
      this.stamps.set(need, { mtimeMs: info.mtimeMs, size: info.size, error });
      return error;
    };
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw corrupt('不是有效 JSON'); }
    const result = TaskOverviewNeedFileSchema.safeParse(parsed);
    if (!result.success) throw corrupt(result.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || '根'}：${issue.message}`).join('；'));
    if (result.data.need !== need) throw corrupt(`文件中的需求键是 ${result.data.need}`);
    this.cache.set(need, result.data);
    this.stamps.set(need, { mtimeMs: info.mtimeMs, size: info.size });
    return result.data;
  }

  private forget(need: string) {
    this.cache.delete(need);
    this.stamps.delete(need);
  }

  /** 目录中全部需求键（文件名是纯数字的 .json）。 */
  async needs(): Promise<string[]> {
    try {
      return (await readdir(this.directory)).flatMap(name => {
        const match = /^(\d{1,9})\.json$/.exec(name);
        return match ? [match[1]!] : [];
      }).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /** 最近一次成功读写的内容（不读盘）。 */
  hasAlert(key: string): boolean {
    for (const file of this.cache.values()) if (file.alerts[key]) return true;
    return false;
  }

  cached(need: string): TaskOverviewNeedFile | undefined {
    return this.cache.get(need);
  }

  /**
   * 串行修改一个需求。`change` 拿到当前文件（不存在时为 null），返回 `{ file, result }`；
   * `file` 为 null 时不写盘。`change` 抛错时不写盘。文件损坏时不调用 `change`。
   */
  mutate<T>(need: string, change: (current: TaskOverviewNeedFile | null) => { file: TaskOverviewNeedFile | null; result: T } | Promise<{ file: TaskOverviewNeedFile | null; result: T }>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('插件已停止，任务概览不再写入'));
    const previous = this.chains.get(need) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (this.stopped) throw new Error('插件已停止，任务概览不再写入');
      const current = await this.read(need);
      const { file, result } = await change(current);
      if (file) {
        if (this.stopped) throw new Error('插件已停止，任务概览不再写入');
        const checked = TaskOverviewNeedFileSchema.parse(file);
        await this.write(need, checked);
      }
      return result;
    });
    // 队列和停止等待只关心结束，不关心成败；失败由调用方从 operation 收到。
    const tracked: Promise<void> = operation.then(() => {}, () => {}).finally(() => {
      this.inflight.delete(tracked);
      if (this.chains.get(need) === tracked) this.chains.delete(need);
    });
    this.inflight.add(tracked);
    this.chains.set(need, tracked);
    return operation;
  }

  private async write(need: string, file: TaskOverviewNeedFile): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const target = this.path(need);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, target);
    this.cache.set(need, file);
    const info = await stat(target);
    this.stamps.set(need, { mtimeMs: info.mtimeMs, size: info.size });
  }

  /**
   * 删除一个需求文件（插件自己的数据保留期到期）。与写入串行；`shouldRemove` 用最新内容再判断一次，
   * 返回 false 时不删。先改名再删除，读者不会读到写了一半的文件。文件损坏时不删除。
   */
  remove(need: string, shouldRemove: (current: TaskOverviewNeedFile) => boolean): Promise<boolean> {
    let removed = false;
    return this.mutate(need, async current => {
      if (!current || !shouldRemove(current)) return { file: null, result: false };
      if (this.stopped) throw new Error('插件已停止，任务概览不再写入');
      const target = this.path(need);
      const doomed = `${target}.${process.pid}.${Date.now()}.deleted`;
      await rename(target, doomed);
      await unlink(doomed);
      this.forget(need);
      removed = true;
      return { file: null, result: true };
    }).then(result => result && removed);
  }

  /** 停止写入，等已开始的写入结束。 */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.inflight]);
  }
}
