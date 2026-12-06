import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import type { CssNode } from 'css-tree';
import generate from 'css-tree/generator';
import parseCss from 'css-tree/parser';
import walk from 'css-tree/walker';
import { imageSize } from 'image-size';
import { contentId } from './mime.ts';
import { ExportError } from './errors.ts';

const allowedTags = new Set(('a abbr address article b bdi bdo blockquote br caption center cite code col colgroup dd del div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ol p pre q s samp section small span strong sub sup table tbody td th thead time tr tfoot tt u ul var wbr').split(' '));
const voidTags = new Set(['br', 'col', 'hr', 'img', 'wbr']);
const dropSubtree = new Set(('applet audio button canvas embed form head iframe input link math meta noscript object script select style svg template textarea video').split(' '));
// Cosmetic/layout properties only. Content, imports, external fonts,
// background images, positioning, transforms and visibility never pass.
const properties = new Set(('background-color border border-bottom border-bottom-color border-bottom-style border-bottom-width border-collapse border-color border-left border-left-color border-left-style border-left-width border-radius border-right border-right-color border-right-style border-right-width border-spacing border-style border-top border-top-color border-top-style border-top-width border-width box-sizing color direction font-family font-size font-style font-variant font-weight height letter-spacing line-height list-style-type margin margin-bottom margin-left margin-right margin-top max-width overflow-wrap padding padding-bottom padding-left padding-right padding-top table-layout text-align text-decoration text-transform vertical-align white-space width word-break word-spacing').split(' '));
const functions = new Set(['rgb', 'rgba', 'hsl', 'hsla']);

export function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function boundedCss(node: CssNode) {
  let safe = true;
  walk(node, child => {
    if (!['Value', 'Identifier', 'String', 'Number', 'Percentage', 'Dimension', 'Hash', 'Operator', 'Function'].includes(child.type) ||
        (child.type === 'Function' && !functions.has(child.name.toLowerCase())) ||
        ((child.type === 'Number' || child.type === 'Dimension' || child.type === 'Percentage') &&
          (!Number.isFinite(Number(child.value)) || Number(child.value) < 0 || Number(child.value) > 1200))) safe = false;
  });
  return safe;
}

function declarations(items: Iterable<CssNode>) {
  const result = [];
  for (const item of items) {
    if (item.type === 'Declaration' && properties.has(item.property.toLowerCase()) && boundedCss(item.value)) {
      const value = generate(item);
      if (!/[<\\]/.test(value)) result.push(value);
    }
    if (result.length >= 64) break;
  }
  return result.join(';');
}

