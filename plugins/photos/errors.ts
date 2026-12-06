const messages = {
  busy: 'An operation is already running. Wait for it to finish, then try again.',
  limit: 'The service returned more data than BB can display. Use a narrower Grain tool request.',
  cancelled: 'The connection changed or the request was cancelled. Try again.',
  timeout: 'The service did not respond in time. Try again for reads and verify any changes before retrying.',
  unconfigured: 'Connect this service in Photos settings first.',
  grain_auth: 'Grain rejected the credentials. Check the endpoint and sign in again.',
  grain_oauth: 'BB couldn’t complete Grain sign-in. Check the server and try again.',
  grain_origin: 'Open Photos settings in BB over HTTPS to sign in to Grain.',
  grain_sign_in: 'Sign in to Grain again in Photos settings.',
  grain_group: 'Grain couldn’t verify that you can post to this group. Check your membership and permissions in Grain.',
  grain_spaces: 'Your Grain account’s server doesn’t support posting to this private group.',
  grain_public_profile: 'Your profile is public. Review the destination before sharing.',
  grain_public_group: 'Confirm that this group’s galleries are public before sharing.',
  group_changed: 'The group’s gallery visibility changed. Reopen the gallery composer to review the destination before sharing.',
  photo_prepare: 'BB couldn’t prepare one of these photos. Check iCloud Photos or choose a different photo.',
  photo_metadata: 'iCloud could not return complete photo metadata. Check the Apple connection and try again.',
  photo_missing: 'No usable preview or original is available. Choose a different photo or check iCloud Photos.',
  photo_codec: 'This original format is unsupported. Choose a JPEG, PNG or WebP photo. HEIC and GIF originals cannot be shared here.',
  photo_source_limit: 'The photo exceeds the 16 MB source limit. Choose a smaller photo.',
  photo_pixel_limit: 'The photo exceeds the 32 megapixel limit. Choose a smaller photo.',
  photo_decode: 'The photo could not be decoded. Choose another photo or check its source.',
  review_invalid: 'This photo review expired, changed or was already used. Prepare the gallery again.',
  review_expired: 'The photo review expired. Prepare the gallery again to review the images.',
  review_cancelled: 'Photo review was cancelled. Nothing was uploaded or posted.',
  review_unseen: 'Inspect every prepared fallback image before approving this gallery.',
  photo_upload: 'BB couldn’t upload one of these photos. Try sharing again.',
  grain_transport: 'BB could not complete a request to Grain. Check the endpoint and server. Verify any changes before retrying.',
  destination_result: 'Grain didn’t return usable destinations. Try again or check the Grain connection.',
  destination_incomplete: 'Grain returned more groups than BB can verify in one request.',
  audience_result: 'Grain didn’t return a usable member list or profile.',
  audience_incomplete: 'Grain returned more members than BB could verify in one request.',
  grain_protocol: 'Grain did not return a usable MCP tool catalog or result. Check the server configuration.',
  grain_tool: 'The Grain tool reported an error. Verify any changes before retrying.',
  grain_validation: 'Grain rejected the gallery. Nothing was posted.',
  grain_missing: 'This tool is unavailable on the configured Grain server. List the tools again.',
  grain_secrets: 'Grain returned a response that BB could not display safely.',
  storage: 'BB could not update the connection. Check the plugin logs and refresh the settings.',
} as const;

export type Category = keyof typeof messages;
export const errorCategories = Object.keys(messages) as Category[];
export class PhotosError extends Error {
  readonly category: Category;

  constructor(category: Category) {
    super(messages[category]);
    this.category = category;
  }
}

export function failure(error: unknown, fallback: Category) {
  if (error instanceof PhotosError) return error;
  if (error instanceof DOMException && error.name === 'TimeoutError') return new PhotosError('timeout');
  if (error instanceof DOMException && error.name === 'AbortError') return new PhotosError('cancelled');
  return new PhotosError(fallback);
}
