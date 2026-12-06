import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { chromePdf } from './chrome.ts';
import { escapeHtml, sanitizeHtml } from './html.ts';
import { headerNames, type parseMessage } from './mime.ts';
import { ExportError, MAX_PAGES, MAX_PDF_BYTES, type Failure } from './errors.ts';

type Message = Awaited<ReturnType<typeof parseMessage>>;
export type Source = {
  provider: 'gmail' | 'fastmail';
  mailbox: string;
  accountId?: string;
  messageId: string;
  originalSha256: string;
  retrievedAt: string;
};
type Method = 'sanitized_original_html' | 'original_plaintext';
const methodLabel = {
  sanitized_original_html: 'Sanitized original HTML',
  original_plaintext: 'Original plaintext (text-only rendering)',
};
const title = 'Email message export';
const bodyLabel = 'Original message body';

function provenance(source: Source, headers: Message['headers'], method: Method) {
  return [
    ['Provider', source.provider === 'gmail' ? 'Gmail' : 'Fastmail'],
    ['Mailbox', source.mailbox],
    ...(source.accountId ? [['JMAP account ID', source.accountId]] : []),
    ['Provider message ID', source.messageId],
    ['Original MIME SHA-256', source.originalSha256],
    ['Retrieved at (UTC)', source.retrievedAt],
    ['Export method', methodLabel[method]],
    ...headerNames.map(name => [name, headers[name] || '(unavailable)']),
  ];
}

function htmlDocument(rows: string[][], message: { markup: string; css: string }) {
  const fields = rows.map(([label, value]) => '<div><b>' + escapeHtml(label) + '</b> ' + escapeHtml(value) + '</div>').join('');
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'" +
    '"><style>@page{size:A4;margin:15mm}body{font:11pt sans-serif;overflow-wrap:anywhere}' +
    'main{border-bottom:1px solid #bbb;padding-bottom:9pt}h1{font-size:18pt}h2{font-size:12pt}' +
    '@scope (#email-message-body){' + message.css + '} #email-message-body img{max-width:100%;max-height:650px;object-fit:contain}' +
    '#email-message-body pre{white-space:pre-wrap;overflow-wrap:anywhere}' +
    '</style></head><body><main><h1>' + title + '</h1>' + fields + '</main><h2>' +
    bodyLabel + '</h2><section id="email-message-body">' + message.markup + '</section></body></html>';
}

function *wrapped(text: string, font: PDFFont, size: number, width: number) {
  for (const line of text.replace(/\t/g, '    ').split('\n')) {
    let fragment = '', measured = 0, lastSpace = -1;
    for (const character of line) {
      const advance = font.widthOfTextAtSize(character, size);
      if (measured + advance > width && fragment) {
        const split = lastSpace > 0 ? lastSpace + 1 : fragment.length;
        yield fragment.slice(0, split);
        fragment = fragment.slice(split);
        measured = font.widthOfTextAtSize(fragment, size);
        lastSpace = -1;
      }
      fragment += character;
      measured += advance;
      if (character === ' ') lastSpace = fragment.length - 1;
    }
    yield fragment;
  }
}

async function plaintextPdf(rows: string[][], body: string, signal: AbortSignal) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  let page: PDFPage | undefined, y = 0;
  function draw(text: string, size = 10) {
    for (const line of wrapped(text, font, size, 511)) {
      signal.throwIfAborted();
      if (!page || y < 45) {
        if (pdf.getPageCount() >= MAX_PAGES) throw new ExportError('too_large');
        page = pdf.addPage([595, 842]);
        y = 800;
      }
      page.drawText(line, { x: 42, y, size, font });
      y -= size + 4;
    }
  }
  try {
    draw(title, 17);
    for (const [label, value] of rows) draw(label + '  ' + value);
    draw('');
    draw(bodyLabel, 12);
    draw(body);
    pdf.setTitle(title);
    return Buffer.from(await pdf.save());
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExportError) throw error;
    throw new ExportError('fidelity_unavailable');
  }
}

const comparable = (text: string) => text.normalize('NFKC').replace(/\s|\u00ad/gu, '');

export async function verifyPdf(bytes: Buffer, rows: string[][], contents: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_PDF_BYTES) throw new ExportError('too_large');
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    document = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, stopAtErrors: true });
    if (!document.numPages || document.numPages > MAX_PAGES) throw new ExportError('too_large');
    const { text } = await extractText(document, { mergePages: true });
    signal.throwIfAborted();
    const anchor = comparable(bodyLabel);
    const normalized = comparable(text);
    if (!normalized.startsWith(comparable(title))) throw new ExportError('readback_failed');
    let position = comparable(title).length;
    for (const row of rows) {
      const pair = comparable(row.join(' '));
      if (!normalized.startsWith(pair, position)) throw new ExportError('readback_failed');
      position += pair.length;
    }
    // Find the body marker after the verified header values, which can
    // themselves contain the same phrase.
    if (!normalized.startsWith(anchor, position)) throw new ExportError('readback_failed');
    const body = normalized.slice(position + anchor.length);
    const expected = [...new Set(contents.map(comparable).filter(Boolean))];
    if (!expected.length || expected.some(value => !body.includes(value))) throw new ExportError('readback_failed');
    return document.numPages;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExportError) throw error;
    throw new ExportError('readback_failed');
  } finally {
    await document?.loadingTask.destroy().catch(() => {});
  }
}

export async function exportPdf(source: Source, message: Message, signal: AbortSignal,
  diagnose: (stage: string, status: Failure) => void, render = chromePdf) {
  let fallbackReason = message.htmlFailure;
  if (message.html?.trim()) {
    try {
      const sanitized = await sanitizeHtml(message.html, message.raster, signal);
      if (!sanitized.snippets.length) throw new ExportError('fidelity_unavailable');
      const method = 'sanitized_original_html';
      const rows = provenance(source, message.headers, method);
      const bytes = await render(htmlDocument(rows, sanitized), signal);
      const pages = await verifyPdf(bytes, rows, sanitized.snippets, signal);
      return { bytes, pages, method, inlineImages: sanitized.inlineImages, omittedImages: sanitized.omittedImages };
    } catch (error) {
      signal.throwIfAborted();
      fallbackReason = error instanceof ExportError ? error.status : 'render_failed';
      if (message.text?.trim()) diagnose('html_fallback', fallbackReason);
    }
  }
  if (!message.text?.trim()) throw new ExportError(fallbackReason ?? 'fidelity_unavailable');
  const method = 'original_plaintext';
  const rows = provenance(source, message.headers, method);
  let bytes: Buffer;
  try {
    bytes = await plaintextPdf(rows, message.text, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ExportError) || error.status !== 'fidelity_unavailable') throw error;
    // The built-in PDF font has a limited character set. If this is the
    // original plaintext, Chrome may preserve it using installed fonts.
    if (fallbackReason === 'renderer_unavailable') throw error;
    const markup = '<pre>' + escapeHtml(message.text) + '</pre>';
    bytes = await render(htmlDocument(rows, { markup, css: '' }), signal);
  }
  const pages = await verifyPdf(bytes, rows, [message.text], signal);
  return { bytes, pages, method, inlineImages: 0, omittedImages: 0, ...(fallbackReason ? { fallbackReason } : {}) };
}
