import { createHash, randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { ApiError } from '../errors.js';
import { normalizeEmail, safeCompare } from './tokens.js';

export const GOOGLE_CALLBACK_PATH = '/api/v1/auth/google/callback';
const DEFAULT_LOCAL_REDIRECT_URI = `http://127.0.0.1:3000${GOOGLE_CALLBACK_PATH}`;
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

// RFC 7636 S256 challenge. 32 random bytes encode to 43 characters, the
// minimum verifier length, and the challenge is the unpadded base64url SHA-256
// digest that Google expects for `code_challenge_method=S256`.
export function createPkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function readString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolves the Google OAuth configuration from an environment object.
 * Missing credentials are reported, never invented.
 */
export function readGoogleOAuthConfig(env = process.env) {
  const clientId = readString(env.GOOGLE_CLIENT_ID);
  const clientSecret = readString(env.GOOGLE_CLIENT_SECRET);
  const appOrigin = readString(env.APP_ORIGIN).replace(/\/+$/, '');
  // Hosted startup requires APP_ORIGIN in config.js. Do not infer a public
  // origin from VERCEL_URL: preview hostnames are not a stable callback target.
  const callbackOrigin = appOrigin;
  const redirectUri = readString(env.GOOGLE_REDIRECT_URI)
    || (callbackOrigin ? `${callbackOrigin}${GOOGLE_CALLBACK_PATH}` : DEFAULT_LOCAL_REDIRECT_URI);

  return Object.freeze({
    clientId,
    clientSecret,
    redirectUri,
    configured: Boolean(clientId && clientSecret),
  });
}

export function isGoogleOAuthConfigured(env = process.env) {
  return readGoogleOAuthConfig(env).configured;
}

function assertValidRedirectUri(redirectUri) {
  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new ApiError(500, 'GOOGLE_REDIRECT_URI_INVALID', 'Google OAuth redirect URI must be an absolute URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.hash || parsed.search) {
    throw new ApiError(500, 'GOOGLE_REDIRECT_URI_INVALID', 'Google OAuth redirect URI must be an HTTP(S) URL without query or fragment');
  }
  return parsed.toString();
}

export function getGoogleOAuthClient(env = process.env) {
  const config = readGoogleOAuthConfig(env);
  if (!config.configured) return null;

  return new OAuth2Client({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: assertValidRedirectUri(config.redirectUri),
  });
}

export function generateGoogleAuthUrl({ state, nonce, codeChallenge, env = process.env } = {}) {
  if (typeof state !== 'string' || state.length === 0) {
    throw new ApiError(500, 'OAUTH_STATE_INVALID', 'An OAuth state value is required before starting Google sign-in');
  }
  if (typeof nonce !== 'string' || nonce.length === 0) {
    throw new ApiError(500, 'OAUTH_NONCE_INVALID', 'An OAuth nonce value is required before starting Google sign-in');
  }
  if (typeof codeChallenge !== 'string' || codeChallenge.length === 0) {
    throw new ApiError(500, 'OAUTH_PKCE_INVALID', 'A PKCE challenge is required before starting Google sign-in');
  }

  const client = getGoogleOAuthClient(env);
  if (!client) {
    throw new ApiError(400, 'GOOGLE_AUTH_NOT_CONFIGURED', 'Google OAuth is not configured in this environment');
  }

  // No offline access is requested: LimitScope only needs a verified ID token and
  // never stores Google refresh or access tokens. PKCE binds the authorization
  // code to this browser even if the code is intercepted.
  return client.generateAuthUrl({
    scope: ['openid', 'email', 'profile'],
    prompt: 'select_account',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
}

export async function verifyGoogleAuthCode({
  code,
  state,
  expectedState,
  expectedNonce,
  codeVerifier,
  env = process.env,
  client: injectedClient,
} = {}) {
  const config = readGoogleOAuthConfig(env);
  const client = injectedClient ?? getGoogleOAuthClient(env);
  if (!client) {
    throw new ApiError(400, 'GOOGLE_AUTH_NOT_CONFIGURED', 'Google OAuth is not configured in this environment');
  }

  // The audience check is mandatory. google-auth-library skips it when the
  // audience is undefined, so never pass a fallback here: an ID token issued
  // for another client must not be accepted.
  if (!config.clientId) {
    throw new ApiError(500, 'GOOGLE_CLIENT_ID_MISSING', 'Google OAuth client id is not configured');
  }

  // State must be present on both sides and match exactly (constant-time).
  // A missing cookie is treated as a failure, never as "skip the check".
  if (typeof expectedState !== 'string' || expectedState.length === 0
    || typeof state !== 'string' || !safeCompare(state, expectedState)) {
    throw new ApiError(400, 'STATE_MISMATCH', 'OAuth state parameter mismatch; potential CSRF');
  }

  if (typeof expectedNonce !== 'string' || expectedNonce.length === 0) {
    throw new ApiError(400, 'NONCE_MISMATCH', 'OAuth nonce mismatch; potential replay attack');
  }

  if (!code || typeof code !== 'string' || code.length > 4096) {
    throw new ApiError(400, 'INVALID_AUTH_CODE', 'Authorization code is missing or invalid');
  }

  // The verifier lives in an HttpOnly cookie created at authorization time. A
  // missing verifier means this browser did not start the flow, so reject
  // before exchanging the code.
  if (typeof codeVerifier !== 'string' || codeVerifier.length < 43 || codeVerifier.length > 128) {
    throw new ApiError(400, 'PKCE_MISSING', 'The sign-in attempt did not include a valid PKCE verifier');
  }

  let tokens;
  try {
    const response = await client.getToken({ code, codeVerifier });
    tokens = response.tokens;
  } catch {
    // Provider and library details stay server-side; they can include codes or tokens.
    process.stderr.write('Google OAuth token exchange failed\n');
    throw new ApiError(400, 'OAUTH_TOKEN_EXCHANGE_FAILED', 'Google rejected the authorization code');
  }

  if (!tokens?.id_token) {
    throw new ApiError(400, 'MISSING_ID_TOKEN', 'Google token response did not contain an ID token');
  }

  // verifyIdToken validates the signature, issuer, audience, and expiry.
  let payload;
  try {
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: config.clientId,
    });
    payload = ticket.getPayload();
  } catch {
    process.stderr.write('Google ID token verification failed\n');
    throw new ApiError(401, 'INVALID_ID_TOKEN', 'Google ID token could not be verified');
  }

  if (!payload || typeof payload !== 'object') {
    throw new ApiError(401, 'EMPTY_ID_TOKEN_PAYLOAD', 'Google ID token payload is empty');
  }

  if (!GOOGLE_ISSUERS.has(payload.iss)) {
    throw new ApiError(401, 'INVALID_ISSUER', 'Google ID token issuer is invalid');
  }

  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new ApiError(401, 'INVALID_SUBJECT', 'Google ID token is missing a subject identifier');
  }

  // The nonce is mandatory: an ID token that omits it is rejected.
  if (typeof payload.nonce !== 'string' || !safeCompare(payload.nonce, expectedNonce)) {
    throw new ApiError(400, 'NONCE_MISMATCH', 'OAuth nonce mismatch; potential replay attack');
  }

  if (typeof payload.email !== 'string' || payload.email.length === 0) {
    throw new ApiError(400, 'MISSING_EMAIL', 'Google account did not provide an email address');
  }

  if (payload.email_verified !== true) {
    throw new ApiError(400, 'UNVERIFIED_EMAIL', 'Google account must have a verified email address');
  }

  let email;
  try {
    email = normalizeEmail(payload.email);
  } catch {
    throw new ApiError(400, 'INVALID_EMAIL', 'Google account email address is not valid');
  }

  return {
    provider: 'google',
    providerAccountId: payload.sub,
    email,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : email,
  };
}
