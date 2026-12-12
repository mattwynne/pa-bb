#!/usr/bin/env node
// context-map draw | check | table <map.json> [--svg <out.svg>] [--lexicon <lexicon.md>] [--doc <doc.md>]
//
// Draws a map of bounded contexts from a JSON file with the sketch skill, which must be installed beside this one.
// Every command refuses a map with an unknown pattern or kind, or whose sketch has collisions; given a lexicon, it also
// refuses a map whose contexts differ from the lexicon's. `check` also fails when the SVG is out of date, and `table`
// prints the relationships as a Markdown table.
import {
    type Arrow,
    type KeyItem,
    type LineStyle,
    type Note,
    type Point,
    type Spec,
    BOX_PAD,
    INK,
    check_spec,
    link_points,
    render_svg,
    validate_spec
} from '../../sketch/bin/sketch.mts';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Pattern =
    | 'upstream-downstream'
    | 'customer-supplier'
    | 'conformist'
    | 'anticorruption-layer'
    | 'open-host-service'
    | 'partnership'
    | 'shared-kernel';

interface Look {
    name: string;
    key: string;
    color: string;
    style?: LineStyle;
    arrow: Arrow;
}

export type Kind = 'core' | 'supporting' | 'generic';
const KINDS: Kind[] = ['core', 'supporting', 'generic'];

export interface MapNode {
    name: string;
    kind?: Kind;
    x: number;
    y: number;
    rx: number;
    ry: number;
    note?: string;
    lines?: string[];
}

export interface Relationship {
    from: string;
    to: string;
    pattern: Pattern;
    crosses: string;
    via?: Point[];
    flip?: boolean;
}

// How a map shows which way each relationship points, and which pattern it is. `colour` and `formal` are shortcuts for
// two combinations; a partial object takes the rest from `colour`.
export type Direction = 'arrows' | 'letters' | 'none';
export type PatternLook = 'colours' | 'tags' | 'both';
export interface Settings {
    direction: Direction;
    patterns: PatternLook;
}
export type Notation = 'colour' | 'formal' | Partial<Settings>;
const DIRECTIONS: Direction[] = ['arrows', 'letters', 'none'];
const LOOKS: PatternLook[] = ['colours', 'tags', 'both'];
export const PRESETS: Record<'colour' | 'formal', Settings> = {
    colour: { direction: 'arrows', patterns: 'colours' },
    formal: { direction: 'letters', patterns: 'tags' }
};

export function settings(notation?: Notation): Settings {
    if (notation === undefined) return PRESETS.colour;
    if (typeof notation === 'string') return PRESETS[notation];
    return { ...PRESETS.colour, ...notation };
}

function notation_errors(notation: unknown): string[] {
    if (notation === undefined) return [];
    const usage = 'notation must be colour, formal, or an object with direction and patterns';
    if (typeof notation === 'string') return notation in PRESETS ? [] : [usage];
    if (typeof notation !== 'object' || notation === null || Array.isArray(notation)) return [usage];
    const errors = Object.keys(notation)
        .filter((k) => !['direction', 'patterns'].includes(k))
        .map((k) => `notation: ${k} is not a setting; use direction or patterns`);
    const { direction, patterns } = notation as Partial<Settings>;
    if (direction !== undefined && !DIRECTIONS.includes(direction))
        errors.push(`notation: direction must be one of ${DIRECTIONS.join(', ')}`);
    if (patterns !== undefined && !LOOKS.includes(patterns))
        errors.push(`notation: patterns must be one of ${LOOKS.join(', ')}`);
    return errors;
}

export interface MapData {
    title: string;
    system?: string;
    notation?: Notation;
    width: number;
    height: number;
    seed?: number;
    contexts: MapNode[];
    outside: MapNode[];
    relationships: Relationship[];
    key: { x: number; y: number; columns?: number; column_width?: number };
}

export interface Paths {
    map: string;
    svg: string;
    lexicon?: string;
    doc?: string;
}

