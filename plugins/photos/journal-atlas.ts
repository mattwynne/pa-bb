export type ThumbnailEdge = 64 | 256 | 512;

export const ATLAS_EDGE = 1024;
export const ATLAS_PAGE_BYTES = ATLAS_EDGE * ATLAS_EDGE * 4;
export const DEFAULT_ATLAS_BYTES = 64 * 1024 * 1024;
// Leave room below 192 MiB for drawing buffers and in-flight uploads.
export const MAX_ATLAS_BYTES = 160 * 1024 * 1024;

export function textureBudget(bytes = DEFAULT_ATLAS_BYTES) {
  const pages = Math.floor(Math.min(MAX_ATLAS_BYTES, Math.max(0, bytes)) / ATLAS_PAGE_BYTES);
  const sharp = pages >= 3 ? Math.max(1, Math.floor(pages / 8)) : 0;
  const dense = pages >= 2 ? Math.max(1, Math.floor(pages / 4)) : 0;
  return { 64: dense, 256: pages - dense - sharp, 512: sharp };
}

type AtlasSlot = { page: number; x: number; y: number; touched: number };

export class AtlasSlots {
  private readonly slots = new Map<string, AtlasSlot>();
  private readonly across: number;
  private readonly perPage: number;
  private readonly capacity: number;
  private readonly edge: ThumbnailEdge;

  constructor(edge: ThumbnailEdge, pages: number) {
    this.edge = edge;
    this.across = ATLAS_EDGE / edge;
    this.perPage = this.across ** 2;
    this.capacity = this.perPage * pages;
  }

  get(key: string, frame: number) {
    const slot = this.slots.get(key);
    if (slot) slot.touched = frame;
    return slot;
  }

  acquire(key: string, frame: number) {
    const existing = this.get(key, frame);
    if (existing || !this.capacity) return existing;
    let slot: AtlasSlot;
    const count = this.slots.size;
    if (count < this.capacity) {
      slot = { page: Math.floor(count / this.perPage), x: count % this.across * this.edge,
        y: Math.floor(count % this.perPage / this.across) * this.edge, touched: frame };
    } else {
      let oldest: [string, AtlasSlot] | undefined;
      for (const entry of this.slots) {
        if (entry[1].touched < frame && (!oldest || entry[1].touched < oldest[1].touched)) oldest = entry;
      }
      if (!oldest) return;
      this.slots.delete(oldest[0]);
      slot = oldest[1];
      slot.touched = frame;
    }
    this.slots.set(key, slot);
    return slot;
  }
}

export function thumbnailEdge(tile: number, ratio: number, sharp: boolean): ThumbnailEdge {
  if (sharp) return 512;
  return tile * ratio <= 96 ? 64 : 256;
}
