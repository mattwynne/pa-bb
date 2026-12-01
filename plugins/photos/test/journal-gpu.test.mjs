import assert from 'node:assert/strict';
import test from 'node:test';
import { ATLAS_PAGE_BYTES, AtlasSlots, MAX_ATLAS_BYTES, textureBudget, thumbnailEdge } from '../journal-atlas.ts';
import { beginGridZoom, finishGridZoom, gridScrollTrack, hitGridTile, restLayer, springLayers, visibleTiles, zoomLayers,
  ZOOM_SETTLE_MS } from '../journal-gpu-model.ts';
import { gridGeometry } from '../journal-model.ts';
import { gridContext } from '../journal-webgl.ts';

test('every interpolated layout keeps the same photo and crop point under moving fingers', () => {
  const width = 390, height = 730, count = 100_000;
  const zoom = beginGridZoom(width, height, count, 0, 0, 25_123_456, { x: 175, y: 364 });
  const midpoint = { x: 210, y: 377 };
  for (let step = 0; step <= 200; step++) {
    const size = zoom.sizes[0] * (zoom.sizes.at(-1) / zoom.sizes[0]) ** (step / 200);
    const layers = zoomLayers(zoom, midpoint, size);
    assert.ok(layers.length <= 2);
    assert.ok(Math.abs(layers.reduce((sum, layer) => sum + layer.opacity, 0) - 1) < 1e-8);
    for (const layer of layers) {
      assert.equal(hitGridTile(layer, midpoint, count), zoom.anchor.index);
      const slot = zoom.anchor.index + layer.leading;
      const dx = midpoint.x - (layer.x + slot % layer.columns * layer.stride);
      const dy = midpoint.y - (layer.y + Math.floor(slot / layer.columns) * layer.stride);
      assert.ok(Math.abs(dx / layer.tile - zoom.anchor.fractionX) < 1e-8);
      assert.ok(Math.abs(dy / layer.tile - zoom.anchor.fractionY) < 1e-8);
      const window = visibleTiles(layer, width, height, count);
      assert.ok((window.lastCol - window.firstCol) * (window.lastRow - window.firstRow) < 600);
    }
  }
  const dense = finishGridZoom(zoom, midpoint, zoom.sizes.at(-1), count, height, false);
  assert.equal(dense.level, 4);
  assert.equal(hitGridTile(restLayer(dense, dense.top), dense, count), zoom.anchor.index);
  assert.deepEqual(springLayers(zoom, midpoint, zoom.sizes[2], dense, ZOOM_SETTLE_MS), [restLayer(dense, dense.top)]);
  assert.equal(finishGridZoom(zoom, midpoint, zoom.sizes.at(-1), count, height, true).top, zoom.top);
});

test('zoom continues through exact level boundaries and springs without reassigning the anchor', () => {
  const count = 9_000;
  const point = { x: 174, y: 211 };
  const zoom = beginGridZoom(390, 690, count, 2, 1, 61_300, point);
  for (const size of zoom.sizes) {
    const layer = zoomLayers(zoom, point, size)[0];
    assert.equal(layer.tile, size);
    assert.equal(layer.opacity, 1);
  }
  const destination = { x: 325, y: 275 };
  const target = finishGridZoom(zoom, destination, zoom.sizes[4], count, 690, false);
  assert.notEqual(target.leading, zoom.layouts[4].leading);
  for (const time of [0, 40, 90, 170, 219]) {
    const layers = springLayers(zoom, destination, zoom.sizes[3], target, time);
    assert.ok(Math.abs(layers.reduce((sum, layer) => sum + layer.opacity, 0) - 1) < 1e-8);
    const lead = layers.at(-1);
    const slot = zoom.anchor.index + lead.leading;
    assert.ok(Math.abs(lead.y + Math.floor(slot / lead.columns) * lead.stride + lead.tile * zoom.anchor.fractionY - destination.y) < 1e-8);
  }
});

test('hit-testing rejects gutters, leading empty cells and a partial last row', () => {
  const layer = restLayer({ geometry: gridGeometry(300, 1), leading: 1 }, 40);
  const { stride, tile } = layer;
  assert.equal(hitGridTile(layer, { x: 20, y: 20 }, 4), null);
  assert.equal(hitGridTile(layer, { x: stride + 7, y: 20 }, 4), 0);
  assert.equal(hitGridTile(layer, { x: stride + tile + 1, y: 20 }, 4), null);
  assert.equal(hitGridTile(layer, { x: 20, y: tile - 39 }, 4), null);
  assert.equal(hitGridTile(layer, { x: 20, y: stride - 35 }, 4), 2);
  assert.equal(hitGridTile(layer, { x: 2 * stride + 7, y: stride - 35 }, 4), null);
});

test('the native scroll track represents the full library within browser size limits', () => {
  const geometry = gridGeometry(1020, 0);
  const count = 120_000;
  const track = gridScrollTrack(count, geometry, 0, 730);
  assert.equal(track.height, 16_000_000);
  assert.ok(track.scale > 1);
  const lastTop = (track.height - 730) * track.scale;
  assert.equal(hitGridTile(restLayer({ geometry, leading: 0 }, lastTop), { x: 800, y: 728 }, count), count - 1);
  assert.equal(gridScrollTrack(count, gridGeometry(1020, 4), 0, 730).scale, 1);
  assert.deepEqual(gridScrollTrack(0, geometry, 0, 730), { height: 0, scale: 1 });
});

test('the texture budget is enforced across tiers and LRU never evicts a tile used this frame', () => {
  const pages = budget => Object.values(textureBudget(budget)).reduce((a, b) => a + b, 0);
  assert.equal(pages(Infinity) * ATLAS_PAGE_BYTES, MAX_ATLAS_BYTES);
  assert.equal(pages(), 16);
  assert.equal(pages(ATLAS_PAGE_BYTES * 2 - 1), 1);
  assert.equal(pages(0), 0);
  assert.equal(thumbnailEdge(26, 2, false), 64);
  assert.equal(thumbnailEdge(80, 2, false), 256);
  assert.equal(thumbnailEdge(128, 1, true), 512);
  const slots = new AtlasSlots(512, 1);
  ['a', 'b', 'c', 'd'].forEach(key => assert.ok(slots.acquire(key, 1)));
  assert.equal(slots.acquire('e', 1), undefined);
  slots.get('a', 2);
  const reused = slots.acquire('e', 2);
  assert.deepEqual(reused, { page: 0, x: 512, y: 0, touched: 2 });
  assert.ok(slots.get('a', 2));
  assert.equal(slots.get('b', 2), undefined);
  assert.equal(new AtlasSlots(512, 0).acquire('a', 1), undefined);
});

test('WebGL2 is preferred, WebGL1 needs instancing and unavailable GL selects the DOM', () => {
  const calls = [];
  const extension = {};
  const gl1 = { getExtension: name => name === 'ANGLE_instanced_arrays' ? extension : null };
  const modern = { getContext: name => { calls.push(name); return {}; } };
  assert.equal(gridContext(modern).name, 'webgl2');
  assert.deepEqual(calls, ['webgl2']);
  assert.equal(gridContext({ getContext: name => name === 'webgl' ? gl1 : null }).name, 'webgl');
  assert.equal(gridContext({ getContext: name => name === 'webgl' ? { getExtension: () => null } : null }), null);
  assert.equal(gridContext({ getContext: () => { throw new Error('disabled'); } }), null);
});
