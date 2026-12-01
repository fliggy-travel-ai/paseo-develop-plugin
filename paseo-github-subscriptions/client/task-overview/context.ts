import type { PluginSurfaceProps } from '@getpaseo/plugin/client';
import { createContext, useContext } from 'react';
import type { SessionCard, TaskOverviewView, TicketNode } from '../../shared/task-overview.ts';
import type { Colors } from './format.ts';
import type { TaskOverviewStore } from './store.ts';

export interface PanelContextValue {
  c: Colors;
  now: number;
  compact: boolean;
  view: TaskOverviewView;
  workspaceId: string;
  tickets: ReadonlyMap<string, TicketNode>;
  cards: ReadonlyMap<string, SessionCard>;
  hostName(hostId: string): string;
  selected: string | null;
  select(key: string): void;
  navigation: PluginSurfaceProps['navigation'];
  /** 本客户端所在主机的 serverId；不知道时为 null。 */
  clientHostId: string | null;
  store: Pick<TaskOverviewStore, 'requestLink'>;
  openUrl(url: string): void;
}

export const PanelContext = createContext<PanelContextValue | null>(null);

export function usePanel(): PanelContextValue {
  const value = useContext(PanelContext);
  if (!value) throw new Error('任务概览缺少上下文');
  return value;
}