// Okabe-Ito colours, which stay distinct for colour-blind readers; the two-way patterns also differ in line style.
export const PATTERNS: Record<Pattern, Look> = {
    'upstream-downstream': {
        name: 'Upstream / downstream',
        key: 'depends on (arrow points upstream)',
        color: INK,
        arrow: 'end'
    },
    'customer-supplier': { name: 'Customer / supplier', key: 'customer / supplier', color: '#0072b2', arrow: 'end' },
    conformist: { name: 'Conformist', key: 'conformist', color: '#e69f00', arrow: 'end' },
    'anticorruption-layer': {
        name: 'Anticorruption layer',
        key: 'anticorruption layer',
        color: '#d55e00',
        arrow: 'end'
    },
    'open-host-service': {
        name: 'Open host service / published language',
        key: 'open host service',
        color: '#009e73',
        arrow: 'end'
    },
    partnership: { name: 'Partnership', key: 'partnership', color: '#cc79a7', style: 'double', arrow: 'none' },
    'shared-kernel': { name: 'Shared kernel', key: 'shared kernel', color: '#332288', style: 'dashed', arrow: 'none' }
};

// Each bounded context in the lexicon is an h1: # Registration
export function lexicon_contexts(lexicon: string): string[] {
    return [...lexicon.matchAll(/^# (.+)$/gm)].map((m) => m[1].trim());
}

// The formal notation follows the DDD Crew's context mapping cheat sheet (github.com/ddd-crew/context-mapping): U and
// D at the ends of a one-way relationship, its pattern's tag at the downstream or upstream end, and a relationship
// between two equals named in the middle of the line. Tags for patterns the cheat sheet draws as boxes are boxed.
export const FORMAL: Record<Pattern, { down?: string; up?: string; mid?: string; boxed?: boolean }> = {
    'upstream-downstream': {},
    'customer-supplier': { down: 'CUS', up: 'SUP' },
    conformist: { down: 'CF', boxed: true },
    'anticorruption-layer': { down: 'ACL', boxed: true },
    'open-host-service': { up: 'OHS + PL', boxed: true },
    partnership: { mid: 'Partnership' },
    'shared-kernel': { mid: 'SK', boxed: true }
};
const TAG_SIZE = 18;

type Ellipse = { x: number; y: number; rx: number; ry: number };

// Half the width and height a label takes, including its box.
function half_size(note: Note): Point {
    const [px, py] = note.boxed ? BOX_PAD : [0, 0];
    return [(note.text.length * TAG_SIZE * 0.42) / 2 + px, TAG_SIZE * 0.45 + py];
}

// Whether a label touches an ellipse, with a little room to spare.
function touches(note: Note, e: Ellipse): boolean {
    const [w, h] = half_size(note);
    const points: Point[] = [[note.x, note.y], [note.x - w, note.y - h], [note.x + w, note.y - h], [note.x - w, note.y + h], [note.x + w, note.y + h]];
    return points.some(([x, y]) => ((x - e.x) / (e.rx + 4)) ** 2 + ((y - e.y) / (e.ry + 4)) ** 2 < 1);
}

// A label beside a line at `at`, where `d` is the line's direction there. It moves `along` the line, plus enough to
// clear its own size, and off to one side far enough that the line misses it.
function beside(at: Point, d: Point, side: 1 | -1, text: string, boxed: boolean, along: number | 'centred'): Note {
    const note: Note = { x: 0, y: 0, text, size: TAG_SIZE, bold: true, boxed };
    const [w, h] = half_size(note);
    const n: Point = [-d[1] * side, d[0] * side];
    const reach = (v: Point) => Math.abs(v[0]) * w + Math.abs(v[1]) * h;
    const a = along === 'centred' ? 0 : along + reach(d);
    const off = reach(n) + 6;
    return { ...note, x: at[0] + d[0] * a + n[0] * off, y: at[1] + d[1] * a + n[1] * off };
}

// A label beside the end of a line, slid along it until it clears the shape the line ends at.
function at_end(at: Point, d: Point, side: 1 | -1, text: string, boxed: boolean, shape: Ellipse): Note {
    let note = beside(at, d, side, text, boxed, 4);
    for (let along = 8; along <= 80 && touches(note, shape); along += 4) note = beside(at, d, side, text, boxed, along);
    return note;
}

const unit = (a: Point, b: Point): Point => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
};

// The point halfway along a line, and the line's direction there.
function halfway(points: Point[]): [Point, Point] {
    const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
    let left = lengths.reduce((a, b) => a + b, 0) / 2;
    for (let i = 0; i < lengths.length; i++) {
        if (left <= lengths[i] || i === lengths.length - 1) {
            const t = lengths[i] ? Math.min(1, left / lengths[i]) : 0;
            const [a, b] = [points[i], points[i + 1]];
            return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], unit(a, b)];
        }
        left -= lengths[i];
    }
    return [points[0], [1, 0]];
}

