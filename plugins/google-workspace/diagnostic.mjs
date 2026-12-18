const kinds = ['account_missing', 'configuration', 'authorization', 'authorization_transport', 'oauth_state', 'scope_required', 'identity',
  'runtime_missing', 'runtime_exit', 'runtime_timeout', 'runtime_unavailable',
  'owner_active', 'identity_unverified', 'stop_unconfirmed', 'launch_failed', 'provider_error', 'schema_unsupported', 'tool_unavailable',
  'mcp_unavailable', 'mcp_busy', 'docs_transport', 'docs_forbidden', 'docs_not_found', 'docs_rate_limited', 'docs_invalid_response'];
export function category(error) {
  if (kinds.includes(error?.workspaceCategory)) return error.workspaceCategory;
  if (error?.status === 401 || error?.status === 403) return 'authorization';
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'cancelled_or_timeout';
  return 'unavailable';
}
const boundaries = new Set(['oauth_exchange', 'oauth_refresh', 'oauth_identity', 'workspace_runtime', 'mcp_connect', 'mcp_tool', 'mcp_background']);
const oauthErrors = new Set(['access_denied', 'invalid_client', 'invalid_grant', 'invalid_request',
  'invalid_scope', 'server_error', 'temporarily_unavailable', 'unauthorized_client', 'unsupported_grant_type']);
const validHttpStatus = status => Number.isInteger(status) && status >= 400 && status <= 599;

export function failureAt(boundary, error, { status = error?.status, oauthError } = {}) {
  return Object.assign(new Error('Workspace operation failed'), {
    workspaceCategory: boundaries.has(boundary) && boundary.startsWith('mcp_') && status === 503 ? 'mcp_unavailable' : category(error),
    workspaceBoundary: boundaries.has(boundary) ? boundary : undefined,
    status: validHttpStatus(status) ? status : undefined,
    oauthError: oauthErrors.has(oauthError) ? oauthError : undefined,
  });
}

export function diagnostic(error) {
  return [
    category(error),
    boundaries.has(error?.workspaceBoundary) && `boundary=${error.workspaceBoundary}`,
    validHttpStatus(error?.status) && `http_status=${error.status}`,
    oauthErrors.has(error?.oauthError) && `oauth_error=${error.oauthError}`,
  ].filter(Boolean).join(' ');
}

/** @returns {never} */
export function fail(workspaceCategory) { throw Object.assign(new Error('Google Workspace unavailable'), { workspaceCategory }); }
export function message(error) {
  switch (category(error)) {
    case 'account_missing': return 'This Workspace account is unavailable. Check connected accounts in Settings.';
    case 'tool_unavailable': return 'This Workspace tool is unavailable. Refresh tools in Workspace settings or start a fresh agent session.';
    case 'configuration': return 'Check the Web OAuth client settings and HTTPS BB address. Existing accounts may need their original client settings restored.';
    case 'mcp_busy': return 'The Google Workspace request queue is full. Retry after the active calls finish.';
    case 'mcp_unavailable': return 'Google Workspace is temporarily unavailable. Retry a read after a short pause. Check current Google state before attempting a write again.';
    case 'authorization': case 'identity': return 'Google authorization is unavailable. Reconnect the selected account in Workspace settings.';
    case 'scope_required': return 'Google did not grant all required Workspace permissions. Reconnect and approve the requested services.';
    case 'oauth_state': return 'Google authorization was cancelled, expired or already used. Start again in Workspace settings.';
    case 'runtime_missing': return 'Workspace MCP could not start. Install uv on the BB server and make uvx available to the BB service.';
    case 'runtime_unavailable': return 'Workspace MCP could not safely start its helper. Check the Workspace plugin logs before retrying.';
    case 'runtime_timeout': return 'Workspace MCP did not become ready. First startup downloads its pinned runtime; check server network access and choose Refresh.';
    default: return 'Google Workspace could not complete the call. Check the connection and current Google state before retrying a write.';
  }
}
