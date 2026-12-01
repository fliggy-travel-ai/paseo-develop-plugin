import type { TaskOverviewGraph } from '../../shared/task-overview.ts';

/**
 * 拓扑图的几何布局（纯函数，单元测试覆盖）。
 *
 * 分层和层内顺序由服务端视图给出（`graph.layers`），这里只换算坐标和折线：
 * - 节点按层自上而下，层内从左到右居中排列。
 * - 依赖边：从上游底边中点向下到“层下通道”，水平到下游的横坐标，再向下到下游顶边。
 *   跨过中间层的边先走左侧边道，避免压住中间层的节点。
 * - 等待边：同样的走法，但横向错开、跨层时走右侧边道，画成虚线。
 * 每条边拆成水平段和竖直段，由界面用绝对定位的 View 画出；箭头在终点朝下。
 */

export const NODE_W = 112;
export const NODE_H = 64;
export const GAP_X = 12;
export const GAP_Y = 40;
export const PAD_X = 16;
export const PAD_TOP = 18;
export const PAD_BOTTOM = 14;
/** 等待边相对节点中线的横向偏移，避免和依赖边重叠。 */
export const WAIT_OFFSET_FROM = -18;
export const WAIT_OFFSET_TO = 26;
/** 等待边的通道比依赖边低这么多，二者分开。 */
export const WAIT_CHANNEL_SHIFT = 7;
const GUTTER_STEP = 4;

export interface NodeBox {
  key: string;
  layer: number;
  x: number;
  y: number;
}

export interface Segment {
  /** h：水平段，从 (x, y) 向右 length；v：竖直段，从 (x, y) 向下 length。 */
  dir: 'h' | 'v';
  x: number;
  y: number;
  length: number;
}

export interface EdgePath {
  from: string;
  to: string;
  kind: 'dependency' | 'wait';
  segments: Segment[];
  /** 箭头尖端位置（下游顶边）。 */
  arrow: { x: number; y: number };
}

export interface GraphLayout {
  width: number;
  height: number;
  nodes: Map<string, NodeBox>;
  edges: EdgePath[];
}

function line(dir: 'h' | 'v', a: number, b: number, fixed: number): Segment | null {
  const start = Math.min(a, b);
  const length = Math.abs(b - a);
  if (length < 0.5) return null;
  return dir === 'h' ? { dir, x: start, y: fixed, length } : { dir, x: fixed, y: start, length };
}

/** 把一串直角拐点转换成水平段和竖直段。 */
export function polyline(points: readonly { x: number; y: number }[]): Segment[] {
  const segments: Segment[] = [];
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const segment = Math.abs(a.y - b.y) < 0.5 ? line('h', a.x, b.x, a.y) : line('v', a.y, b.y, a.x);
    if (segment) segments.push(segment);
  }
  return segments;
}

export function layoutGraph(graph: Pick<TaskOverviewGraph, 'layers' | 'edges' | 'waitEdges'>, minWidth = 0): GraphLayout {
  const layers = graph.layers.filter(layer => layer.length > 0);
  const widest = Math.max(0, ...layers.map(layer => layer.length));
  const contentWidth = widest * NODE_W + Math.max(0, widest - 1) * GAP_X;
  const width = Math.max(minWidth, contentWidth + PAD_X * 2);
  const step = NODE_H + GAP_Y;
  const height = layers.length ? PAD_TOP + (layers.length - 1) * step + NODE_H + PAD_BOTTOM : 0;

  const nodes = new Map<string, NodeBox>();
  layers.forEach((layer, layerIndex) => {
    const rowWidth = layer.length * NODE_W + (layer.length - 1) * GAP_X;
    const left = (width - rowWidth) / 2;
    layer.forEach((key, position) => {
      nodes.set(key, { key, layer: layerIndex, x: left + position * (NODE_W + GAP_X), y: PAD_TOP + layerIndex * step });
    });
  });

  const below = (layer: number) => PAD_TOP + layer * step + NODE_H + GAP_Y / 2;
  const above = (layer: number) => PAD_TOP + layer * step - GAP_Y / 2;
  let leftLane = 0;
  let rightLane = 0;

  const route = (from: NodeBox, to: NodeBox, kind: EdgePath['kind']): EdgePath => {
    const wait = kind === 'wait';
    const sx = from.x + NODE_W / 2 + (wait ? WAIT_OFFSET_FROM : 0);
    const tx = to.x + NODE_W / 2 + (wait ? WAIT_OFFSET_TO : 0);
    const sy = from.y + NODE_H;
    const ty = to.y;
    const shift = wait ? WAIT_CHANNEL_SHIFT : 0;
    const points: { x: number; y: number }[] = [{ x: sx, y: sy }];
    if (to.layer === from.layer + 1) {
      const channel = below(from.layer) + shift;
      points.push({ x: sx, y: channel }, { x: tx, y: channel });
    } else {
      // 跨层、同层或向上：走边道，不压中间层的节点。
      const lane = wait ? width - PAD_X / 2 + (rightLane++ % 3) * GUTTER_STEP - GUTTER_STEP : PAD_X / 2 - (leftLane++ % 3) * GUTTER_STEP + GUTTER_STEP;
      const out = below(from.layer) + shift;
      const into = above(to.layer) + shift;
      points.push({ x: sx, y: out }, { x: lane, y: out }, { x: lane, y: into }, { x: tx, y: into });
    }
    points.push({ x: tx, y: ty });
    return { from: from.key, to: to.key, kind, segments: polyline(points), arrow: { x: tx, y: ty } };
  };

  const edges: EdgePath[] = [];
  for (const edge of graph.edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (from && to && from !== to) edges.push(route(from, to, 'dependency'));
  }
  // 等待边：from 是等待的工单，to 是被等的工单。箭头指向等待的一方，与 UI 稿一致。
  for (const edge of graph.waitEdges) {
    const waiter = nodes.get(edge.from);
    const awaited = nodes.get(edge.to);
    if (waiter && awaited && waiter !== awaited) edges.push(route(awaited, waiter, 'wait'));
  }
  return { width, height, nodes, edges };
}

/** 默认视图：手机、窄栏、工单多时用列表。 */
export const LIST_WIDTH_BELOW = 360;
export const LIST_TICKETS_FROM = 30;

export function defaultViewMode(input: { compact: boolean; width: number | null; tickets: number }): 'graph' | 'list' {
  if (input.compact) return 'list';
  if (input.width !== null && input.width < LIST_WIDTH_BELOW) return 'list';
  if (input.tickets >= LIST_TICKETS_FROM) return 'list';
  return 'graph';
}
