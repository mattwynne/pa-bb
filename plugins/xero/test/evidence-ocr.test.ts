import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { diagnostic, feedback } from '../diagnostic.ts';
import { extractPdfText } from '../evidence-pdf.ts';
import { ocrEvidence } from '../evidence-ocr.ts';

const signal = () => new AbortController().signal;
const amount = '1,234.56';

// Header-only PNG for tests that stop before native decoding or use stub executables.
function pngHeader(width = 200, height = 100) {
  const bytes = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function privateDirectory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'xero-ocr-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function stub(path: string, executable: string, program: string) {
  await writeFile(join(path, executable), '#!' + process.execPath + '\n' + program, { mode: 0o700 });
}

test('OCR input validation rejects unsupported, malformed and oversized images before launching tools', async () => {
  const invalid = [Buffer.from('PRIVATE_TEXT'), pngHeader().subarray(0, 23), Buffer.from([0xff, 0xd8, 0xff, 0xc2, 0, 8])];
  for (const bytes of invalid)
    await assert.rejects(ocrEvidence(bytes, 1, signal()), { category: 'input', stage: 'evidence_ocr' });
  for (const bytes of [pngHeader(4097, 10), pngHeader(4000, 4000),
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 1, 0x10, 1, 1])])
    await assert.rejects(ocrEvidence(bytes, 1, signal()), { category: 'ocr_limit' });
});

test('missing Poppler, Tesseract and English data return typed unavailable results', async t => {
  const path = await privateDirectory(t);
  const pdf = Buffer.from('%PDF-1.7');
  for (const [bytes, reason] of [[pdf, 'poppler_missing'], [pngHeader(), 'tesseract_missing']] as const) {
    const result = await ocrEvidence(bytes, 1, signal(), { path });
    assert.equal(result.status, 'ocr_unavailable');
    if (result.status === 'ocr_unavailable') assert.equal(result.reason, reason);
  }
  await stub(path, 'tesseract', 'console.error("Error opening data file PRIVATE_MODEL"); process.exit(1)');
  const language = await ocrEvidence(pngHeader(), 1, signal(), { path });
  assert.equal(language.status, 'ocr_unavailable');
  if (language.status === 'ocr_unavailable') assert.equal(language.reason, 'english_data_missing');
  assert.doesNotMatch(JSON.stringify(language), /PRIVATE_MODEL/);
});

test('OCR bounds native output and reports clipped text with an intact result', async t => {
  const path = await privateDirectory(t);
  await stub(path, 'tesseract', 'process.stdout.write("X".repeat(300_000))');
  await assert.rejects(ocrEvidence(pngHeader(), 1, signal(), { path }), { category: 'ocr_limit' });
  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
  const row = '5\t1\t1\t1\t1\t1\t0\t0\t100\t100\t84.6\t' + '\u0001'.repeat(8000) + '\n';
  await stub(path, 'tesseract', 'process.stdout.write(' + JSON.stringify(header + row) + ')');
  const result = await ocrEvidence(pngHeader(), 1, signal(), { path });
  assert.equal(result.status, 'ok');
  if (result.status === 'ok') {
    assert.equal(result.pages[0]?.text.length, 6000);
    assert.equal(result.pages[0]?.meanWordConfidence, 85);
    assert.equal(result.truncated, true);
    assert.ok(JSON.stringify(result, null, 2).length < 48_000);
  }
});

test('OCR rejects an invalid Poppler page count and a raster exceeding its dimension limit', async t => {
  const path = await privateDirectory(t);
  const pdf = Buffer.from('%PDF-1.7');
  await stub(path, 'pdfinfo', 'console.log("Pages: 2\\nPages: 3")');
  await assert.rejects(ocrEvidence(pdf, 1, signal(), { path }), { category: 'ocr_failed' });
  await stub(path, 'pdfinfo', 'console.log("Pages: 2")');
  await stub(path, 'pdftoppm', 'console.log("P5\\n2401 1\\n255")');
  await assert.rejects(ocrEvidence(pdf, 1, signal(), { path }), { category: 'ocr_limit' });
});