// The labels a relationship's line carries: U and D with letters, and its pattern's tags with tags. At each end, U or
// D goes on one side of the line and the tag on the other. Sides are measured from the downstream end, so the two
// letters sit on the same side of the line; `flip` swaps every label to the other side.
function labels(r: Relationship, points: Point[], from: Ellipse, to: Ellipse, look: Settings): Note[] {
    const letters = look.direction === 'letters';
    const { down, up, mid, boxed = false } = look.patterns === 'colours' ? {} : FORMAL[r.pattern];
    const side: 1 | -1 = r.flip ? -1 : 1;
    const other = (s: 1 | -1): 1 | -1 => (s === 1 ? -1 : 1);
    const last = points.length - 1;
    const notes: Note[] = [];
    if (!two_way(r.pattern)) {
        const d_down = unit(points[0], points[1]);
        const d_up = unit(points[last], points[last - 1]);
        if (letters) notes.push(at_end(points[0], d_down, side, 'D', false, from));
        if (down) notes.push(at_end(points[0], d_down, other(side), down, boxed, from));
        if (letters) notes.push(at_end(points[last], d_up, other(side), 'U', false, to));
        if (up) notes.push(at_end(points[last], d_up, side, up, boxed, to));
    }
    if (mid) {
        const [at, d] = halfway(points);
        notes.push(beside(at, d, side, mid, boxed, 'centred'));
    }
    return notes;
}

const MEANINGS: [Pattern, string, string][] = [
    ['customer-supplier', 'CUS / SUP', 'customer / supplier'],
    ['conformist', 'CF', 'conformist'],
    ['anticorruption-layer', 'ACL', 'anticorruption layer'],
    ['open-host-service', 'OHS + PL', 'open host service, published language'],
    ['shared-kernel', 'SK', 'shared kernel']
];

// The key explains what the lines show: U and D or an upstream arrow, then each pattern's colour, tag, or colour and
// tag together.
function pattern_key(data: MapData, look: Settings): KeyItem[] {
    const used = (Object.keys(PATTERNS) as Pattern[]).filter((p) => data.relationships.some((r) => r.pattern === p));
    const one_way = used.some((p) => !two_way(p));
    const items: KeyItem[] = [];
    if (look.direction === 'letters' && one_way) items.push({ tag: 'U / D', label: 'upstream / downstream' });
    if (look.patterns === 'tags') {
        if (look.direction === 'arrows' && one_way)
            items.push({ label: PATTERNS['upstream-downstream'].key, color: INK, arrow: 'end' });
        for (const [p, tag, label] of MEANINGS) if (used.includes(p)) items.push({ tag, label, boxed: FORMAL[p].boxed });
        return items;
    }
    for (const p of used) {
        if (p === 'upstream-downstream' && look.direction !== 'arrows') continue;
        const tag = MEANINGS.find(([q]) => q === p)?.[1];
        items.push({
            label: look.patterns === 'both' && tag ? `${PATTERNS[p].key} (${tag})` : PATTERNS[p].key,
            color: PATTERNS[p].color,
            style: PATTERNS[p].style,
            arrow: look.direction === 'arrows' ? PATTERNS[p].arrow : 'none'
        });
    }
    return items;
}

