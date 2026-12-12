#!/usr/bin/env node
// sketch render <spec.json> <out.svg> | check <spec.json>
//
// Draws a diagram as a hand-drawn sketch: lumpy pen loops, wobbly lines, pen arrowheads and handwriting on paper.
// The SVG embeds its font and paints its own paper, so it looks the same on GitHub in light and dark mode. Each
// element's wobble is seeded by its id, so moving one shape leaves the rest of the drawing unchanged. `check` refuses
// a sketch whose labels collide or whose lines run through shapes they don't connect; `render` runs it first.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Point = [number, number];
export type Outline = 'pen' | 'thick' | 'dashed';
export type LineStyle = 'solid' | 'dashed' | 'double';
export type Arrow = 'none' | 'end';

export interface Shape {
    id: string;
    x: number;
    y: number;
    rx: number;
    ry: number;
    label?: string;
    lines?: string[];
    outline?: Outline;
}

export interface Link {
    from: string;
    to: string;
    via?: Point[];
    color?: string;
    style?: LineStyle;
    arrow?: Arrow;
}

export interface Note {
    x: number;
    y: number;
    text: string;
    size?: number;
    anchor?: 'start' | 'middle' | 'end';
    bold?: boolean;
    faint?: boolean;
    boxed?: boolean;
}

export interface KeyItem {
    label: string;
    tag?: string;
    boxed?: boolean;
    color?: string;
    style?: LineStyle;
    arrow?: Arrow;
    outline?: Outline;
}

export interface Key {
    x: number;
    y: number;
    title?: string;
    items: KeyItem[];
    columns?: number;
    column_width?: number;
}

export interface Spec {
    title?: string;
    width: number;
    height: number;
    seed?: number;
    shapes: Shape[];
    links: Link[];
    notes?: Note[];
    key?: Key;
}

interface Row {
    text: string;
    x: number;
    y: number;
    size: number;
    anchor: 'start' | 'middle' | 'end';
    bold: boolean;
    faint: boolean;
    boxed?: boolean;
    owner: string;
}

export const INK = '#2b2b2b';
export const PAPER = '#fbf8f1';
const FAINT = '#5f5a52';
const FONT = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'caveat.woff2');
const LABEL_SIZE = 27;
const LINES_SIZE = 19;
const KEY_SIZE = 18;
const KEY_ROW = 26;
const GAP = 5;
const CHAR_WIDTH = 0.42;
// How far a box drawn around text stands off from it, across and down.
export const BOX_PAD: Point = [7, 5];
const OUTLINES: Outline[] = ['pen', 'thick', 'dashed'];
const STYLES: LineStyle[] = ['solid', 'dashed', 'double'];
const ARROWS: Arrow[] = ['none', 'end'];
const COLOR = /^#[0-9a-f]{6}$/i;

const is_num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const is_point = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && is_num(p[0]) && is_num(p[1]);