test('OCR terminates an overdue child and removes private staging files', async t => {
  const path = await privateDirectory(t);
  const marker = join(path, 'working-directory');
  await stub(path, 'tesseract', 'const fs = require("node:fs");\n' +
    'fs.writeFileSync(' + JSON.stringify(marker) + ', JSON.stringify({' +
    'cwd: process.cwd(), mode: fs.statSync(process.cwd()).mode & 511,' +
    'imageMode: fs.statSync(process.argv[2]).mode & 511 }));\n' +
    'setInterval(() => {}, 1000);');
  await assert.rejects(ocrEvidence(pngHeader(), 1, signal(), { path, timeoutMs: 1_000 }), { category: 'ocr_timeout' });
  const saved = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(saved.mode, 0o700);
  assert.equal(saved.imageMode, 0o600);
  await assert.rejects(stat(saved.cwd), { code: 'ENOENT' });
});

test('native diagnostics are reduced to safe categories and cancelled requests stop before recognition', async t => {
  const path = await privateDirectory(t);
  await stub(path, 'tesseract', 'console.log("PRIVATE_STDOUT"); console.error("SECRET_STDERR"); process.exit(3)');
  await assert.rejects(ocrEvidence(pngHeader(), 1, signal(), { path }), error => {
    assert.equal(diagnostic(error, 'tool_call'), 'Xero evidence_ocr ocr_failed');
    assert.doesNotMatch(feedback(error), /PRIVATE|SECRET/);
    return true;
  });
  await assert.rejects(ocrEvidence(pngHeader(), 1, AbortSignal.abort(), { path }), { category: 'ocr_cancelled' });
});

function hasOcrRuntime() {
  try {
    const options = { timeout: 5_000, stdio: 'pipe' } as const;
    execFileSync('pdfinfo', ['-v'], options);
    execFileSync('pdftoppm', ['-v'], options);
    return execFileSync('tesseract', ['--list-langs'], options)
      .toString().split(/\r?\n/).includes('eng');
  } catch { return false; }
}

test('real Poppler and Tesseract recover the known amount from an image-only PDF, PNG and JPEG', {
  skip: process.env.XERO_REQUIRE_OCR !== '1' && !hasOcrRuntime() && 'Poppler or Tesseract English is unavailable',
}, async t => {
  const folder = await privateDirectory(t);
  const textPdf = await PDFDocument.create();
  const page = textPdf.addPage([600, 250]);
  page.drawText('Example Revenue Agency refund', { x: 40, y: 154, size: 28 });
  page.drawText('Total CAD ' + amount, { x: 40, y: 90, size: 38 });
  const textBytes = await textPdf.save();
  const layer = await extractPdfText(textBytes);
  assert.equal(layer.textFound, true);
  assert.ok(layer.pages[0]?.text.includes(amount));

  const source = join(folder, 'text.pdf');
  await writeFile(source, textBytes);
  const png = execFileSync('pdftoppm', ['-png', '-singlefile', '-r', '144', source], { timeout: 10_000 });
  const jpeg = execFileSync('pdftoppm', ['-jpeg', '-singlefile', '-r', '144', source], { timeout: 10_000 });
  const scan = await PDFDocument.create();
  const embedded = await scan.embedPng(png);
  for (let index = 0; index < 2; index++)
    scan.addPage([600, 250]).drawImage(embedded, { x: 0, y: 0, width: 600, height: 250 });
  const scanBytes = Buffer.from(await scan.save());
  assert.equal((await extractPdfText(scanBytes)).textFound, false);
  for (const [format, bytes] of [['pdf', scanBytes], ['png', png], ['jpeg', jpeg]] as const) {
    const result = await ocrEvidence(bytes, 1, signal());
    assert.equal(result.status, 'ok', JSON.stringify(result));
    if (result.status !== 'ok') continue;
    assert.equal(result.textFound, true);
    assert.equal(result.pages.length, 1);
    assert.equal(result.pages[0]?.page, 1);
    assert.ok((result.pages[0]?.meanWordConfidence ?? 0) > 0);
    assert.ok(result.pages[0]?.text.includes(amount), format + ' OCR: ' + result.pages[0]?.text);
    assert.equal(result.totalPages, format === 'pdf' ? 2 : 1);
    assert.equal(result.truncated, format === 'pdf');
    assert.deepEqual(result.provenance, { method: 'ocr', engine: 'tesseract', language: 'eng',
      format, ...(format === 'pdf' ? { rasterizer: 'poppler' } : {}),
      sha256: createHash('sha256').update(bytes).digest('hex') });
  }
});