function styles(css: string, inline = false) {
  if (css.length > (inline ? 4096 : 32_768)) return '';
  try {
    const ast = parseCss(css, { context: inline ? 'declarationList' : 'stylesheet' });
    if (ast.type === 'DeclarationList') return declarations(ast.children);
    if (ast.type !== 'StyleSheet') return '';
    const rules = [];
    for (const rule of ast.children) {
      if (rule.type !== 'Rule' || rule.prelude.type !== 'SelectorList') continue;
      // Basic HTML selectors preserve email table formatting. Pseudo-classes
      // and attribute selectors are excluded along with CSS nesting/at-rules.
      const selector = generate(rule.prelude);
      if (!/^[a-zA-Z0-9_#.* ,+>~-]{1,256}$/.test(selector)) continue;
      const value = declarations(rule.block.children);
      if (value) rules.push(selector + '{' + value + '}');
      if (rules.length >= 160) break;
    }
    return rules.join('\n');
  } catch { return ''; }
}

type Raster = { bytes: Buffer; type: 'image/png' | 'image/jpeg' };
function safeRaster({ bytes, type }: Raster) {
  if (type === 'image/png' && (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.includes(Buffer.from('acTL')))) return false;
  if (type === 'image/jpeg' && bytes.subarray(0, 3).toString('hex') !== 'ffd8ff') return false;
  try {
    const { width, height } = imageSize(bytes);
    return width > 0 && height > 0 && width <= 2400 && height <= 2400 && width * height <= 4_000_000;
  } catch { return false; }
}

export async function sanitizeHtml(html: string, raster: (id: string) => Promise<Raster | undefined>, signal: AbortSignal) {
  const document = parse(html, { scriptingEnabled: false });
  const snippets: string[] = [], rules: string[] = [];
  const images = new Map<string, Raster | undefined>();
  let nodes = 0, imageBytes = 0, inlineImages = 0, omittedImages = 0, cssBytes = 0;

  async function visit(node: Tree.Node, depth: number): Promise<string> {
    signal.throwIfAborted();
    if (++nodes > 12_000 || depth > 100) throw new ExportError('too_large');
    if ('value' in node && node.nodeName === '#text') {
      const value = node.value.replace(/[\p{Cf}\x00-\x08\x0b-\x1f\x7f]/gu, '');
      if (value.trim()) snippets.push(value.trim());
      return escapeHtml(value);
    }
    if ('tagName' in node) {
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return '';
      if (node.tagName === 'head') {
        // Read only style text from the HTML head. Nothing from it is copied
        // as HTML, including base, metadata, resource hints and links.
        for (const child of node.childNodes) if ('tagName' in child && child.tagName === 'style') await visit(child, depth + 1);
        return '';
      }
      if (node.tagName === 'style') {
        const text = node.childNodes.map(child => 'value' in child ? child.value : '').join('');
        cssBytes += text.length;
        if (cssBytes <= 64 * 1024) rules.push(styles(text));
        return '';
      }
      if (dropSubtree.has(node.tagName)) return '';
      if (allowedTags.has(node.tagName)) return element(node, depth);
    }
    return 'childNodes' in node ? children(node.childNodes, depth) : '';
  }

  async function children(nodes: Tree.ChildNode[], depth: number) {
    const parts: string[] = [];
    for (const node of nodes) parts.push(await visit(node, depth + 1));
    return parts.join('');
  }

  async function element(node: Tree.Element, depth: number) {
    const attributes: string[] = [];
    for (const { name, value, namespace } of node.attrs) {
      if (namespace) continue;
      if (name === 'style') {
        const css = styles(value, true);
        if (css) attributes.push('style="' + escapeHtml(css) + '"');
      } else if ((name === 'class' || name === 'id') && /^[a-zA-Z0-9_ -]{1,256}$/.test(value)) {
        attributes.push(name + '="' + escapeHtml(value) + '"');
      } else if ((['width', 'height', 'colspan', 'rowspan', 'cellpadding', 'cellspacing', 'border'].includes(name) && /^\d{1,3}%?$/.test(value)) ||
          (name === 'align' && /^(?:left|right|center|justify)$/.test(value)) ||
          (name === 'valign' && /^(?:top|middle|bottom|baseline)$/.test(value)) ||
          (name === 'bgcolor' && /^#[0-9a-f]{3,6}$/i.test(value)) ||
          (name === 'dir' && /^(?:rtl|ltr|auto)$/.test(value))) {
        attributes.push(name + '="' + value + '"');
      }
    }
    if (node.tagName === 'img') {
      const src = node.attrs.find(attribute => attribute.name === 'src')?.value;
      const alt = (node.attrs.find(attribute => attribute.name === 'alt')?.value ?? '').slice(0, 512);
      let cid: string | undefined;
      try { if (src && /^cid:/i.test(src) && src.length <= 800) cid = contentId(decodeURIComponent(src.slice(4))); } catch { /* Unusable CID. */ }
      if (cid && !images.has(cid) && images.size < 24) {
        const data = await raster(cid);
        images.set(cid, data && safeRaster(data) ? data : undefined);
      }
      const data = cid ? images.get(cid) : undefined;
      if (!data || inlineImages >= 16 || imageBytes + data.bytes.length > 1536 * 1024) {
        omittedImages++;
        if (alt.trim()) snippets.push(alt.trim());
        return alt ? '<span>' + escapeHtml(alt) + '</span>' : '';
      }
      imageBytes += data.bytes.length;
      inlineImages++;
      attributes.push('src="data:' + data.type + ';base64,' + data.bytes.toString('base64') + '"', 'alt="' + escapeHtml(alt) + '"');
    }
    const open = '<' + node.tagName + (attributes.length ? ' ' + attributes.join(' ') : '') + '>';
    return voidTags.has(node.tagName) ? open : open + await children(node.childNodes, depth) + '</' + node.tagName + '>';
  }

  const markup = await visit(document, 0);
  return { markup, css: rules.join('\n'), snippets, inlineImages, omittedImages };
}
