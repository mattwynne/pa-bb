import { ATLAS_EDGE, AtlasSlots, textureBudget } from './journal-atlas.ts';
import type { ThumbnailEdge } from './journal-atlas.ts';

type GL = WebGLRenderingContext | WebGL2RenderingContext;
type Instancing = {
  divisor(index: number, divisor: number): void;
  draw(instances: number): void;
};
export type GridContext = { gl: GL; name: 'webgl2' | 'webgl'; instancing: Instancing };

export function gridContext(canvas: HTMLCanvasElement): GridContext | null {
  const options: WebGLContextAttributes = {
    alpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance',
  };
  try {
    const gl = canvas.getContext('webgl2', options);
    if (gl) return { gl, name: 'webgl2', instancing: {
      divisor: (index, divisor) => gl.vertexAttribDivisor(index, divisor),
      draw: instances => gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances),
    } };
  } catch { /* WebGL may be disabled by the host */ }
  try {
    const gl = canvas.getContext('webgl', options);
    const extension = gl?.getExtension('ANGLE_instanced_arrays');
    if (gl && extension) return { gl, name: 'webgl', instancing: {
      divisor: (index, divisor) => extension.vertexAttribDivisorANGLE(index, divisor),
      draw: instances => extension.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, instances),
    } };
  } catch { /* use the DOM grid */ }
  return null;
}

const vertex = `
precision highp float;
ATTRIBUTE vec2 corner;
ATTRIBUTE vec4 rect;
ATTRIBUTE vec4 uv;
ATTRIBUTE vec4 tint;
uniform vec2 viewport;
VARYING mediump vec2 texturePoint;
VARYING mediump vec4 color;
void main() {
  vec2 p = (rect.xy + corner * rect.zw) / viewport;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  texturePoint = uv.xy + corner * uv.zw;
  color = tint;
}`;
const fragment = `
precision mediump float;
uniform sampler2D atlas;
VARYING mediump vec2 texturePoint;
VARYING mediump vec4 color;
void main() {
  vec4 pixel = SAMPLE(atlas, texturePoint);
  OUTPUT = vec4(pixel.rgb * color.rgb, pixel.a) * color.a;
}`;

function shader({ gl, name }: GridContext, stage: number, source: string) {
  const modern = name === 'webgl2';
  const vertexStage = stage === gl.VERTEX_SHADER;
  const prefix = modern ? '#version 300 es\n' : '';
  const macros = vertexStage
    ? `#define ATTRIBUTE ${modern ? 'in' : 'attribute'}\n#define VARYING ${modern ? 'out' : 'varying'}\n`
    : `#define VARYING ${modern ? 'in' : 'varying'}\n#define SAMPLE ${modern ? 'texture' : 'texture2D'}\n`
      + (modern ? 'out mediump vec4 result;\n#define OUTPUT result\n' : '#define OUTPUT gl_FragColor\n');
  const compiled = gl.createShader(stage);
  if (!compiled) throw new Error('Journal shader allocation failed');
  gl.shaderSource(compiled, prefix + macros + source);
  gl.compileShader(compiled);
  if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) {
    gl.deleteShader(compiled);
    throw new Error('Journal shader compilation failed');
  }
  return compiled;
}

function createProgram(context: GridContext) {
  const { gl } = context;
  const program = gl.createProgram();
  if (!program) throw new Error('Journal GL program allocation failed');
  const shaders: WebGLShader[] = [];
  try {
    shaders.push(shader(context, gl.VERTEX_SHADER, vertex));
    shaders.push(shader(context, gl.FRAGMENT_SHADER, fragment));
    for (const stage of shaders) gl.attachShader(program, stage);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Journal GL program link failed');
    return program;
  } catch (error) { gl.deleteProgram(program); throw error; }
  finally { for (const stage of shaders) gl.deleteShader(stage); }
}

const INSTANCE_FLOATS = 12;
class RenderBatch {
  data = new Float32Array(INSTANCE_FLOATS * 32);
  length = 0;
  readonly texture: WebGLTexture;
  constructor(texture: WebGLTexture) { this.texture = texture; }

  add(x: number, y: number, tile: number, u: number, v: number, span: number, color: number, shade: number, opacity: number) {
    if (this.length === this.data.length) {
      const larger = new Float32Array(this.length * 2);
      larger.set(this.data);
      this.data = larger;
    }
    const data = this.data;
    let at = this.length;
    data[at++] = x; data[at++] = y; data[at++] = tile; data[at++] = tile;
    data[at++] = u; data[at++] = v; data[at++] = span; data[at++] = span;
    data[at++] = (color >> 16) / 255 * shade; data[at++] = ((color >> 8) & 255) / 255 * shade;
    data[at++] = (color & 255) / 255 * shade; data[at++] = opacity;
    this.length = at;
  }
}

type TextureTile = { batch: RenderBatch; u: number; v: number; span: number };
const edges = [64, 256, 512] as const;

