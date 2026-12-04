import { type OAuthEnv } from './oauth.js';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const COOKIE_NAME = 'aruslog_rt';
const COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 365;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function getWebAuthCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) {
    return {
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin'
  };
}

function jsonResponse(
  data: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders,
      ...extraHeaders
    }
  });
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`aruslog-web-auth-v1:${secret}`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealRefreshToken(refreshToken: string, secret: string): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(refreshToken))
  );
  return `${toBase64Url(iv)}.${toBase64Url(encrypted)}`;
}

async function unsealRefreshToken(cookieValue: string, secret: string): Promise<string | null> {
  const parts = cookieValue.split('.');
  if (parts.length !== 2) return null;
  try {
    const iv = fromBase64Url(parts[0]);
    const ciphertext = fromBase64Url(parts[1]);
    const key = await deriveAesKey(secret);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildCookieHeader(value: string, requestUrl: string, maxAgeSec: number): string {
  const isHttps = requestUrl.startsWith('https://');
  const sameSite = isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax';
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; Path=/web-auth; Max-Age=${maxAgeSec}; ${sameSite}`;
}

export async function handleWebAuthExchange(request: Request, env: OAuthEnv): Promise<Response> {
  const cors = getWebAuthCorsHeaders(request);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return jsonResponse({ error: 'server_error', error_description: 'OAuth secrets not configured.' }, 500, cors);
  }

  let body: { code?: string };
  try {
    body = (await request.json()) as { code?: string };
  } catch {
    return jsonResponse({ error: 'invalid_request', error_description: 'Invalid JSON body.' }, 400, cors);
  }

  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!code) {
    return jsonResponse({ error: 'invalid_request', error_description: 'Missing authorization code.' }, 400, cors);
  }

  const tokenParams = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    code,
    redirect_uri: 'postmessage',
    grant_type: 'authorization_code'
  });

  const googleRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenParams.toString()
  });

  const data = (await googleRes.json()) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!googleRes.ok || !data.access_token) {
    return jsonResponse(
      { error: data.error || 'exchange_failed', error_description: data.error_description || 'Token exchange failed.' },
      googleRes.status || 400,
      cors
    );
  }

  const extraHeaders: Record<string, string> = {};
  if (data.refresh_token) {
    const sealed = await sealRefreshToken(data.refresh_token, env.GOOGLE_CLIENT_SECRET);
    extraHeaders['Set-Cookie'] = buildCookieHeader(sealed, request.url, COOKIE_MAX_AGE_SEC);
  }

  return jsonResponse(
    {
      access_token: data.access_token,
      expires_in: data.expires_in || 3600,
      has_refresh_token: Boolean(data.refresh_token)
    },
    200,
    cors,
    extraHeaders
  );
}

export async function handleWebAuthRefresh(request: Request, env: OAuthEnv): Promise<Response> {
  const cors = getWebAuthCorsHeaders(request);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return jsonResponse({ error: 'server_error', error_description: 'OAuth secrets not configured.' }, 500, cors);
  }

  const rawCookie = readCookie(request, COOKIE_NAME);
  if (!rawCookie) {
    return jsonResponse({ error: 'no_refresh_token' }, 401, cors);
  }

  const refreshToken = await unsealRefreshToken(rawCookie, env.GOOGLE_CLIENT_SECRET);
  if (!refreshToken) {
    return jsonResponse(
      { error: 'invalid_refresh_cookie' },
      401,
      cors,
      { 'Set-Cookie': buildCookieHeader('', request.url, 0) }
    );
  }

  const tokenParams = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });

  const googleRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenParams.toString()
  });

  const data = (await googleRes.json()) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!googleRes.ok || !data.access_token) {
    const extraHeaders: Record<string, string> = {};
    if (data.error === 'invalid_grant') {
      extraHeaders['Set-Cookie'] = buildCookieHeader('', request.url, 0);
    }
    return jsonResponse(
      { error: data.error || 'refresh_failed', error_description: data.error_description || 'Refresh failed.' },
      401,
      cors,
      extraHeaders
    );
  }

  const extraHeaders: Record<string, string> = {};
  if (data.refresh_token) {
    const sealed = await sealRefreshToken(data.refresh_token, env.GOOGLE_CLIENT_SECRET);
    extraHeaders['Set-Cookie'] = buildCookieHeader(sealed, request.url, COOKIE_MAX_AGE_SEC);
  }

  return jsonResponse(
    {
      access_token: data.access_token,
      expires_in: data.expires_in || 3600
    },
    200,
    cors,
    extraHeaders
  );
}

export function handleWebAuthLogout(request: Request): Response {
  const cors = getWebAuthCorsHeaders(request);
  return jsonResponse(
    { ok: true },
    200,
    cors,
    { 'Set-Cookie': buildCookieHeader('', request.url, 0) }
  );
}
