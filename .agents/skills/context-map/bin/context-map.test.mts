import {
    type MapData,
    build_spec,
    lexicon_contexts,
    main,
    render_table,
    validate_map
} from './context-map.mts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'context-map.mts');

const LEXICON = `The domain language, grouped by bounded context.

# Alpha

What alpha does.

- **Thing**: a thing.

# Beta

What beta does.

- **Other**: another thing.
`;

const data = (): MapData => ({
    title: 'Test map',
    system: 'Acme',
    width: 600,
    height: 400,
    seed: 2,
    contexts: [
        { name: 'Alpha', kind: 'core', x: 100, y: 100, rx: 60, ry: 30 },
        { name: 'Beta', kind: 'supporting', x: 400, y: 100, rx: 60, ry: 30 }
    ],
    outside: [{ name: 'Gamma', lines: ['Gamma Inc'], x: 100, y: 240, rx: 60, ry: 26 }],
    relationships: [
        { from: 'Alpha', to: 'Beta', pattern: 'conformist', crosses: "Beta's things" },
        { from: 'Alpha', to: 'Gamma', pattern: 'anticorruption-layer', crosses: "Gamma's feed" }
    ],
    key: { x: 20, y: 320, columns: 2, column_width: 280 }
});

function workspace(t: TestContext, map = data()) {
    const dir = mkdtempSync(join(tmpdir(), 'context-map-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'docs', 'reference'), { recursive: true });
    const paths = {
        map: join(dir, 'docs', 'map.json'),
        svg: join(dir, 'docs', 'map.svg'),
        lexicon: join(dir, 'docs', 'lexicon.md'),
        doc: join(dir, 'docs', 'reference', 'domain-model.md')
    };
    writeFileSync(paths.lexicon, LEXICON);
    writeFileSync(paths.map, JSON.stringify(map));
    const args = [paths.map, '--lexicon', paths.lexicon];
    return { paths, args };
}

const quiet = () => {};

test('each h1 in the lexicon is a context', () => {
    assert.deepEqual(lexicon_contexts(LEXICON), ['Alpha', 'Beta']);
});

test('a map that matches the lexicon is valid, and so is one with no lexicon to match', () => {
    assert.deepEqual(validate_map(data(), ['Alpha', 'Beta']), []);
    assert.deepEqual(validate_map(data()), []);
});

test('a context may leave out its kind, but a kind must be core, supporting or generic', () => {
    const map = data();
    delete map.contexts[1].kind;
    assert.deepEqual(validate_map(map), []);
    map.contexts[0].kind = 'central' as never;
    assert.deepEqual(validate_map(map), ['Alpha: kind must be one of core, supporting, generic']);
});

test('the map refuses to drift from the lexicon', () => {
    const errors = validate_map(data(), ['Alpha', 'Beta', 'Delta']);
    assert.ok(errors.includes('Delta is a lexicon context but is not on the map'));
    const extra = data();
    extra.contexts.push({ name: 'Epsilon', x: 300, y: 300, rx: 40, ry: 20 });
    assert.ok(
        validate_map(extra, ['Alpha', 'Beta']).some((e) => e.startsWith('Epsilon is on the map but not in the lexicon'))
    );
});

test('relationships need known ends, a known pattern and one line of what crosses', () => {
    const map = data();
    map.relationships.push(
        { from: 'Beta', to: 'Nowhere', pattern: 'conformist', crosses: 'x' },
        { from: 'Beta', to: 'Gamma', pattern: 'friends' as never, crosses: 'a | b' },
        { from: 'Beta', to: 'Alpha', pattern: 'partnership', crosses: 'again' }
    );
    const errors = validate_map(map, ['Alpha', 'Beta']);
    assert.ok(errors.includes('Beta -> Nowhere: nothing on the map is called Nowhere'));
    assert.ok(errors.some((e) => e.startsWith('Beta -> Gamma: pattern must be one of')));
    assert.ok(errors.includes('Beta -> Gamma: what crosses must be one line with no |'));
    assert.ok(errors.includes('Beta -> Alpha: these two already have a relationship'));
});

test('the sketch marks core contexts, outside systems and each pattern', () => {
    const map = data();
    map.relationships.push({ from: 'Beta', to: 'Gamma', pattern: 'partnership', crosses: 'both ways' });
    const spec = build_spec(map);
    assert.equal(spec.shapes.find((s) => s.id === 'alpha')?.outline, 'thick');
    assert.equal(spec.shapes.find((s) => s.id === 'beta')?.outline, 'pen');
    assert.deepEqual(spec.shapes.find((s) => s.id === 'gamma')?.lines, ['Gamma Inc']);
    assert.equal(spec.shapes.find((s) => s.id === 'gamma')?.outline, 'dashed');
    assert.deepEqual(spec.links[0], {
        from: 'alpha',
        to: 'beta',
        via: undefined,
        color: '#e69f00',
        style: undefined,
        arrow: 'end'
    });
    assert.equal(spec.links[2].arrow, 'none');
    assert.equal(spec.links[2].style, 'double');
    assert.deepEqual(
        spec.key?.items.map((i) => i.label),
        ['conformist', 'anticorruption layer', 'partnership', 'core subdomain', 'outside Acme']
    );
});

test('the key leaves out what the map does not show, and names the outside plainly without a system', () => {
    const map = data();
    delete map.system;
    map.contexts[0].kind = 'generic';
    assert.deepEqual(
        build_spec(map).key?.items.map((i) => i.label),
        ['conformist', 'anticorruption layer', 'outside the system']
    );
    map.outside = [];
    map.relationships = [map.relationships[0]];
    assert.deepEqual(
        build_spec(map).key?.items.map((i) => i.label),
        ['conformist']
    );
});

test('formal notation draws plain lines with U, D and each pattern\'s tag, as the DDD Crew cheat sheet does', () => {
    const map = { ...data(), notation: 'formal' as const };
    map.relationships.push({ from: 'Beta', to: 'Gamma', pattern: 'partnership', crosses: 'both ways' });
    const spec = build_spec(map);
    for (const link of spec.links) assert.deepEqual([link.color, link.style, link.arrow], ['#2b2b2b', undefined, 'none']);
    const notes = (spec.notes ?? []).map((n) => `${n.text}${n.boxed ? ' (boxed)' : ''}`);
    assert.deepEqual(notes, ['D', 'CF (boxed)', 'U', 'D', 'ACL (boxed)', 'U', 'Partnership']);
    assert.deepEqual(
        spec.key?.items.map((i) => `${i.tag ?? ''}|${i.label}`),
        ['U / D|upstream / downstream', 'CF|conformist', 'ACL|anticorruption layer', '|core subdomain', '|outside Acme']
    );
});

test('formal notation tags customer and supplier at their ends, and boxes a shared kernel mid-line', () => {
    const map = { ...data(), notation: 'formal' as const };
    map.relationships = [
        { from: 'Alpha', to: 'Beta', pattern: 'customer-supplier', crosses: 'orders' },
        { from: 'Alpha', to: 'Gamma', pattern: 'shared-kernel', crosses: 'money' }
    ];
    const notes = (build_spec(map).notes ?? []).map((n) => `${n.text}${n.boxed ? ' (boxed)' : ''}`);
    assert.deepEqual(notes, ['D', 'CUS', 'U', 'SUP', 'SK (boxed)']);
});

test('flip moves a relationship\'s formal labels to the other side of its line', () => {
    const map = { ...data(), notation: 'formal' as const, relationships: [data().relationships[0]] };
    const d = () => build_spec(map).notes!.find((n) => n.text === 'D')!;
    const above = d().y;
    map.relationships[0].flip = true;
    const below = d().y;
    assert.ok((above - 100) * (below - 100) < 0, `D should cross the line at y=100: ${above} then ${below}`);
});

const describe_spec = (map: MapData) => {
    const spec = build_spec(map);
    return {
        links: spec.links.map((l) => `${l.color}${l.style ? ` ${l.style}` : ''} ${l.arrow}`),
        notes: (spec.notes ?? []).map((n) => `${n.text}${n.boxed ? ' (boxed)' : ''}`),
        key: spec.key!.items.slice(0, -2).map((i) => `${i.tag ? `[${i.tag}] ` : ''}${i.label}${i.arrow === 'end' ? ' ->' : ''}`)
    };
};
const with_partnership = (notation: MapData['notation']): MapData => {
    const map = { ...data(), notation };
    map.relationships.push({ from: 'Beta', to: 'Gamma', pattern: 'partnership', crosses: 'both ways' });
    return map;
};

test('arrows with tags: ink lines pointing upstream, labelled with tags but no U or D', () => {
    assert.deepEqual(describe_spec(with_partnership({ direction: 'arrows', patterns: 'tags' })), {
        links: ['#2b2b2b end', '#2b2b2b end', '#2b2b2b none'],
        notes: ['CF (boxed)', 'ACL (boxed)', 'Partnership'],
        key: ['depends on (arrow points upstream) ->', '[CF] conformist', '[ACL] anticorruption layer']
    });
});

test('letters with colours: coloured lines without arrows, and U and D at the ends', () => {
    assert.deepEqual(describe_spec(with_partnership({ direction: 'letters', patterns: 'colours' })), {
        links: ['#e69f00 none', '#d55e00 none', '#cc79a7 double none'],
        notes: ['D', 'U', 'D', 'U'],
        key: ['[U / D] upstream / downstream', 'conformist', 'anticorruption layer', 'partnership']
    });
});

test('both: coloured lines carry tags too, and the key pairs each colour with its tag', () => {
    assert.deepEqual(describe_spec(with_partnership({ patterns: 'both' })), {
        links: ['#e69f00 end', '#d55e00 end', '#cc79a7 double none'],
        notes: ['CF (boxed)', 'ACL (boxed)', 'Partnership'],
        key: ['conformist (CF) ->', 'anticorruption layer (ACL) ->', 'partnership']
    });
});

test('no direction: neither arrows nor letters', () => {
    const { links, notes } = describe_spec(with_partnership({ direction: 'none', patterns: 'tags' }));
    assert.deepEqual(links, ['#2b2b2b none', '#2b2b2b none', '#2b2b2b none']);
    assert.deepEqual(notes, ['CF (boxed)', 'ACL (boxed)', 'Partnership']);
});

test('the shortcuts are the two combinations they name, and a partial setting takes the rest from colour', () => {
    assert.deepEqual(describe_spec(with_partnership('colour')), describe_spec(with_partnership({ direction: 'arrows', patterns: 'colours' })));
    assert.deepEqual(describe_spec(with_partnership('formal')), describe_spec(with_partnership({ direction: 'letters', patterns: 'tags' })));
    assert.deepEqual(describe_spec(with_partnership({ direction: 'letters' })), describe_spec(with_partnership({ direction: 'letters', patterns: 'colours' })));
});

test('notation settings must be ones the map knows', () => {
    const map = { ...data(), notation: { direction: 'sideways', patterns: 'shiny', size: 3 } as never };
    assert.deepEqual(validate_map(map), [
        'notation: size is not a setting; use direction or patterns',
        'notation: direction must be one of arrows, letters, none',
        'notation: patterns must be one of colours, tags, both'
    ]);
});

test('notation and flip must be ones the map knows', () => {
    const map = { ...data(), notation: 'fancy' as never };
    map.relationships[0].flip = 'yes' as never;
    const errors = validate_map(map);
    assert.ok(errors.includes('notation must be colour, formal, or an object with direction and patterns'));
    assert.ok(errors.includes('Alpha -> Beta: flip must be true or false'));
});

test('the table links contexts to the lexicon and marks two-way relationships', () => {
    const map = data();
    map.relationships.push({ from: 'Beta', to: 'Gamma', pattern: 'shared-kernel', crosses: 'Shared types' });
    const table = render_table(map, '../lexicon.md').split('\n');
    assert.equal(table[0], '| Context | Depends on | Relationship | What crosses the boundary |');
    assert.equal(
        table[2],
        "| [Alpha](../lexicon.md#alpha) | [Beta](../lexicon.md#beta) | Conformist | Beta's things |"
    );
    assert.equal(table[3], "| [Alpha](../lexicon.md#alpha) | Gamma | Anticorruption layer | Gamma's feed |");
    assert.equal(table[4], '| [Beta](../lexicon.md#beta) | Gamma (both ways) | Shared kernel | Shared types |');
    assert.equal(render_table(map).split('\n')[2], "| Alpha | Beta | Conformist | Beta's things |");
});

test('draw writes the SVG, then check passes until the data changes', (t) => {
    const { paths, args } = workspace(t);
    assert.equal(main(['check', ...args], quiet, quiet), 1);
    assert.equal(main(['draw', ...args], quiet, quiet), 0);
    assert.ok(readFileSync(paths.svg, 'utf8').includes('>Alpha</text>'));
    assert.equal(main(['check', ...args], quiet, quiet), 0);

    const moved = data();
    moved.contexts[1].x = 420;
    writeFileSync(paths.map, JSON.stringify(moved));
    const errors: string[] = [];
    assert.equal(
        main(['check', ...args], quiet, (e) => errors.push(e)),
        1
    );
    assert.match(errors.join('\n'), /out of date, run draw/);
});

test('table links the lexicon from beside the map, or from the doc the table goes in', (t) => {
    const { paths, args } = workspace(t);
    const out: string[] = [];
    assert.equal(main(['table', ...args], (line) => out.push(line), quiet), 0);
    assert.match(out.join('\n'), /\| \[Alpha\]\(lexicon\.md#alpha\) \| \[Beta\]\(lexicon\.md#beta\) \| Conformist \|/);
    out.length = 0;
    assert.equal(main(['table', ...args, '--doc', paths.doc], (line) => out.push(line), quiet), 0);
    assert.match(out.join('\n'), /\| \[Alpha\]\(\.\.\/lexicon\.md#alpha\) \| \[Beta\]\(\.\.\/lexicon\.md#beta\) \| Conformist \|/);
});

test('without a lexicon, draw still works and the table has plain names', (t) => {
    const { paths } = workspace(t);
    assert.equal(main(['draw', paths.map], quiet, quiet), 0);
    assert.ok(readFileSync(paths.svg, 'utf8').includes('>Alpha</text>'));
    const out: string[] = [];
    assert.equal(main(['table', paths.map], (line) => out.push(line), quiet), 0);
    assert.match(out.join('\n'), /\| Alpha \| Beta \| Conformist \|/);
});

test('draw refuses a sketch with collisions and a missing lexicon', (t) => {
    const crowded = data();
    crowded.outside.push({ name: 'Delta', x: 250, y: 100, rx: 50, ry: 24 });
    const first = workspace(t, crowded);
    const errors: string[] = [];
    assert.equal(
        main(['draw', ...first.args], quiet, (e) => errors.push(e)),
        1
    );
    assert.match(errors.join('\n'), /sketch: link alpha -> beta runs through shape delta/);

    const second = workspace(t);
    errors.length = 0;
    assert.equal(
        main(['draw', second.paths.map, '--lexicon', join(dirname(second.paths.lexicon), 'nope.md')], quiet, (e) =>
            errors.push(e)
        ),
        1
    );
    assert.match(errors.join('\n'), /cannot find .*nope\.md/);
});

test('it explains usage, and needs a map file', () => {
    assert.equal(main(['paint', 'map.json'], quiet, quiet), 2);
    assert.equal(main(['draw', '--svg', 'out.svg'], quiet, quiet), 2);
    assert.equal(main(['draw', 'map.json', '--colour', 'red'], quiet, quiet), 2);
    assert.equal(main(['draw'], quiet, quiet), 2);
});

test('it runs as a script', (t) => {
    const { args } = workspace(t);
    const run = spawnSync(process.execPath, [script, 'draw', ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
});
