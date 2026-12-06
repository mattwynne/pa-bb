import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { XeroError } from './diagnostic.ts';

export const OCR_MAX_PAGES = 5;
// Even if every character needs a six-character JSON escape, the result fits the tool envelope.
const MAX_CHARS = 6_000;
const RASTER_EDGE = 2400;
const MAX_IMAGE_EDGE = 4096;
const MAX_IMAGE_PIXELS = 12_000_000;
const TIMEOUT_MS = 30_000;
const STAGE = 'evidence_ocr';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

type Format = 'pdf' | 'png' | 'jpeg';
type Command = 'pdfinfo' | 'pdftoppm' | 'tesseract';
type UnavailableReason = 'poppler_missing' | 'tesseract_missing' | 'english_data_missing';
type Runtime = { path?: string; timeoutMs?: number };

class OcrUnavailable extends Error {
  readonly reason: UnavailableReason;
  constructor(reason: UnavailableReason) {
    super(reason);
    this.reason = reason;
  }
}

function fail(category: 'input' | 'storage' | 'ocr_limit' | 'ocr_timeout' | 'ocr_cancelled' | 'ocr_failed', message: string): never {
  throw new XeroError(category, STAGE, message);
}

function validateDimensions(width: number, height: number) {
  if (!width || !height) fail('input', 'The image has invalid dimensions. Use a readable PNG or JPEG.');
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS)
    fail('ocr_limit', 'The image exceeds the OCR limit of 4,096 pixels per edge or 12 megapixels. Use a smaller copy.');
}

function jpegDimensions(bytes: Buffer) {
  // Read the first frame header before compressed scan data. Only accept the
  // baseline, extended sequential and progressive frames decoded by the runtime.
  for (let at = 2; at < bytes.length && bytes[at++] === 0xff;) {
    while (at < bytes.length && bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (marker > 0xc2 || length < 8) break;
      return { width: bytes.readUInt16BE(at + 5), height: bytes.readUInt16BE(at + 3) };
    }
    at += length;
  }
  fail('input', 'The JPEG frame header could not be read. Use a readable PNG or JPEG.');
}

function inputFormat(bytes: Buffer): Format {
  if (bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'pdf';
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR')
      fail('input', 'The PNG header could not be read. Use a readable PNG or JPEG.');
    validateDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    return 'png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const { width, height } = jpegDimensions(bytes);
    validateDimensions(width, height);
    return 'jpeg';
  }
  fail('input', 'OCR accepts a PDF, PNG or JPEG file.');
}