export class JournalWebGL {
  private readonly program: WebGLProgram;
  private readonly corners: WebGLBuffer;
  private readonly instances: WebGLBuffer;
  private readonly viewport: WebGLUniformLocation | null;
  private readonly batches: RenderBatch[] = [];
  private readonly blank: RenderBatch;
  private readonly slots: Record<ThumbnailEdge, AtlasSlots>;
  private readonly pages: Record<ThumbnailEdge, RenderBatch[]> = { 64: [], 256: [], 512: [] };
  private frame = 0;
  private cssWidth = 0;
  private cssHeight = 0;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: GridContext;

  constructor(canvas: HTMLCanvasElement, context: GridContext, bytes?: number) {
    this.canvas = canvas;
    this.context = context;
    const { gl, instancing } = context;
    const limits = textureBudget(bytes);
    if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < ATLAS_EDGE || !limits[256]) throw new Error('Journal atlas unsupported');
    this.slots = { 64: new AtlasSlots(64, limits[64]), 256: new AtlasSlots(256, limits[256]), 512: new AtlasSlots(512, limits[512]) };
    this.program = createProgram(context);
    const corners = gl.createBuffer();
    const instances = gl.createBuffer();
    if (!corners || !instances) {
      gl.deleteProgram(this.program);
      gl.deleteBuffer(corners); gl.deleteBuffer(instances);
      throw new Error('Journal GL buffer allocation failed');
    }
    this.corners = corners;
    this.instances = instances;
    gl.useProgram(this.program);
    this.viewport = gl.getUniformLocation(this.program, 'viewport');
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(this.program, 'corner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instances);
    ['rect', 'uv', 'tint'].forEach((name, index) => {
      const attribute = gl.getAttribLocation(this.program, name);
      gl.enableVertexAttribArray(attribute);
      gl.vertexAttribPointer(attribute, 4, gl.FLOAT, false, INSTANCE_FLOATS * 4, index * 16);
      instancing.divisor(attribute, 1);
    });
    gl.enable(gl.BLEND);
    // Each layout contributes its share of premultiplied color and alpha.
    // Alpha-over would darken the same photo as it fades against itself.
    gl.blendFunc(gl.ONE, gl.ONE);
    try {
      this.blank = this.texture(1, new Uint8Array([255, 255, 255, 255]));
      if (gl.getError() !== gl.NO_ERROR) throw new Error('Journal GL texture storage unavailable');
    }
    catch (error) { this.dispose(); throw error; }
  }

  private texture(edge: number, pixels: Uint8Array | null) {
    const { gl } = this.context;
    const texture = gl.createTexture();
    if (!texture) throw new Error('Journal GL texture allocation failed');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, edge, edge, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const batch = new RenderBatch(texture);
    this.batches.push(batch);
    return batch;
  }

  upload(key: string, edge: ThumbnailEdge, pixels: Uint8ClampedArray<ArrayBuffer>) {
    const slot = this.slots[edge].acquire(key, this.frame);
    if (!slot) return;
    const { gl } = this.context;
    const pages = this.pages[edge];
    pages[slot.page] ??= this.texture(ATLAS_EDGE, null);
    gl.bindTexture(gl.TEXTURE_2D, pages[slot.page].texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, slot.x, slot.y, edge, edge, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  }

  tile(key: string, edge: ThumbnailEdge): TextureTile | undefined {
    const slot = this.slots[edge].get(key, this.frame);
    if (slot) return { batch: this.pages[edge][slot.page], u: (slot.x + .5) / ATLAS_EDGE,
      v: (slot.y + .5) / ATLAS_EDGE, span: (edge - 1) / ATLAS_EDGE };
  }

  begin(width: number, height: number, ratio: number) {
    const pixelsWide = Math.max(1, Math.round(width * ratio));
    const pixelsTall = Math.max(1, Math.round(height * ratio));
    const { gl } = this.context;
    if (pixelsWide !== this.canvas.width || pixelsTall !== this.canvas.height) {
      this.canvas.width = pixelsWide;
      this.canvas.height = pixelsTall;
      gl.viewport(0, 0, pixelsWide, pixelsTall);
    }
    if (width !== this.cssWidth || height !== this.cssHeight) {
      this.cssWidth = width;
      this.cssHeight = height;
      gl.uniform2f(this.viewport, width, height);
    }
    this.frame++;
  }

  quad(x: number, y: number, tile: number, opacity: number, color: number, shade: number, texture?: TextureTile) {
    const batch = texture?.batch ?? this.blank;
    batch.add(x, y, tile, texture?.u ?? .5, texture?.v ?? .5, texture?.span ?? 0, texture ? 0xffffff : color, shade, opacity);
  }

  draw() {
    const { gl, instancing } = this.context;
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const batch of this.batches) {
      if (!batch.length) continue;
      gl.bindTexture(gl.TEXTURE_2D, batch.texture);
      gl.bufferData(gl.ARRAY_BUFFER, batch.data.subarray(0, batch.length), gl.STREAM_DRAW);
      instancing.draw(batch.length / INSTANCE_FLOATS);
      batch.length = 0;
    }
  }

  dispose() {
    const { gl } = this.context;
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.corners);
    gl.deleteBuffer(this.instances);
    for (const { texture } of this.batches) gl.deleteTexture(texture);
    for (const edge of edges) this.pages[edge].length = 0;
  }
}