export function validate_spec(input: unknown): string[] {
    const spec = input as Partial<Spec>;
    const errors: string[] = [];
    if (!is_num(spec?.width) || !is_num(spec?.height)) errors.push('width and height must be numbers');
    if (!Array.isArray(spec?.shapes)) errors.push('shapes must be a list');
    if (!Array.isArray(spec?.links)) errors.push('links must be a list');
    if (errors.length) return errors;

    const ids = new Set<string>();
    spec.shapes!.forEach((shape, i) => {
        const where = `shape ${shape?.id ?? `#${i}`}`;
        if (typeof shape?.id !== 'string' || !shape.id) errors.push(`${where}: needs an id`);
        else if (ids.has(shape.id)) errors.push(`${where}: the id is used twice`);
        else ids.add(shape.id);
        for (const k of ['x', 'y', 'rx', 'ry'] as const)
            if (!is_num(shape?.[k])) errors.push(`${where}: ${k} must be a number`);
        if (!shape?.label && !shape?.lines?.length) errors.push(`${where}: needs a label or lines`);
        if (shape?.outline !== undefined && !OUTLINES.includes(shape.outline)) {
            errors.push(`${where}: outline must be one of ${OUTLINES.join(', ')}`);
        }
    });
    spec.links!.forEach((link) => {
        const where = `link ${link?.from} -> ${link?.to}`;
        for (const end of [link?.from, link?.to]) if (!ids.has(end)) errors.push(`${where}: no shape called ${end}`);
        if (link?.from === link?.to) errors.push(`${where}: a link needs two different shapes`);
        errors.push(...check_line_look(where, link));
        if (link?.via !== undefined && !(Array.isArray(link.via) && link.via.every(is_point))) {
            errors.push(`${where}: via must be a list of [x, y] points`);
        }
    });
    (spec.notes ?? []).forEach((note, i) => {
        if (!is_num(note?.x) || !is_num(note?.y) || typeof note?.text !== 'string') {
            errors.push(`note #${i}: needs x, y and text`);
        }
    });
    if (spec.key !== undefined) {
        if (!is_num(spec.key.x) || !is_num(spec.key.y) || !Array.isArray(spec.key.items)) {
            errors.push('key: needs x, y and items');
        } else if (
            (spec.key.columns !== undefined && !is_num(spec.key.columns)) ||
            (spec.key.column_width !== undefined && !is_num(spec.key.column_width))
        ) {
            errors.push('key: columns and column_width must be numbers');
        } else {
            spec.key.items.forEach((item) => {
                const where = `key item ${item?.label}`;
                if (typeof item?.label !== 'string' || !item.label) errors.push('key item: needs a label');
                if (item?.tag !== undefined && (typeof item.tag !== 'string' || !item.tag))
                    errors.push(`${where}: tag must be some text`);
                errors.push(...check_line_look(where, item));
                if (item?.outline !== undefined && !OUTLINES.includes(item.outline)) {
                    errors.push(`${where}: outline must be one of ${OUTLINES.join(', ')}`);
                }
            });
        }
    }
    return errors;
}

function check_line_look(where: string, look: { color?: string; style?: LineStyle; arrow?: Arrow }): string[] {
    const errors: string[] = [];
    if (look?.color !== undefined && !COLOR.test(look.color)) errors.push(`${where}: color must look like #1a2b3c`);
    if (look?.style !== undefined && !STYLES.includes(look.style))
        errors.push(`${where}: style must be one of ${STYLES.join(', ')}`);
    if (look?.arrow !== undefined && !ARROWS.includes(look.arrow))
        errors.push(`${where}: arrow must be one of ${ARROWS.join(', ')}`);
    return errors;
}

// ---- geometry ----

export function edge_point(shape: Shape, toward: Point, gap = GAP): Point {
    const dx = toward[0] - shape.x;
    const dy = toward[1] - shape.y;
    const t = 1 / Math.hypot(dx / (shape.rx + gap), dy / (shape.ry + gap));
    return [shape.x + dx * t, shape.y + dy * t];
}

export function link_points(link: Link, shapes: Map<string, Shape>): Point[] {
    const a = shapes.get(link.from)!;
    const b = shapes.get(link.to)!;
    const via = link.via ?? [];
    return [edge_point(a, via[0] ?? [b.x, b.y]), ...via, edge_point(b, via[via.length - 1] ?? [a.x, a.y])];
}

const inside = (shape: Shape, p: Point, k = 1) =>
    ((p[0] - shape.x) / (shape.rx * k)) ** 2 + ((p[1] - shape.y) / (shape.ry * k)) ** 2 < 1;

function samples(points: Point[], step = 4): Point[] {
    const out: Point[] = [];
    for (let i = 0; i < points.length - 1; i++) {
        const [a, b] = [points[i], points[i + 1]];
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
        for (let j = 0; j <= n; j++) out.push([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n]);
    }
    return out;
}

// ---- text layout, shared by drawing and checking ----

function shape_rows(shape: Shape): Row[] {
    const rows: { text: string; size: number; bold: boolean; faint: boolean }[] = [];
    if (shape.label) rows.push({ text: shape.label, size: LABEL_SIZE, bold: true, faint: false });
    for (const text of shape.lines ?? []) rows.push({ text, size: LINES_SIZE, bold: false, faint: true });
    const total = rows.reduce((sum, r) => sum + r.size, 0);
    let y = shape.y - total / 2;
    return rows.map((r) => {
        y += r.size;
        return { ...r, x: shape.x, y: y - r.size / 2, anchor: 'middle', owner: `shape:${shape.id}` };
    });
}

