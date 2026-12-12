---
name: sketch
description: "Draw a diagram as a hand-drawn sketch: an SVG with pen-drawn shapes, wobbly lines, arrows and handwriting on paper, rendered from a small JSON file so anyone can redraw it later in the same style, and shown the same on GitHub in light and dark mode. Use for 'sketch a diagram', 'draw this', boxes and arrows in a doc, or any picture a person or agent will need to change later. For a map of a project's bounded contexts, use context-map, which builds on this."
---

# Sketch

A sketch says "this is a model to argue with", where a polished diagram says "this is settled". The drawing comes from
a spec, a JSON file kept beside the doc that shows it. The SVG is output: change the spec and render again, never the
SVG.

```
node <skill-dir>/bin/sketch.mts render <spec.json> <out.svg>
node <skill-dir>/bin/sketch.mts check <spec.json>
```

`<skill-dir>` is the directory this file is in. The script needs Node 22.18 or later, which runs TypeScript files
directly, and nothing else to install.

`render` refuses to write a sketch that `check` fails: labels that collide, a label sitting on a shape it isn't part
of, shapes that overlap, a line running through a shape it doesn't connect, or anything running off the edge. Embed the result in Markdown with
`![what the picture shows](<name>.svg)`, and commit the spec with it.

## The spec

```json
{
    "title": "What the picture shows, read aloud by screen readers",
    "width": 600,
    "height": 300,
    "seed": 1,
    "shapes": [
        { "id": "orders", "x": 120, "y": 100, "rx": 80, "ry": 36, "label": "Orders", "outline": "thick" },
        { "id": "bank", "x": 460, "y": 100, "rx": 80, "ry": 30, "lines": ["the bank,", "outside us"], "outline": "dashed" }
    ],
    "links": [{ "from": "orders", "to": "bank", "via": [[290, 60]], "color": "#d55e00", "style": "solid", "arrow": "end" }],
    "notes": [{ "x": 300, "y": 180, "text": "a free-standing note", "faint": true }],
    "key": { "x": 20, "y": 230, "columns": 2, "column_width": 280, "items": [{ "label": "sends to", "color": "#d55e00", "arrow": "end" }] }
}
```

- **Shapes** are lumpy pen loops. `label` is bold; `lines` are smaller, fainter text. `outline` is `pen`, `thick` or
  `dashed`.
- **Links** join two shapes by id and stop at their edges. `via` points bend a link around things. `style` is `solid`,
  `dashed` or `double`; `arrow` is `end` or `none`.
- **Notes** are free-standing text. `boxed` draws a pen box round one, and the box counts when checking for collisions.
- **Key items** show a sample of the line (`color`, `style`, `arrow`) or `outline` they explain. Give one a short `tag`
  instead, such as `"ACL"`, to show that text in place of a sample; `boxed` boxes the tag.
- **The seed** fixes the wobble. Each element's wobble comes from the seed and its own id, so moving or adding one
  shape leaves every other line in the drawing, and in the diff, unchanged. Changing the seed redraws everything.

## Judgment the tool can't make

- **One idea per sketch, at most about twenty shapes.** If it needs more, it is two sketches.
- **Lay it out by hand.** Put the most-connected shape in the middle and the outside world at the edges, and leave
  room between shapes for lines. When `check` complains, move shapes or add `via` points; never loosen the check.
- **Colour and line style must mean something, and the key must say what.** Take colours from the Okabe-Ito set, which
  stays distinct for colour-blind readers: `#0072b2` blue, `#e69f00` orange, `#d55e00` vermillion, `#009e73` green,
  `#cc79a7` purple, `#332288` indigo, and ink for everything else. Give two-way relationships a line style too.
- **Keep labels short.** A shape's label is a name, not a sentence; put the explanation in the doc.
- **Look at it before you commit.** `check` only finds collisions it can measure. Open the SVG in a browser, or take a
  screenshot with a headless one, and look for lines that are hard to follow or a layout that reads wrong.

The handwriting is Caveat, embedded under the SIL Open Font License (`assets/caveat-OFL.txt`).

Tests: `node --test <skill-dir>/bin/sketch.test.mts`
