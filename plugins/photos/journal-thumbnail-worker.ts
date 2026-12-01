import type { ThumbnailEdge } from './journal-atlas.ts';

export type ThumbnailDecode = { id: number; blob: Blob; edge: ThumbnailEdge; persist: boolean };
export type DecodedThumbnail = { id: number; pixels: Uint8ClampedArray<ArrayBuffer>; color: number; small?: Blob };
export type ThumbnailReply = DecodedThumbnail | { id: number; error: true } | { ready: boolean };

// BB ships a single app bundle. Keep the worker entry self-contained so it
// can run from that bundle without a separate asset URL or an HTTP handler.
function thumbnailWorker() {
  const worker = self as unknown as {
    onmessage: (message: MessageEvent<ThumbnailDecode>) => void;
    postMessage(value: ThumbnailReply, transfer?: Transferable[]): void;
  };
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    worker.postMessage({ ready: false });
    return;
  }
  const square = new OffscreenCanvas(1, 1);
  const crop = square.getContext('2d', { alpha: false, willReadFrequently: true });
  const preview = new OffscreenCanvas(1, 1);
  const smallImage = preview.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!crop || !smallImage) { worker.postMessage({ ready: false }); return; }
  worker.postMessage({ ready: true });

  worker.onmessage = async ({ data: { id, blob, edge, persist } }) => {
    let source: ImageBitmap | undefined;
    try {
      source = await createImageBitmap(blob);
      const { width, height } = source;
      const side = Math.min(width, height);
      if (square.width !== edge) { square.width = edge; square.height = edge; }
      crop.imageSmoothingQuality = 'high';
      crop.drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, edge, edge);
      const pixels = crop.getImageData(0, 0, edge, edge).data;
      let red = 0, green = 0, blue = 0;
      const step = edge / 8;
      for (let row = step / 2; row < edge; row += step) {
        for (let col = step / 2; col < edge; col += step) {
          const offset = (row * edge + col) * 4;
          red += pixels[offset]; green += pixels[offset + 1]; blue += pixels[offset + 2];
        }
      }
      const color = (Math.round(red / 64) << 16) | (Math.round(green / 64) << 8) | Math.round(blue / 64);
      let small: Blob | undefined;
      if (persist && side > edge) {
        // Keep the original aspect ratio for the selection tray and viewer.
        const scale = Math.min(edge / side, 3 * edge / Math.max(width, height));
        preview.width = Math.max(1, Math.round(width * scale));
        preview.height = Math.max(1, Math.round(height * scale));
        smallImage.imageSmoothingQuality = 'high';
        smallImage.drawImage(source, 0, 0, preview.width, preview.height);
        try { small = await preview.convertToBlob({ type: 'image/jpeg', quality: .8 }); }
        catch { /* an optional cache variant */ }
      }
      // Transfer ownership of the bytes. Passing a GPU-backed canvas bitmap
      // to texSubImage2D can force a synchronous cross-context copy.
      worker.postMessage({ id, pixels, color, small }, [pixels.buffer]);
    } catch { worker.postMessage({ id, error: true }); }
    finally { source?.close(); }
  };
}

export function createThumbnailWorker() {
  const url = URL.createObjectURL(new Blob([`(${thumbnailWorker.toString()})();`], { type: 'text/javascript' }));
  try { return new Worker(url, { name: 'Journal thumbnails' }); }
  finally { URL.revokeObjectURL(url); }
}
