import { anchorGrid, clamp, GRID_LEVELS, gridAnchor, gridGeometry, pinchLevel, pinchSize } from './journal-model.ts';
import type { Point } from './journal-model.ts';

export type GridGeometry = ReturnType<typeof gridGeometry>;
export type GridLayer = GridGeometry & {
  leading: number;
  x: number;
  y: number;
  opacity: number;
};
type Anchor = ReturnType<typeof gridAnchor>;
type ZoomLayout = { geometry: GridGeometry; leading: number };

export function restLayer({ geometry, leading }: ZoomLayout, top: number): GridLayer {
  return { ...geometry, leading, x: 0, y: -top, opacity: 1 };
}

/** Invert the projection so work scales with the viewport, even mid-pinch. */
export function visibleTiles(layer: GridLayer, width: number, height: number, count: number) {
  const { stride, tile, leading, x, y, columns } = layer;
  const firstRow = Math.max(0, Math.floor((-y - tile) / stride) + 1);
  const lastRow = Math.min(Math.ceil((count + leading) / columns), Math.ceil((height - y) / stride));
  const firstCol = Math.max(0, Math.floor((-x - tile) / stride) + 1);
  const lastCol = Math.min(columns, Math.ceil((width - x) / stride));
  return { firstRow, lastRow, firstCol, lastCol };
}

export function hitGridTile(layer: GridLayer, point: Point, count: number) {
  const { stride, tile, leading, x, y, columns } = layer;
  const col = Math.floor((point.x - x) / stride);
  const row = Math.floor((point.y - y) / stride);
  const at = row * columns + col - leading;
  if (col < 0 || col >= columns || row < 0 || at < 0 || at >= count ||
    point.x - x - col * stride >= tile || point.y - y - row * stride >= tile) return null;
  return at;
}

export function beginGridZoom(width: number, height: number, count: number, level: number, leading: number, top: number, point: Point) {
  const geometries = GRID_LEVELS.map((_, index) => gridGeometry(width, index));
  const anchor = gridAnchor(geometries[level], leading, top, point, count);
  const layouts = geometries.map((geometry, index) => ({
    geometry,
    leading: index === level ? leading : anchorGrid(geometry, anchor, point, count, height).leading,
  }));
  return { anchor, layouts, sizes: geometries.map(geometry => geometry.tile), level, point, top };
}
export type GridZoom = ReturnType<typeof beginGridZoom>;

function project({ geometry, leading }: ZoomLayout, anchor: Anchor, point: Point, size: number, opacity: number): GridLayer {
  const { columns, stride, tile } = geometry;
  const scale = size / tile;
  const slot = anchor.index + leading;
  const x = point.x - (slot % columns * stride + anchor.fractionX * tile) * scale;
  // Subtract the anchor before drawing. The shader works in viewport pixels
  // even if the native scrollbar is millions of pixels into the library.
  const y = point.y - (Math.floor(slot / columns) * stride + anchor.fractionY * tile) * scale;
  return { columns, stride: stride * scale, tile: size, gap: geometry.gap * scale, leading, x, y, opacity };
}

export function zoomLayers(zoom: GridZoom, point: Point, rawSize: number): GridLayer[] {
  const { sizes, layouts, anchor } = zoom;
  const size = pinchSize(rawSize, sizes.at(-1)!, sizes[0]);
  const lower = sizes.findIndex(value => size >= value);
  if (lower <= 0) {
    const level = lower === -1 ? sizes.length - 1 : 0;
    return [project(layouts[level], anchor, point, size, 1)];
  }
  const upper = lower - 1;
  const blend = Math.log(sizes[upper] / size) / Math.log(sizes[upper] / sizes[lower]);
  if (blend >= 1 - 1e-8) return [project(layouts[lower], anchor, point, size, 1)];
  return [project(layouts[upper], anchor, point, size, 1 - blend), project(layouts[lower], anchor, point, size, blend)];
}

export function finishGridZoom(zoom: GridZoom, point: Point, rawSize: number, count: number, height: number, cancelled: boolean) {
  const level = pinchLevel(zoom.sizes, cancelled ? zoom.sizes[zoom.level] : rawSize, zoom.level, 0);
  const geometry = zoom.layouts[level].geometry;
  const view = cancelled ? { ...zoom.point, leading: zoom.layouts[level].leading, top: zoom.top }
    : anchorGrid(geometry, zoom.anchor, point, count, height);
  return { ...view, level, geometry };
}
export type GridZoomTarget = ReturnType<typeof finishGridZoom>;

export const ZOOM_SETTLE_MS = 220;

export function springLayers(zoom: GridZoom, point: Point, rawSize: number, target: GridZoomTarget, elapsed: number) {
  const time = clamp(elapsed / ZOOM_SETTLE_MS, 0, 1);
  if (time === 1) return [restLayer(target, target.top)];
  // Critically damped interpolation, normalized to land exactly on the
  // canonical native scroll layout on the final frame.
  const spring = (1 - (1 + 7 * time) * Math.exp(-7 * time)) / (1 - 8 * Math.exp(-7));
  const interpolate = (from: number, to: number) => from + (to - from) * spring;
  const placement = { x: interpolate(point.x, target.x), y: interpolate(point.y, target.y) };
  const size = Math.exp(interpolate(Math.log(rawSize), Math.log(target.geometry.tile)));
  const layers = zoomLayers(zoom, placement, size);
  if (target.leading === zoom.layouts[target.level].leading) return layers;
  // A wide translation of the fingers can choose another column at rest.
  // Fade into that row alignment without replacing the live projection.
  for (const layer of layers) layer.opacity *= 1 - spring;
  layers.push(project(target, zoom.anchor, placement, pinchSize(size, zoom.sizes.at(-1)!, zoom.sizes[0]), spring));
  return layers;
}

export function gridScrollTrack(count: number, { columns, tile, stride }: GridGeometry, leading: number, viewport: number) {
  const rows = Math.ceil((count + leading) / columns);
  const content = rows ? (rows - 1) * stride + tile : 0;
  // Chromium and WebKit cap element heights. Compress the native track only
  // when the largest zoom on a very large library would exceed that limit.
  const height = Math.min(content, 16_000_000);
  const scale = height < content ? (content - viewport) / (height - viewport) : 1;
  return { height, scale };
}
