import { randomBytes, timingSafeEqual } from 'node:crypto';
import { discoverAuthorizationServerMetadata, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from '@modelcontextprotocol/client';
import type { AuthorizationServerMetadata, FetchLike, OAuthTokens } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { PhotosError } from './errors.ts';
import { endpointSchema } from './grain.ts';
import { secureSettingFile } from './grain-settings.ts';
import type { StoredSetting } from './grain-settings.ts';

export const callbackPath = '/api/v1/plugins/photos/http/grain-callback';
const scope = 'hud';
const flowLifetime = 10 * 60_000;
const opaque = z.string().min(1).max(2048).regex(/^[!-~]+$/);
const accountSchema = z.object({
  handle: z.string().max(253).regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/),
  did: z.string().max(512).regex(/^did:[a-z]+:[a-zA-Z0-9.:%_-]+$/),
});
export type GrainAccount = z.infer<typeof accountSchema>;
const providerSchema = z.object({
  issuer: endpointSchema, authorization_endpoint: endpointSchema, token_endpoint: endpointSchema,
  registration_endpoint: endpointSchema, revocation_endpoint: endpointSchema.optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
const sessionSchema = z.object({
  endpoint: endpointSchema, provider: providerSchema, clientId: opaque,
  access: opaque, refresh: opaque, expires: z.number().int().positive(), account: accountSchema, expired: z.boolean().optional(),
});
export type GrainSession = z.infer<typeof sessionSchema>;
type Provider = z.infer<typeof providerSchema>;
export type GrainSignIn = { state: 'signed_out' | 'signing_in' | 'expired' | 'error' }
  | { state: 'signed_in'; handle: string };
type Attempt = {
  endpoint: string; provider: Provider; clientId: string; redirectUri: string;
  verifier: string; state: string; expires: number;
};

export function grainSessionFile(root: string) {
  return secureSettingFile(root, 'oauth-session.json', sessionSchema);
}

/** BB's local route validates trusted HTTP(S) app origins. Use the browser's
 * Origin or the configured public URL, never the request's address behind a proxy. */
export function grainRedirect(request: Request, appUrl: string | null) {
  const origin = request.headers.get('origin');
  if (!origin || request.headers.get('sec-fetch-site') === 'cross-site') throw new PhotosError('grain_origin');
  let url: URL;
  try { url = new URL(origin); } catch { throw new PhotosError('grain_origin'); }
  if (origin !== url.origin || (url.protocol !== 'https:' && url.protocol !== 'http:'))
    throw new PhotosError('grain_origin');
  if (url.protocol === 'https:') return new URL(callbackPath, url).href;
  const publicUrl = appUrl && URL.parse(appUrl);
  if (publicUrl && publicUrl.protocol === 'https:' && !publicUrl.username && !publicUrl.password)
    return new URL(callbackPath, publicUrl).href;
  if (['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return new URL(callbackPath, url).href;
  throw new PhotosError('grain_origin');
}

const clientInformation = (clientId: string) => ({ client_id: clientId });
const metadata = (provider: Provider): AuthorizationServerMetadata => ({
  ...provider, response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
});
const same = (left: string, right: string) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));

function tokenFields(tokens: OAuthTokens, now: number) {
  if (tokens.token_type.toLowerCase() !== 'bearer') throw new PhotosError('grain_oauth');
  return {
    access: opaque.parse(tokens.access_token), refresh: opaque.parse(tokens.refresh_token),
    expires: now + z.number().int().min(1).max(86_400).parse(tokens.expires_in) * 1000,
  };
}

export function grainOAuth({ storage, fetcher = fetch, log, identify, now = Date.now }: {
  storage: StoredSetting<GrainSession>; fetcher?: FetchLike; log(message: string): void;
  identify(endpoint: string, token: string): Promise<unknown>; now?: () => number;
}) {
  let attempt: Attempt | undefined;
  let state: GrainSignIn['state'] = 'signed_out';
  let signing = false;
  let tail = Promise.resolve();
  let refreshFlight: Promise<GrainSession | null> | undefined;
  const lifetime = new AbortController();

  function serialize<T>(action: () => Promise<T>) {
    const step = tail.then(() => { lifetime.signal.throwIfAborted(); return action(); });
    tail = step.then(() => {}, () => {});
    return step;
  }

  function network(origin: string): FetchLike {
    return async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== origin || url.username || url.password || url.hash) throw new PhotosError('grain_oauth');
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000), ...(init?.signal ? [init.signal] : [])]);
      const reply = await fetcher(input, { ...init, signal, redirect: 'error' });
      // OAuth metadata, registration and token responses are small JSON documents.
      let bytes = 0;
      return new Response(reply.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.length;
          if (bytes > 32_768) controller.error(new PhotosError('grain_oauth'));
          else controller.enqueue(chunk);
        },
      })), { status: reply.status, headers: reply.headers });
    };
  }

  async function revoke(session: Pick<GrainSession, 'provider' | 'clientId' | 'refresh'>) {
    const url = session.provider.revocation_endpoint;
    if (!url) return;
    try {
      const reply = await network(session.provider.issuer)(url, {
        method: 'POST', body: new URLSearchParams({
          client_id: session.clientId, token: session.refresh, token_type_hint: 'refresh_token',
        }),
      });
      await reply.body?.cancel();
      if (!reply.ok) throw new PhotosError('grain_oauth');
    } catch { log('Grain oauth_revocation provider_failure'); }
  }

  async function expire(saved: GrainSession) {
    state = 'expired';
    try { await storage.set({ ...saved, expired: true }); }
    catch { log('Grain oauth_expiration storage'); }
  }

  function session(endpoint: string) {
    if (refreshFlight) return refreshFlight.then(value => value?.endpoint === endpoint ? value : null);
    const request = serialize(async () => {
      const saved = await storage.get();
      if (!saved || saved.endpoint !== endpoint || state === 'expired') return null;
      if (saved.expired) { state = 'expired'; return null; }
      if (saved.expires > now() + 60_000) return saved;
      let stage = 'oauth_refresh';
      try {
        const tokens = await refreshAuthorization(saved.provider.issuer, {
          metadata: metadata(saved.provider), clientInformation: clientInformation(saved.clientId),
          refreshToken: saved.refresh, resource: saved.endpoint, fetchFn: network(saved.provider.issuer),
        });
        const fields = tokenFields(tokens, now());
        if (fields.refresh === saved.refresh) throw new PhotosError('grain_oauth');
        const next = { ...saved, ...fields };
        stage = 'oauth_refresh_storage';
        await storage.set(next);
        return next;
      } catch {
        log(`Grain ${stage} ${stage === 'oauth_refresh' ? 'provider_failure' : 'storage'}`);
        await expire(saved);
        return null;
      }
    });
    refreshFlight = request.finally(() => { refreshFlight = undefined; });
    return refreshFlight;
  }

  return {
    session,
    rejectAccess(endpoint: string, access: string) {
      if (!access) return;
      void serialize(async () => {
        const saved = await storage.get();
        if (saved?.endpoint === endpoint && saved.access === access && !saved.expired) await expire(saved);
      }).catch(() => { if (!lifetime.signal.aborted) log('Grain oauth_expiration storage'); });
    },
    dispose() { lifetime.abort(); attempt = undefined; },
    async status(endpoint: string | null): Promise<GrainSignIn> {
      if (attempt && attempt.expires <= now()) { attempt = undefined; state = 'error'; }
      if (signing || attempt) return { state: 'signing_in' };
      const saved = endpoint && await session(endpoint);
      return saved ? { state: 'signed_in', handle: saved.account.handle }
        : { state: state === 'signed_in' || state === 'signing_in' ? 'signed_out' : state };
    },
    start(endpoint: string, redirectUri: string) {
      return serialize(async () => {
        attempt = undefined;
        signing = true;
        let stage = 'oauth_discovery';
        try {
          const origin = new URL(endpoint).origin;
          const fetchFn = network(origin);
          const discovered = await discoverAuthorizationServerMetadata(origin, { fetchFn });
          const issuer = discovered && new URL(discovered.issuer);
          if (!issuer || issuer.origin !== origin || issuer.pathname !== '/' || issuer.search || issuer.hash ||
            !discovered?.scopes_supported?.includes(scope) || !discovered.code_challenge_methods_supported?.includes('S256') ||
            !discovered.token_endpoint_auth_methods_supported?.includes('none')) throw new PhotosError('grain_oauth');
          const provider = providerSchema.parse({ ...discovered, issuer: origin });
          for (const url of Object.values(provider)) {
            if (typeof url === 'string' && (new URL(url).origin !== origin || new URL(url).search))
              throw new PhotosError('grain_oauth');
          }
          stage = 'oauth_registration';
          const client = await registerClient(origin, {
            metadata: metadata(provider), fetchFn, scope,
            clientMetadata: {
              client_name: 'BB Photos', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'], token_endpoint_auth_method: 'none',
            },
          });
          const clientId = opaque.parse(client.client_id);
          if (client.client_secret || client.token_endpoint_auth_method && client.token_endpoint_auth_method !== 'none' ||
            client.redirect_uris && !client.redirect_uris.includes(redirectUri)) throw new PhotosError('grain_oauth');
          stage = 'oauth_authorization';
          const challenge = randomBytes(32).toString('base64url');
          const { authorizationUrl, codeVerifier } = await startAuthorization(origin, {
            metadata: metadata(provider), clientInformation: clientInformation(clientId),
            redirectUrl: redirectUri, scope, state: challenge, resource: endpoint,
          });
          attempt = { endpoint, provider, clientId, redirectUri, verifier: codeVerifier, state: challenge, expires: now() + flowLifetime };
          return { authorizationUrl: authorizationUrl.href };
        } catch {
          state = 'error';
          log(`Grain ${stage} provider_failure`);
          throw new PhotosError('grain_oauth');
        } finally { signing = false; }
      });
    },
    complete(endpoint: string | null, params: URLSearchParams) {
      return serialize(async () => {
        const pending = attempt;
        const returned = params.get('state');
        // BB may open Grain in a browser that has no cookies from the initiating
        // app. The origin-checked start, secret single-use state and server-held
        // PKCE verifier protect against login CSRF across that browser handoff.
        if (!pending || !returned || params.getAll('state').length !== 1 ||
          !/^[A-Za-z0-9_-]{43}$/.test(returned) || !same(returned, pending.state)) {
          log('Grain oauth_callback invalid_state');
          throw new PhotosError('grain_oauth');
        }
        attempt = undefined;
        if (pending.expires <= now()) {
          state = 'error';
          log('Grain oauth_callback expired_state');
          throw new PhotosError('grain_oauth');
        }
        signing = true;
        let stage = 'oauth_callback';
        let received: ReturnType<typeof tokenFields> | undefined;
        try {
          const code = opaque.safeParse(params.get('code'));
          const iss = params.get('iss') ?? undefined;
          if (endpoint !== pending.endpoint || params.has('error') ||
            !code.success || params.getAll('code').length !== 1 || params.getAll('iss').length > 1)
            throw new PhotosError('grain_oauth');
          const tokens = await exchangeAuthorization(pending.provider.issuer, {
            metadata: metadata(pending.provider), clientInformation: clientInformation(pending.clientId),
            authorizationCode: code.data, iss, codeVerifier: pending.verifier, redirectUri: pending.redirectUri,
            resource: pending.endpoint, fetchFn: network(pending.provider.issuer),
          });
          received = tokenFields(tokens, now());
          stage = 'oauth_identity';
          const account = accountSchema.parse(await identify(pending.endpoint, received.access));
          stage = 'oauth_storage';
          await storage.set({ endpoint: pending.endpoint, provider: pending.provider, clientId: pending.clientId, ...received, account });
          state = 'signed_in';
        } catch {
          state = 'error';
          log(`Grain ${stage} ${stage === 'oauth_storage' ? 'storage' : 'provider_failure'}`);
          if (received) await revoke({ ...pending, refresh: received.refresh });
          throw new PhotosError('grain_oauth');
        } finally { signing = false; }
      });
    },
    cancel() {
      return serialize(async () => {
        if (!attempt) return;
        attempt = undefined;
        state = 'signed_out';
      });
    },
    signOut() {
      return serialize(async () => {
        attempt = undefined;
        const saved = await storage.get();
        await storage.set(null);
        state = 'signed_out';
        if (saved) await revoke(saved);
      });
    },
  };
}