const slug = (name: string) =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .trim()
        .replace(/ +/g, '-');
const two_way = (p: Pattern) => PATTERNS[p].arrow === 'none';

// Without a lexicon, lexicon_contexts is undefined and the map's contexts aren't checked against one.
export function validate_map(data: MapData, lexicon_contexts?: string[]): string[] {
    const errors: string[] = [];
    if (!Array.isArray(data?.contexts) || !Array.isArray(data?.outside) || !Array.isArray(data?.relationships)) {
        return ['the map needs contexts, outside and relationships lists'];
    }
    const names = new Set<string>();
    for (const node of [...data.contexts, ...data.outside]) {
        if (names.has(node.name)) errors.push(`${node.name} is on the map twice`);
        names.add(node.name);
    }
    errors.push(...notation_errors(data.notation));
    for (const c of data.contexts)
        if (c.kind !== undefined && !KINDS.includes(c.kind))
            errors.push(`${c.name}: kind must be one of ${KINDS.join(', ')}`);
    if (lexicon_contexts) {
        const on_map = new Set(data.contexts.map((c) => c.name));
        for (const name of lexicon_contexts)
            if (!on_map.has(name)) errors.push(`${name} is a lexicon context but is not on the map`);
        for (const name of on_map)
            if (!lexicon_contexts.includes(name))
                errors.push(`${name} is on the map but not in the lexicon; systems you don't own go under outside`);
    }
    const pairs = new Set<string>();
    for (const r of data.relationships) {
        const where = `${r.from} -> ${r.to}`;
        for (const end of [r.from, r.to])
            if (!names.has(end)) errors.push(`${where}: nothing on the map is called ${end}`);
        if (!(r.pattern in PATTERNS))
            errors.push(`${where}: pattern must be one of ${Object.keys(PATTERNS).join(', ')}`);
        if (r.flip !== undefined && typeof r.flip !== 'boolean') errors.push(`${where}: flip must be true or false`);
        if (typeof r.crosses !== 'string' || !r.crosses.trim()) errors.push(`${where}: say what crosses the boundary`);
        else if (/[|\n]/.test(r.crosses)) errors.push(`${where}: what crosses must be one line with no |`);
        const pair = [r.from, r.to].sort().join(' & ');
        if (pairs.has(pair)) errors.push(`${where}: these two already have a relationship`);
        pairs.add(pair);
    }
    return errors;
}

export function build_spec(data: MapData): Spec {
    const look = settings(data.notation);
    const key = pattern_key(data, look);
    if (data.contexts.some((c) => c.kind === 'core')) key.push({ label: 'core subdomain', outline: 'thick' });
    if (data.outside.length)
        key.push({ label: `outside ${data.system ?? 'the system'}`, outline: 'dashed' });
    const shapes = [
            ...data.contexts.map((c) => ({
                id: slug(c.name),
                x: c.x,
                y: c.y,
                rx: c.rx,
                ry: c.ry,
                label: c.name,
                lines: c.note ? [c.note] : undefined,
                outline: c.kind === 'core' ? ('thick' as const) : ('pen' as const)
            })),
            ...data.outside.map((o) => ({
                id: slug(o.name),
                x: o.x,
                y: o.y,
                rx: o.rx,
                ry: o.ry,
                lines: o.lines ?? [o.name],
                outline: 'dashed' as const
            }))
    ];
    const tags_only = look.patterns === 'tags';
    const links = data.relationships.map((r) => {
        const color = tags_only ? INK : PATTERNS[r.pattern].color;
        const style = tags_only ? undefined : PATTERNS[r.pattern].style;
        const arrow = look.direction === 'arrows' ? PATTERNS[r.pattern].arrow : ('none' as const);
        return { from: slug(r.from), to: slug(r.to), via: r.via, color, style, arrow };
    });
    const by_id = new Map(shapes.map((s) => [s.id, s]));
    const labelled = look.direction === 'letters' || look.patterns !== 'colours';
    const notes = labelled
        ? data.relationships.flatMap((r, i) =>
              labels(r, link_points(links[i], by_id), by_id.get(links[i].from)!, by_id.get(links[i].to)!, look)
          )
        : undefined;
    return {
        title: data.title,
        width: data.width,
        height: data.height,
        seed: data.seed,
        shapes,
        links,
        notes,
        key: { ...data.key, title: data.title, items: key }
    };
}

