import { z } from 'zod';

/**
 * machine.json 的 `hostDisk` 区块。本机剩余磁盘（可选：剩余内存）低于设定值时，先把提醒交给正在运行的总协调会话；
 * 没有总协调会话时，按 `cleanup` 另建一个只负责清理的会话。不提醒在办需求的主会话。
 * 没有配置 `cleanup` 时，没有总协调会话的提醒只写日志。
 */
export const HostDiskSectionSchema = z.strictObject({
  /** 检查的挂载点。 */
  paths: z.array(z.string().min(1)).min(1).default(['/']),
  /** 任一挂载点剩余空间低于这个值（GiB）时提醒。 */
  minFreeDiskGiB: z.number().positive().default(20),
  /** 剩余内存低于这个值（GiB）时提醒；不配置就不检查内存。 */
  minFreeMemoryGiB: z.number().positive().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).default(10),
  /** 同一主机仍低于设定值时，两次提醒的最短间隔。 */
  repeatMinutes: z.number().int().min(1).max(10080).default(120),
  /** 总协调会话的标题前缀；带 `role=chief-of-staff` 标签的会话也算。 */
  chiefTitlePrefix: z.string().min(1).default('【DSH issue 整理与派发】'),
  cleanup: z.strictObject({
    provider: z.string().min(1),
    model: z.string().min(1),
    modeId: z.string().min(1).optional(),
    cwd: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
  }).optional(),
});
export type HostDiskSection = z.infer<typeof HostDiskSectionSchema>;
export const HOST_DISK_FALLBACK: HostDiskSection = HostDiskSectionSchema.parse({});