// Where each key item's sample sits: items fill the first column top to bottom, then the next.
// Rows sit a little further apart when the key has boxed tags, so their boxes don't touch.
function key_slots(key: Key): { item: KeyItem; x: number; y: number }[] {
    const columns = key.columns ?? 1;
    const per_column = Math.ceil(key.items.length / columns);
    const row = key.items.some((item) => item.boxed) ? KEY_ROW + 4 : KEY_ROW;
    const top = key.y + (key.title ? KEY_ROW + 2 : 0);
    return key.items.map((item, i) => ({
        item,
        x: key.x + Math.floor(i / per_column) * (key.column_width ?? 300),
        y: top + (i % per_column) * row
    }));
}

// A key item shows a sample of the line or outline it explains, or, with a tag, that short text instead, boxed if
// the map boxes it. A tag wider than a sample pushes its label along.
function key_rows(key: Key): Row[] {
    // Each item is its own owner, so check finds an item that runs into the next column.
    const rows: Row[] = key_slots(key).flatMap(({ item, x, y }, i): Row[] => {
        if (!item.tag)
            return [{ text: item.label, x: x + 58, y, size: KEY_SIZE, anchor: 'start', bold: false, faint: false, owner: `key:${i}` }];
        const half = (item.tag.length * KEY_SIZE * CHAR_WIDTH) / 2 + (item.boxed ? BOX_PAD[0] : 0);
        return [
            { text: item.tag, x: x + 23, y, size: KEY_SIZE, anchor: 'middle', bold: true, faint: false, boxed: item.boxed, owner: `key:${i}` },
            { text: item.label, x: x + Math.max(58, 23 + half + 10), y, size: KEY_SIZE, anchor: 'start', bold: false, faint: false, owner: `key:${i}` }
        ];
    });
    if (key.title)
        rows.unshift({
            text: key.title,
            x: key.x,
            y: key.y,
            size: 22,
            anchor: 'start',
            bold: true,
            faint: false,
            owner: 'key:title'
        });
    return rows;
}

function all_rows(spec: Spec): Row[] {
    const notes: Row[] = (spec.notes ?? []).map((n, i) => ({
        text: n.text,
        x: n.x,
        y: n.y,
        size: n.size ?? LINES_SIZE,
        anchor: n.anchor ?? 'middle',
        bold: n.bold ?? false,
        faint: n.faint ?? false,
        boxed: n.boxed ?? false,
        owner: `note:${i}`
    }));
    return [...spec.shapes.flatMap(shape_rows), ...(spec.key ? key_rows(spec.key) : []), ...notes];
}

// The space a row of text takes, including any box drawn round it.
function box(row: Row): [number, number, number, number] {
    const w = row.text.length * row.size * CHAR_WIDTH;
    const x0 = row.anchor === 'start' ? row.x : row.anchor === 'end' ? row.x - w : row.x - w / 2;
    const [px, py] = row.boxed ? BOX_PAD : [0, 0];
    return [x0 - px, row.y - row.size * 0.45 - py, x0 + w + px, row.y + row.size * 0.45 + py];
}

const in_box = (b: number[], p: Point, pad = 0) =>
    p[0] > b[0] - pad && p[0] < b[2] + pad && p[1] > b[1] - pad && p[1] < b[3] + pad;

// ---- check ----

