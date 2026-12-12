import { type Spec, check_spec, edge_point, main, render_svg, validate_spec } from './sketch.mts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'sketch.mts');
const font = Buffer.from('not really a font');

const good = (): Spec => ({
    title: 'Two boxes',
    width: 400,
    height: 200,
    seed: 3,
    shapes: [
        { id: 'a', x: 80, y: 100, rx: 60, ry: 30, label: 'Alpha' },
        { id: 'b', x: 320, y: 100, rx: 60, ry: 30, label: 'Beta', outline: 'dashed' }
    ],
    links: [{ from: 'a', to: 'b', color: '#0072b2', arrow: 'end' }]
});

function tempdir(t: TestContext): string {
    const dir = mkdtempSync(join(tmpdir(), 'sketch-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const group = (svg: string, id: string) => svg.match(new RegExp(`<g data-id="${id}">.*?</g>`))?.[0];

test('a good spec validates and checks clean', () => {
    assert.deepEqual(validate_spec(good()), []);
    assert.deepEqual(check_spec(good()), []);
});

test('validation refuses unknown shapes, duplicate ids and bad looks', () => {
    const spec = good();
    spec.shapes.push({ id: 'a', x: 1, y: 1, rx: 1, ry: 1, label: 'Again' });
    spec.links.push({ from: 'a', to: 'nowhere', style: 'wavy' as never, color: 'blue' });
    const errors = validate_spec(spec);
    assert.ok(errors.includes('shape a: the id is used twice'));
    assert.ok(errors.includes('link a -> nowhere: no shape called nowhere'));
    assert.ok(errors.some((e) => e.includes('style must be one of')));
    assert.ok(errors.some((e) => e.includes('color must look like')));
});

test('a shape needs a label or lines', () => {
    const spec = good();
    delete spec.shapes[0].label;
    assert.deepEqual(validate_spec(spec), ['shape a: needs a label or lines']);
});

test('lines stop at the edge of a shape, plus a small gap', () => {
    const circle = { id: 'c', x: 0, y: 0, rx: 10, ry: 10, label: 'c' };
    assert.deepEqual(edge_point(circle, [100, 0], 5), [15, 0]);
    const [x, y] = edge_point({ ...circle, rx: 20 }, [0, -50], 0);
    assert.equal(Math.round(x), 0);
    assert.equal(Math.round(y), -10);
});

test('check finds a link running through a shape it does not connect', () => {
    const spec = good();
    spec.shapes.push({ id: 'middle', x: 200, y: 100, rx: 40, ry: 25, label: 'In the way' });
    assert.ok(check_spec(spec).includes('link a -> b runs through shape middle'));
});

test('check finds labels that collide and labels sitting on shapes', () => {
    const spec = good();
    spec.notes = [
        { x: 200, y: 30, text: 'a note' },
        { x: 205, y: 32, text: 'another note' },
        { x: 80, y: 100, text: 'on alpha' }
    ];
    const issues = check_spec(spec);
    assert.ok(issues.includes('"a note" overlaps "another note"'));
    assert.ok(issues.includes('"on alpha" sits on shape a'));
});

test('check finds a label too wide for its shape', () => {
    const spec = good();
    spec.shapes[0].label = 'A much longer label';
    assert.ok(check_spec(spec).includes('"A much longer label" is wider than shape a'));
});

test('check finds overlapping shapes', () => {
    const spec = good();
    spec.shapes[1].x = 150;
    assert.ok(check_spec(spec).includes('shapes a and b overlap'));
});

test('rendering is repeatable, embeds the font and paints paper', () => {
    const svg = render_svg(good(), font);
    assert.equal(svg, render_svg(good(), font));
    assert.ok(svg.includes(`base64,${font.toString('base64')}`));
    assert.ok(svg.includes('<rect width="400" height="200" fill="#fbf8f1"/>'));
    assert.ok(svg.includes('aria-label="Two boxes"'));
    assert.ok(svg.includes('>Alpha</text>'));
});

test('adding a shape leaves the other shapes drawn exactly as before', () => {
    const before = render_svg(good(), font);
    const spec = good();
    spec.shapes.push({ id: 'c', x: 200, y: 180, rx: 30, ry: 12, label: 'New' });
    const after = render_svg(spec, font);
    assert.equal(group(after, 'shape:a'), group(before, 'shape:a'));
    assert.equal(group(after, 'link:a->b'), group(before, 'link:a->b'));
    assert.notEqual(group(after, 'shape:c'), undefined);
});

test('a key draws a sample of each line and outline', () => {
    const spec = good();
    spec.height = 320;
    spec.key = {
        x: 20,
        y: 200,
        title: 'Key',
        items: [
            { label: 'depends on', arrow: 'end' },
            { label: 'core', outline: 'thick' }
        ]
    };
    const svg = render_svg(spec, font);
    assert.ok(svg.includes('>depends on</text>'));
    assert.ok(svg.includes('>core</text>'));
    assert.deepEqual(check_spec(spec), []);
});

test('key items flow into columns', () => {
    const spec = good();
    spec.height = 320;
    spec.key = {
        x: 20,
        y: 220,
        columns: 2,
        column_width: 180,
        items: ['one', 'two', 'three', 'four'].map((label) => ({ label }))
    };
    const svg = render_svg(spec, font);
    assert.match(svg, /x="78" y="220"[^>]*>one</);
    assert.match(svg, /x="78" y="246"[^>]*>two</);
    assert.match(svg, /x="258" y="220"[^>]*>three</);
    assert.deepEqual(check_spec(spec), []);
});

test('the command line renders, refuses a bad sketch and explains usage', (t) => {
    const dir = tempdir(t);
    const input = join(dir, 'spec.json');
    const output = join(dir, 'out.svg');
    writeFileSync(input, JSON.stringify(good()));
    const quiet = () => {};
    assert.equal(main(['render', input, output], quiet, quiet), 0);
    assert.ok(readFileSync(output, 'utf8').startsWith('<svg'));

    const crowded = good();
    crowded.shapes.push({ id: 'm', x: 200, y: 100, rx: 40, ry: 25, label: 'M' });
    writeFileSync(input, JSON.stringify(crowded));
    const errors: string[] = [];
    assert.equal(
        main(['check', input], quiet, (e) => errors.push(e)),
        1
    );
    assert.match(errors.join('\n'), /runs through shape m/);
    assert.equal(main(['draw'], quiet, quiet), 2);
});

test('it runs as a script', (t) => {
    const dir = tempdir(t);
    const input = join(dir, 'spec.json');
    writeFileSync(input, JSON.stringify(good()));
    const run = spawnSync(process.execPath, [script, 'check', input], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'ok');
});

test('a key item with a tag shows that text instead of a sample', () => {
    const spec = {
        width: 400,
        height: 120,
        shapes: [{ id: 'a', x: 60, y: 40, rx: 40, ry: 20, label: 'A' }],
        links: [],
        key: { x: 120, y: 30, items: [{ tag: 'ACL', label: 'anticorruption layer' }] }
    };
    assert.deepEqual(validate_spec(spec), []);
    assert.deepEqual(check_spec(spec), []);
    const svg = render_svg(spec, Buffer.from(''));
    assert.match(svg, />ACL<\/text>/);
    assert.match(svg, />anticorruption layer<\/text>/);
    assert.deepEqual(validate_spec({ ...spec, key: { ...spec.key, items: [{ tag: '', label: 'x' }] } }), [
        'key item x: tag must be some text'
    ]);
});

test('check refuses text or shapes that run off the edge', () => {
    const spec: Spec = {
        width: 200,
        height: 100,
        shapes: [{ id: 'a', x: 180, y: 50, rx: 40, ry: 20, label: 'A' }],
        links: [],
        notes: [{ x: 100, y: 98, text: 'too low' }]
    };
    const issues = check_spec(spec);
    assert.ok(issues.includes('shape a runs off the edge'));
    assert.ok(issues.includes('"too low" runs off the edge'));
});

test('a boxed note or key tag gets a pen box, and the box counts when checking for collisions', () => {
    const spec: Spec = {
        width: 400,
        height: 160,
        shapes: [{ id: 'a', x: 60, y: 50, rx: 40, ry: 20, label: 'A' }],
        links: [],
        notes: [{ x: 60, y: 100, text: 'ACL', boxed: true }],
        key: { x: 160, y: 40, items: [{ tag: 'OHS + PL', boxed: true, label: 'open host service' }] }
    };
    assert.deepEqual(check_spec(spec), []);
    const svg = render_svg(spec, Buffer.from(''));
    assert.equal((svg.match(/<path class="i" d="M[^"]+ L[^"]+"/g) ?? []).length, 16);
    const near = { ...spec, notes: [{ x: 60, y: 78, text: 'ACL', boxed: true }] };
    assert.ok(check_spec(near).includes('"ACL" sits on shape a'));
    assert.deepEqual(check_spec({ ...near, notes: [{ x: 60, y: 78, text: 'ACL' }] }), []);
});

test('check finds a key item that runs into the next column', () => {
    const spec: Spec = {
        width: 600,
        height: 120,
        shapes: [{ id: 'a', x: 60, y: 60, rx: 40, ry: 20, label: 'A' }],
        links: [],
        key: {
            x: 140,
            y: 30,
            columns: 2,
            column_width: 150,
            items: [{ label: 'a label far too long for its column', arrow: 'end' }, { label: 'next', arrow: 'end' }]
        }
    };
    assert.ok(check_spec(spec).includes('"a label far too long for its column" overlaps "next"'));
    assert.deepEqual(check_spec({ ...spec, key: { ...spec.key!, column_width: 330 } }), []);
});

