// Shared Google OAuth helpers (YouTube + Google Business Profile).
// Token endpoints: POST https://oauth2.googleapis.com/token (code exchange and
// refresh, both form-encoded). Identity/data calls use Bearer access tokens.
const tokenEndpoint = 'https://oauth2.googleapis.com/token';

export const googleError = (body, status) => {
  const e = new Error(body?.error_description || body?.error?.message || (typeof body?.error === 'string' ? body.error : null) || 'Google API request failed');
  e.code = (typeof body?.error === 'string' ? body.error : null) || 'GOOGLE_API_ERROR';
  e.status = status || 0;
  return e;
};

export async function googleExchangeCode({ clientId, clientSecret, code, redirectUri }) {
  const response = await fetch(tokenEndpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw googleError(body, response.status);
  return body;
}

export async function googleRefreshToken({ clientId, clientSecret, refreshToken }) {
  const response = await fetch(tokenEndpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw googleError(body, response.status);
  return body;
}

export async function googleGet(url, token) {
  const response = await fetch(url, { headers: { authorization: 'Bearer ' + token, accept: 'application/json' } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw googleError(body, response.status);
  return body;
}

export async function googlePost(url, token, payload) {
  const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(payload) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw googleError(body, response.status);
  return body;
}

// Runs fn(accessToken). On a 401 (expired access token) with a stored refresh
// token, exchanges it, updates the stored credentials, and retries fn once.
// r is the worker's job row (workspace_id, platform, external_account_id,
// refresh_token_ciphertext). helpers = {query, encryptSecret, decryptSecret}.
// Google does not rotate refresh tokens, so COALESCE keeps the stored one when
// the refresh response carries no new refresh_token.
export async function runWithGoogleRefresh({ r, token, helpers, clientId, clientSecret, fn }) {
  try {
    return await fn(token);
  } catch (e) {
    const expired = e.status === 401 || /invalid_token|invalid_grant|unauthorized/i.test(e.message || '');
    if (!expired || !r.refresh_token_ciphertext) throw e;
    const refreshed = await googleRefreshToken({ clientId, clientSecret, refreshToken: helpers.decryptSecret(r.refresh_token_ciphertext) });
    if (!refreshed.access_token) throw e;
    const expiresAt = refreshed.expires_in ? new Date(Date.now() + Number(refreshed.expires_in) * 1000) : null;
    await helpers.query(
      `UPDATE social_oauth_credentials SET access_token_ciphertext=$1,
       refresh_token_ciphertext=COALESCE($2,social_oauth_credentials.refresh_token_ciphertext),
       token_expires_at=$3,credential_status='active',last_verified_at=now(),updated_at=now()
       WHERE social_account_id=(SELECT id FROM social_accounts WHERE workspace_id=$4 AND platform=$5 AND external_account_id=$6 AND status='active')`,
      [helpers.encryptSecret(refreshed.access_token), refreshed.refresh_token ? helpers.encryptSecret(refreshed.refresh_token) : null, expiresAt, r.workspace_id, r.platform, r.external_account_id]);
    return fn(refreshed.access_token);
  }
}