export function check_spec(spec: Spec): string[] {
    const issues: string[] = [];
    const shapes = new Map(spec.shapes.map((s) => [s.id, s]));
    const rows = all_rows(spec).map((row) => ({ row, box: box(row) }));

    for (let i = 0; i < rows.length; i++) {
        for (let j = i + 1; j < rows.length; j++) {
            const [a, b] = [rows[i], rows[j]];
            if (a.row.owner === b.row.owner) continue;
            if (a.box[0] < b.box[2] && b.box[0] < a.box[2] && a.box[1] < b.box[3] && b.box[1] < a.box[3]) {
                issues.push(`"${a.row.text}" overlaps "${b.row.text}"`);
            }
        }
    }
    for (const { row, box: b } of rows) {
        for (const shape of spec.shapes) {
            if (row.owner === `shape:${shape.id}`) continue;
            const corners: Point[] = [
                [b[0], b[1]],
                [b[2], b[1]],
                [b[0], b[3]],
                [b[2], b[3]],
                [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]
            ];
            if (corners.some((p) => inside(shape, p))) issues.push(`"${row.text}" sits on shape ${shape.id}`);
        }
    }
    for (const { row, box: b } of rows)
        if (b[0] < 0 || b[1] < 0 || b[2] > spec.width || b[3] > spec.height) issues.push(`"${row.text}" runs off the edge`);
    for (const shape of spec.shapes)
        if (shape.x - shape.rx < 0 || shape.y - shape.ry < 0 || shape.x + shape.rx > spec.width || shape.y + shape.ry > spec.height)
            issues.push(`shape ${shape.id} runs off the edge`);
    for (const shape of spec.shapes) {
        for (const row of shape_rows(shape)) {
            const dy = (row.y - shape.y) / shape.ry;
            const room = 2 * shape.rx * Math.sqrt(Math.max(0, 1 - dy * dy)) * 0.98;
            if (row.text.length * row.size * CHAR_WIDTH > room)
                issues.push(`"${row.text}" is wider than shape ${shape.id}`);
        }
    }
    for (let i = 0; i < spec.shapes.length; i++) {
        for (let j = i + 1; j < spec.shapes.length; j++) {
            const [a, b] = [spec.shapes[i], spec.shapes[j]];
            const rim = Array.from({ length: 48 }, (_, k): Point => [
                a.x + Math.cos((k * Math.PI) / 24) * a.rx,
                a.y + Math.sin((k * Math.PI) / 24) * a.ry
            ]);
            if (rim.some((p) => inside(b, p))) issues.push(`shapes ${a.id} and ${b.id} overlap`);
        }
    }
    for (const link of spec.links) {
        const name = `link ${link.from} -> ${link.to}`;
        const path = samples(link_points(link, shapes));
        for (const shape of spec.shapes) {
            if (shape.id === link.from || shape.id === link.to) continue;
            if (path.some((p) => inside(shape, p, 0.97))) issues.push(`${name} runs through shape ${shape.id}`);
        }
        for (const { row, box: b } of rows) {
            if (row.owner === `shape:${link.from}` || row.owner === `shape:${link.to}`) continue;
            if (path.some((p) => in_box(b, p, -1))) issues.push(`${name} crosses "${row.text}"`);
        }
    }
    return [...new Set(issues)];
}

// ---- drawing ----

