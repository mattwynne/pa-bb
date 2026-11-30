import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { imageBytes, pageUrl, type avatarResults, type photoCandidate } from '../person-contract.ts';

type Candidate = z.infer<typeof photoCandidate>;
type Scope = { source: string; id: string; version: string; settings: string };
type Image = { base64: string; mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' };
type Entry = { scope: Scope; expires: number; image: Image | URL; source?: string };
const providerResult = z.object({ results: z.array(z.unknown()).max(100) });
const imageResult = z.object({ title: z.string().nullish(), url: pageUrl, thumbnail: z.object({ src: pageUrl }) });
const raster = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_SEARCH_BYTES = 256 * 1024;
const braveProxy = 'imgs.search.brave.com';
type ProviderFailure = 'authorization' | 'rate_limited' | 'provider_rejected' | 'invalid_response' | 'transport';
class PhotoProviderError extends Error {
  constructor(readonly category: ProviderFailure) { super(category); }
}
const failure = (error: unknown): ProviderFailure => error instanceof PhotoProviderError ? error.category
  : error instanceof z.ZodError || error instanceof SyntaxError ? 'invalid_response' : 'transport';
async function checkResponse(response: Response) {
  if (response.ok) return;
  await response.body?.cancel();
  throw new PhotoProviderError(response.status === 401 || response.status === 403 ? 'authorization'
    : response.status === 429 ? 'rate_limited' : 'provider_rejected');
}

async function responseBytes(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader || Number(response.headers.get('Content-Length')) > limit) {
    await reader?.cancel();
    throw new PhotoProviderError('invalid_response');
  }
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return Buffer.concat(chunks);
      count += next.value.length;
      if (count > limit) throw new PhotoProviderError('invalid_response');
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

async function image(response: Response): Promise<Image> {
  await checkResponse(response);
  const mime = raster.safeParse(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase());
  if (!mime.success) { await response.body?.cancel(); throw new PhotoProviderError('invalid_response'); }
  return { mime: mime.data, base64: (await responseBytes(response, imageBytes)).toString('base64') };
}

export class PersonLookup {
  private entries = new Map<string, Entry>();
  constructor(private request: typeof fetch, private diagnose: (stage: 'gravatar' | 'brave' | 'candidate', category: ProviderFailure) => void, private now = Date.now) {}

  private async get(url: URL, signal: AbortSignal, headers?: Record<string, string>) {
    return this.request(url, { headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]) });
  }

  private add(scope: Scope, image: Entry['image'], candidate: Omit<Candidate, 'id'>): Candidate {
    const id = randomUUID();
    if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(id, { scope, image, source: candidate.source, expires: this.now() + 15 * 60_000 });
    return { ...candidate, id };
  }

  async search(scope: Scope, input: { name: string; organization?: string; email?: string },
    config: { gravatarEnabled: boolean; braveImageKey?: string }, signal: AbortSignal): Promise<z.infer<typeof avatarResults>> {
    const candidates: Candidate[] = [];
    const [gravatar, brave] = await Promise.all([
      this.gravatar(scope, input.email, config.gravatarEnabled, signal),
      this.brave(scope, input.name, input.organization, config.braveImageKey, signal),
    ]);
    candidates.push(...gravatar.candidates, ...brave.candidates);
    if (signal.aborted) throw new Error('cancelled');
    return { version: scope.version, candidates, providers: { contacts: 'unsupported', gravatar: gravatar.state, brave: brave.state } };
  }

  private async gravatar(scope: Scope, email: string | undefined, enabled: boolean, signal: AbortSignal) {
    const candidates: Candidate[] = [];
    if (!enabled) return { state: 'disabled' as const, candidates };
    if (!email) return { state: 'no_email' as const, candidates };
    try {
      const hash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
      const url = new URL(`https://www.gravatar.com/avatar/${hash}?s=256&d=404&r=g`);
      const response = await this.get(url, signal);
      if (response.status === 404) { await response.body?.cancel(); return { state: 'no_match' as const, candidates }; }
      const photo = await image(response);
      candidates.push(this.add(scope, photo, { provider: 'gravatar', label: 'Gravatar', thumbnail: photo }));
      return { state: 'ready' as const, candidates };
    } catch (error) {
      if (!signal.aborted) this.diagnose('gravatar', failure(error));
      return { state: 'unavailable' as const, candidates };
    }
  }

  private async brave(scope: Scope, name: string, org: string | undefined, key: string | undefined, signal: AbortSignal) {
    const candidates: Candidate[] = [];
    if (!key?.trim()) return { state: 'unconfigured' as const, candidates };
    const query = [name, org].filter(Boolean).join(' ').replace(/\S*@\S*/g, '').replace(/\s+/g, ' ').trim().slice(0, 250);
    if (!query) return { state: 'no_match' as const, candidates };
    try {
      const url = new URL('https://api.search.brave.com/res/v1/images/search');
      url.search = new URLSearchParams({ q: query, count: '12', safesearch: 'strict' }).toString();
      const response = await this.get(url, signal, { Accept: 'application/json', 'X-Subscription-Token': key.trim() });
      await checkResponse(response);
      const { results } = providerResult.parse(JSON.parse((await responseBytes(response, MAX_SEARCH_BYTES)).toString('utf8')));
      const seen = new Set<string>();
      for (const row of results) {
        const parsed = imageResult.safeParse(row);
        if (!parsed.success) continue;
        const { title, url: source, thumbnail: { src } } = parsed.data;
        const thumbnail = new URL(src);
        if (thumbnail.origin !== 'https://' + braveProxy || seen.has(thumbnail.href)) continue;
        seen.add(thumbnail.href);
        candidates.push(this.add(scope, thumbnail, { provider: 'brave', label: title?.trim().slice(0, 200) || thumbnail.hostname,
          thumbnail: { url: thumbnail.href }, source }));
        if (candidates.length >= 6) break;
      }
      return { state: candidates.length ? 'ready' as const : 'no_match' as const, candidates };
    } catch (error) {
      if (!signal.aborted) this.diagnose('brave', failure(error));
      return { state: 'unavailable' as const, candidates };
    }
  }

  async selected(id: string, scope: Scope, signal: AbortSignal) {
    const entry = this.entries.get(id);
    if (!entry || entry.expires <= this.now() || entry.scope.id !== scope.id || entry.scope.source !== scope.source ||
        entry.scope.version !== scope.version || entry.scope.settings !== scope.settings) return null;
    try {
      const photo = entry.image instanceof URL ? await image(await this.get(entry.image, signal)) : entry.image;
      return { state: 'ready' as const, base64: photo.base64, source: entry.source };
    } catch (error) {
      if (!signal.aborted) this.diagnose('candidate', failure(error));
      return { state: 'unavailable' as const };
    }
  }
}