// With a lexicon_link, each context's name links to its section of the lexicon.
export function render_table(data: MapData, lexicon_link?: string): string {
    const contexts = new Set(data.contexts.map((c) => c.name));
    const cell = (name: string) =>
        lexicon_link && contexts.has(name) ? `[${name}](${lexicon_link}#${slug(name)})` : name;
    const rows = data.relationships.map(
        (r) =>
            `| ${cell(r.from)} | ${cell(r.to)}${two_way(r.pattern) ? ' (both ways)' : ''} | ${PATTERNS[r.pattern].name} | ${r.crosses} |`
    );
    return [
        '| Context | Depends on | Relationship | What crosses the boundary |',
        '| --- | --- | --- | --- |',
        ...rows
    ].join('\n');
}

interface Result {
    errors: string[];
    svg?: string;
    table?: string;
}

export function produce(paths: Paths): Result {
    for (const p of [paths.map, paths.lexicon]) if (p && !existsSync(p)) return { errors: [`cannot find ${p}`] };
    let data: MapData;
    try {
        data = JSON.parse(readFileSync(paths.map, 'utf8'));
    } catch (e) {
        return { errors: [`cannot read ${paths.map}: ${(e as Error).message}`] };
    }
    const lexicon = paths.lexicon ? lexicon_contexts(readFileSync(paths.lexicon, 'utf8')) : undefined;
    const errors = validate_map(data, lexicon);
    if (errors.length) return { errors };
    const spec = build_spec(data);
    const sketch = [...validate_spec(spec), ...check_spec(spec)];
    if (sketch.length) return { errors: sketch.map((e) => `sketch: ${e}`) };
    const link = paths.lexicon && relative(dirname(paths.doc ?? paths.map), paths.lexicon);
    return { errors: [], svg: render_svg(spec), table: render_table(data, link) };
}

const USAGE =
    'usage: context-map.mts draw | check | table <map.json> [--svg <out.svg>] [--lexicon <lexicon.md>] [--doc <doc.md>]';
const OPTIONS = ['svg', 'lexicon', 'doc'];

export function main(argv: string[], print = console.log, error = console.error): number {
    const [command, map, ...options] = argv;
    if (!['draw', 'check', 'table'].includes(command) || !map || map.startsWith('--')) {
        error(USAGE);
        return 2;
    }
    const paths: Paths = { map: resolve(map), svg: resolve(map).replace(/(\.json)?$/, '.svg') };
    for (let i = 0; i < options.length; i += 2) {
        const name = options[i]?.replace(/^--/, '') as keyof Paths;
        if (!options[i]?.startsWith('--') || !OPTIONS.includes(name) || options[i + 1] === undefined) {
            error(USAGE);
            return 2;
        }
        paths[name] = resolve(options[i + 1]);
    }
    const { errors, svg, table } = produce(paths);
    if (errors.length) {
        error(errors.join('\n'));
        return 1;
    }
    if (command === 'table') {
        print(table!);
        return 0;
    }
    const stale = !existsSync(paths.svg) || readFileSync(paths.svg, 'utf8') !== svg;
    const shown = relative(process.cwd(), paths.svg);
    if (command === 'check') {
        if (stale) {
            error(`out of date, run draw: ${shown}`);
            return 1;
        }
        print('ok');
        return 0;
    }
    if (stale) writeFileSync(paths.svg, svg!);
    print(stale ? `wrote ${shown}` : 'already up to date');
    return 0;
}

// realpath on both sides, in case the file is reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = main(process.argv.slice(2));
}