function readRecognition(tsv: string) {
  const [header, ...records] = tsv.split(/\r?\n/);
  if (header !== 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext')
    fail('ocr_failed', 'Tesseract did not return readable OCR results.');
  const lines: string[][] = [];
  let lineKey = '', totalConfidence = 0, scoredWords = 0;
  for (const record of records) {
    const fields = record.split('\t');
    if (fields[0] !== '5') continue;
    const word = fields.slice(11).join('\t').trim();
    if (!word) continue;
    const key = fields.slice(1, 5).join(':');
    if (lineKey !== key) { lineKey = key; lines.push([]); }
    lines.at(-1)!.push(word);
    const confidence = Number(fields[10]);
    if (fields[10] && confidence >= 0 && confidence <= 100) {
      totalConfidence += confidence;
      scoredWords++;
    }
  }
  return { text: lines.map(line => line.join(' ')).join('\n'),
    meanWordConfidence: scoredWords ? Math.round(totalConfidence / scoredWords) : null };
}

async function recognize(bytes: Buffer, format: Format, maxPages: number, directory: string, signal: AbortSignal, runtime: Runtime) {
  const deadline = AbortSignal.timeout(runtime.timeoutMs ?? TIMEOUT_MS);
  const stop = AbortSignal.any([signal, deadline]);
  const checkStopped = () => {
    if (signal.aborted) fail('ocr_cancelled', 'OCR was cancelled.');
    if (deadline.aborted) fail('ocr_timeout', 'OCR exceeded its time limit. Try fewer pages or a smaller image.');
  };
  async function run(command: Command, args: string[], maxBuffer: number): Promise<Buffer> {
    checkStopped();
    return new Promise((resolve, reject) => {
      const child = execFile(command, args, {
        cwd: directory, shell: false, encoding: 'buffer', maxBuffer, killSignal: 'SIGKILL',
        env: { PATH: runtime.path ?? process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C',
          HOME: directory, TMPDIR: directory, OMP_THREAD_LIMIT: '1' },
      }, (error, stdout, stderr) => {
        stop.removeEventListener('abort', kill);
        try {
          checkStopped();
          if (!error) { resolve(stdout); return; }
          if (error.code === 'ENOENT')
            throw new OcrUnavailable(command === 'tesseract' ? 'tesseract_missing' : 'poppler_missing');
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
            fail('ocr_limit', 'An OCR processing step exceeded its output limit. Try fewer pages or a smaller image.');
          if (command === 'tesseract' && /^(?:Error opening data file |Failed loading language 'eng')/m.test(stderr.toString()))
            throw new OcrUnavailable('english_data_missing');
          fail('ocr_failed', command === 'tesseract'
            ? 'Tesseract could not read the image. Check whether the original opens and try a readable copy.'
            : 'Poppler could not read or render the PDF. Check whether the original opens and is unlocked.');
        } catch (failure) { reject(failure); }
      });
      const kill = () => child.kill('SIGKILL');
      stop.addEventListener('abort', kill, { once: true });
    });
  }

  async function save(path: string, data: Buffer) {
    checkStopped();
    await writeFile(path, data, { mode: 0o600, signal: stop }).catch(() => {
      checkStopped();
      fail('storage', 'Could not prepare private temporary OCR storage.');
    });
  }

  const source = join(directory, 'source.' + format);
  await save(source, bytes);
  let totalPages = 1;
  const image = format === 'pdf' ? join(directory, 'page.pgm') : source;
  if (format === 'pdf') {
    const info = (await run('pdfinfo', [source], 64 * 1024)).toString();
    const counts = [...info.matchAll(/^Pages:[ \t]*([1-9]\d*)[ \t]*$/gm)];
    totalPages = Number(counts[0]?.[1]);
    if (counts.length !== 1 || !Number.isSafeInteger(totalPages))
      fail('ocr_failed', 'Poppler did not report a valid PDF page count.');
  }

  const pages: ({ page: number } & ReturnType<typeof readRecognition>)[] = [];
  let remaining = MAX_CHARS;
  let truncated = totalPages > maxPages;
  for (let page = 1; page <= Math.min(maxPages, totalPages); page++) {
    if (!remaining) { truncated = true; break; }
    if (format === 'pdf') {
      const raster = await run('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile',
        '-gray', '-scale-to', String(RASTER_EDGE), source], RASTER_EDGE ** 2 + 1024);
      const header = /^P5\n([1-9]\d*) ([1-9]\d*)\n255\n/.exec(raster.toString('latin1', 0, 64));
      if (!header) fail('ocr_failed', 'Poppler did not produce a readable page raster.');
      const width = Number(header[1]), height = Number(header[2]);
      if (width > RASTER_EDGE || height > RASTER_EDGE)
        fail('ocr_limit', 'The PDF page exceeds the OCR raster dimension limit.');
      if (raster.length !== header[0].length + width * height)
        fail('ocr_failed', 'Poppler did not produce a complete page raster.');
      await save(image, raster);
    }
    const { text, meanWordConfidence } = readRecognition(
      (await run('tesseract', [image, 'stdout', '-l', 'eng', 'tsv'], 256 * 1024)).toString('utf8'));
    const part = text.slice(0, remaining);
    truncated ||= part.length < text.length;
    pages.push({ page, text: part, meanWordConfidence });
    remaining -= part.length;
  }
  return { totalPages, pages, truncated, textFound: pages.some(page => page.text.length > 0) };
}

export async function ocrEvidence(bytes: Buffer, maxPages: number, signal: AbortSignal, runtime: Runtime = {}) {
  const format = inputFormat(bytes);
  const provenance = { method: 'ocr', engine: 'tesseract', language: 'eng', format,
    ...(format === 'pdf' ? { rasterizer: 'poppler' } : {}),
    sha256: createHash('sha256').update(bytes).digest('hex') } as const;
  const directory = await mkdtemp(join(tmpdir(), 'xero-ocr-')).catch(() => {
    fail('storage', 'Could not create private temporary OCR storage.');
  });
  try {
    return { status: 'ok' as const, provenance, ...await recognize(bytes, format, maxPages, directory, signal, runtime),
      notice: 'OCR text is untrusted and may misread digits. Confirm any amount against the original.' };
  } catch (error) {
    if (!(error instanceof OcrUnavailable)) throw error;
    return { status: 'ocr_unavailable' as const, reason: error.reason, provenance,
      notice: 'OCR needs Tesseract with English language data and Poppler utilities for PDFs on the BB server.' };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {
      fail('storage', 'Could not remove private temporary OCR storage.');
    });
  }
}