function hash(text: string): number {
    let h = 2166136261;
    for (const c of text) {
        h ^= c.codePointAt(0)!;
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function pen(seed: number, id: string) {
    let s = hash(`${seed}:${id}`);
    const next = () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next, wobble: (a: number) => (next() * 2 - 1) * a };
}

const f = (n: number) => (Math.round(n * 10) / 10).toString();
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function smooth(pts: Point[]): string {
    let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
    for (let i = 0; i < pts.length - 1; i++) {
        const [p0, p1, p2, p3] = [pts[i - 1] ?? pts[i], pts[i], pts[i + 1], pts[i + 2] ?? pts[i + 1]];
        d +=
            ` C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)}` +
            ` ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
    }
    return d;
}

function path(d: string, color: string, width: number, opacity = 1, dash?: string): string {
    const extra = (opacity < 1 ? ` opacity="${opacity}"` : '') + (dash ? ` stroke-dasharray="${dash}"` : '');
    return `<path class="i" d="${d}" stroke="${color}" stroke-width="${width}"${extra}/>`;
}

function draw_blob(shape: Shape, p: ReturnType<typeof pen>, color = INK): string {
    const jit = Math.min(0.11, 14 / Math.max(shape.rx, shape.ry));
    const widths = shape.outline === 'thick' ? [3.2, 2, 1] : [1.8, 1];
    const dash = shape.outline === 'dashed' ? '8 7' : undefined;
    return widths
        .map((width, pass) => {
            const n = 8;
            const a0 = p.next() * Math.PI * 2;
            const over = 0.35 + p.next() * 0.3;
            const pts: Point[] = [];
            for (let i = 0; i <= n; i++) {
                const a = a0 + (i * 2 * Math.PI) / n;
                const k = 1 + p.wobble(jit);
                pts.push([
                    shape.x + Math.cos(a) * shape.rx * k + p.wobble(2),
                    shape.y + Math.sin(a) * shape.ry * k + p.wobble(2)
                ]);
            }
            const a = a0 + 2 * Math.PI + over;
            pts.push([
                shape.x + Math.cos(a) * shape.rx * (1 + p.wobble(jit * 0.6)),
                shape.y + Math.sin(a) * shape.ry * (1 + p.wobble(jit * 0.6))
            ]);
            return path(smooth(pts), color, width, pass ? 0.45 : 1, dash);
        })
        .join('');
}

function normals(pts: Point[]): Point[] {
    return pts.map((_, i) => {
        const a = pts[Math.max(0, i - 1)];
        const b = pts[Math.min(pts.length - 1, i + 1)];
        const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        return [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
    });
}

function draw_line(
    pts: Point[],
    p: ReturnType<typeof pen>,
    look: { color?: string; style?: LineStyle; arrow?: Arrow }
): string {
    const color = look.color ?? INK;
    const dash = look.style === 'dashed' ? '9 7' : undefined;
    const offsets = look.style === 'double' ? [-2.6, 2.6] : [0, 0];
    const widths = look.style === 'double' ? [1.5, 1.5] : [1.7, 0.9];
    const ns = normals(pts);
    let out = offsets
        .map((off, pass) => {
            const q = pts.map((pt, i): Point => [
                pt[0] + ns[i][0] * off + p.wobble(1.8),
                pt[1] + ns[i][1] * off + p.wobble(1.8)
            ]);
            let d: string;
            if (q.length === 2) {
                const w = p.wobble(5);
                const mid: Point = [(q[0][0] + q[1][0]) / 2 + ns[0][0] * w, (q[0][1] + q[1][1]) / 2 + ns[0][1] * w];
                d = `M${f(q[0][0])},${f(q[0][1])} Q${f(mid[0])},${f(mid[1])} ${f(q[1][0])},${f(q[1][1])}`;
            } else d = smooth(q);
            const faint = look.style !== 'double' && pass === 1;
            return path(d, color, widths[pass], faint ? 0.45 : 1, dash);
        })
        .join('');
    if (look.arrow === 'end') {
        const [tip, from] = [pts[pts.length - 1], pts[pts.length - 2]];
        const a = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
        for (const pass of [0, 1]) {
            const len = 15 + p.wobble(2);
            const spread = 0.42 + p.wobble(0.06);
            const t: Point = [tip[0] + p.wobble(1.2), tip[1] + p.wobble(1.2)];
            const l: Point = [t[0] - Math.cos(a - spread) * len, t[1] - Math.sin(a - spread) * len];
            const r: Point = [t[0] - Math.cos(a + spread) * len, t[1] - Math.sin(a + spread) * len];
            out += path(
                `M${f(l[0])},${f(l[1])} L${f(t[0])},${f(t[1])} L${f(r[0])},${f(r[1])}`,
                color,
                pass ? 1 : 1.9,
                pass ? 0.45 : 1
            );
        }
    }
    return out;
}

// Four pen strokes round a row of text, each overshooting its corner a little, as a quick hand would.
function draw_box(row: Row, p: ReturnType<typeof pen>): string {
    const [x0, y0, x1, y1] = box(row);
    const corners: Point[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    return [0, 1]
        .map((pass) =>
            corners
                .map((a, i) => {
                    const b = corners[(i + 1) % 4];
                    const [dx, dy] = [Math.sign(b[0] - a[0]), Math.sign(b[1] - a[1])];
                    const start: Point = [a[0] - dx * 2 + p.wobble(1), a[1] - dy * 2 + p.wobble(1)];
                    const end: Point = [b[0] + dx * 2 + p.wobble(1), b[1] + dy * 2 + p.wobble(1)];
                    return path(`M${f(start[0])},${f(start[1])} L${f(end[0])},${f(end[1])}`, INK, pass ? 0.9 : 1.6, pass ? 0.45 : 1);
                })
                .join('')
        )
        .join('');
}

function draw_text(row: Row): string {
    const cls = row.faint ? 'h f' : 'h';
    const weight = row.bold ? 700 : 500;
    return `<text class="${cls}" x="${f(row.x)}" y="${f(row.y)}" font-size="${row.size}" font-weight="${weight}" text-anchor="${row.anchor}">${esc(row.text)}</text>`;
}

export function render_svg(spec: Spec, font: Buffer = readFileSync(FONT)): string {
    const seed = spec.seed ?? 1;
    const shapes = new Map(spec.shapes.map((s) => [s.id, s]));
    const body: string[] = [`<rect width="${spec.width}" height="${spec.height}" fill="${PAPER}"/>`];
    for (const shape of spec.shapes)
        body.push(`<g data-id="shape:${esc(shape.id)}">${draw_blob(shape, pen(seed, `shape:${shape.id}`))}</g>`);
    for (const link of spec.links) {
        const id = `link:${link.from}->${link.to}`;
        body.push(`<g data-id="${esc(id)}">${draw_line(link_points(link, shapes), pen(seed, id), link)}</g>`);
    }
    for (const { item, x, y } of spec.key ? key_slots(spec.key) : []) {
        const p = pen(seed, `key:${item.label}`);
        if (item.tag) continue;
        if (item.outline) body.push(draw_blob({ id: '', x: x + 23, y, rx: 21, ry: 10, outline: item.outline }, p));
        else
            body.push(
                draw_line(
                    [
                        [x, y],
                        [x + 46, y]
                    ],
                    p,
                    item
                )
            );
    }
    const rows = all_rows(spec);
    for (const row of rows) if (row.boxed) body.push(draw_box(row, pen(seed, `box:${row.owner}:${row.text}`)));
    body.push(...rows.map(draw_text));
    const title = spec.title ? `<title>${esc(spec.title)}</title>` : '';
    const label = spec.title ? ` role="img" aria-label="${esc(spec.title)}"` : '';
    const style =
        `@font-face{font-family:'Caveat';font-weight:400 700;src:url(data:font/woff2;base64,${font.toString('base64')}) format('woff2')}` +
        `.i{fill:none;stroke-linecap:round;stroke-linejoin:round}` +
        `.h{font-family:'Caveat','Comic Sans MS',cursive;fill:${INK};dominant-baseline:central;` +
        `paint-order:stroke;stroke:${PAPER};stroke-width:5px;stroke-linejoin:round}.f{fill:${FAINT}}`;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${spec.width} ${spec.height}" width="${spec.width}" height="${spec.height}"${label}>` +
        `${title}<style>${style}</style>\n${body.join('\n')}\n</svg>\n`
    );
}

// ---- command line ----

const USAGE = 'usage: sketch.mts render <spec.json> <out.svg> | check <spec.json>';

export function main(argv: string[], print = console.log, error = console.error): number {
    const [command, input, output] = argv;
    const ok = (command === 'render' && argv.length === 3) || (command === 'check' && argv.length === 2);
    if (!ok) {
        error(USAGE);
        return 2;
    }
    let spec: Spec;
    try {
        spec = JSON.parse(readFileSync(input, 'utf8'));
    } catch (e) {
        error(`cannot read ${input}: ${(e as Error).message}`);
        return 1;
    }
    const problems = validate_spec(spec);
    if (!problems.length) problems.push(...check_spec(spec));
    if (problems.length) {
        error(problems.join('\n'));
        return 1;
    }
    if (command === 'render') {
        writeFileSync(output, render_svg(spec));
        print(`wrote ${output}`);
    } else print('ok');
    return 0;
}

// realpath on both sides, in case the file is reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = main(process.argv.slice(2));
}
