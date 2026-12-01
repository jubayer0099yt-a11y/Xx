import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  createRateLimiter,
  hashPasswordScrypt,
  signAdminToken,
  StoredAdminCredentials,
  VALID_USERNAME_REGEX,
} from '../_lib/auth.js';
import {
  ApiRequest,
  ApiResponse,
  buildSessionCookieHeader,
  getClientIp,
  parseJsonBody,
  sendJson,
  setNoStoreHeaders,
  verifyCsrfRequest,
} from '../_lib/http.js';
import { getAdminAuthFilePath } from '../_lib/storage.js';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const AUTHORIZED_ADMIN_EMAILS = new Set([
  'jubayer4732@gmail.com',
  'jubayer0099yt@gmail.com',
]);

const isResetRateLimited = createRateLimiter(10 * 60 * 1000, 10);

let cachedCerts: Record<string, string> = {};
let certsExpiresAt = 0;

function getFirebaseProjectId(): string {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        projectId?: unknown;
      };
      if (typeof parsed.projectId === 'string' && parsed.projectId.trim().length > 0) {
        return parsed.projectId.trim();
      }
    }
  } catch {
    // Fallback below
  }
  return 'gen-lang-client-0239896468';
}

async function fetchGooglePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && Date.now() < certsExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }

  const response = await fetch(GOOGLE_CERTS_URL);
  if (!response.ok) {
    throw new Error('Unable to fetch Google verification certificates.');
  }

  const cacheControl = response.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  const certs = (await response.json()) as Record<string, unknown>;

  const validCerts: Record<string, string> = {};
  for (const [k, v] of Object.entries(certs)) {
    if (typeof v === 'string' && v.includes('BEGIN CERTIFICATE')) {
      validCerts[k] = v;
    }
  }

  if (Object.keys(validCerts).length === 0) {
    throw new Error('No valid public certificates returned.');
  }

  cachedCerts = validCerts;
  certsExpiresAt = Date.now() + Math.max(60, maxAgeSec) * 1000;
  return cachedCerts;
}

async function verifyFirebaseAdminIdToken(
  idToken: string
): Promise<{ email: string; uid: string } | null> {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: unknown;
      kid?: unknown;
    };
    payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  let certs = await fetchGooglePublicCerts(false);
  let pem = certs[header.kid];
  if (!pem) {
    certs = await fetchGooglePublicCerts(true);
    pem = certs[header.kid];
  }
  if (!pem) return null;

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`, 'utf8');
  verifier.end();

  const signatureOk = verifier.verify(pem, Buffer.from(sigB64, 'base64url'));
  if (!signatureOk) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const projectId = getFirebaseProjectId();
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  const iat = typeof payload.iat === 'number' ? payload.iat : 0;
  const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : 0;
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const emailVerified = payload.email_verified === true;

  if (
    exp <= nowSec ||
    iat > nowSec + 300 ||
    authTime > nowSec + 300 ||
    payload.aud !== projectId ||
    payload.iss !== `https://securetoken.google.com/${projectId}` ||
    sub.length === 0 ||
    sub.length > 128 ||
    !emailVerified ||
    !AUTHORIZED_ADMIN_EMAILS.has(email)
  ) {
    return null;
  }

  return { email, uid: sub };
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
  }

  if (!verifyCsrfRequest(req)) {
    return sendJson(res, 403, { ok: false, error: 'Invalid request origin.' });
  }

  const clientIp = getClientIp(req);
  if (isResetRateLimited(clientIp)) {
    return sendJson(res, 429, {
      ok: false,
      code: 'RATE_LIMITED',
      error: 'Too many reset attempts. Please wait a few minutes and try again.',
    });
  }

  const body = await parseJsonBody(req);
  if (!body) {
    return sendJson(res, 400, { ok: false, error: 'Invalid request payload.' });
  }

  const { idToken, username, password } = body;
  if (
    typeof idToken !== 'string' ||
    typeof username !== 'string' ||
    typeof password !== 'string'
  ) {
    return sendJson(res, 400, {
      ok: false,
      error: 'Verified admin Gmail token, username, and password are required.',
    });
  }

  const cleanUsername = username.trim();
  if (!VALID_USERNAME_REGEX.test(cleanUsername)) {
    return sendJson(res, 400, {
      ok: false,
      error: 'Username must be 3-64 characters (letters, numbers, ., _, -).',
    });
  }

  if (password.length < 4 || password.length > 128) {
    return sendJson(res, 400, {
      ok: false,
      error: 'Password must be between 4 and 128 characters.',
    });
  }

  let verifiedAdmin: { email: string; uid: string } | null = null;
  try {
    verifiedAdmin = await verifyFirebaseAdminIdToken(idToken.trim());
  } catch {
    return sendJson(res, 502, {
      ok: false,
      error: 'Could not verify Google account with authentication authority.',
    });
  }

  if (!verifiedAdmin) {
    return sendJson(res, 403, {
      ok: false,
      code: 'UNAUTHORIZED_EMAIL',
      error:
        'Only verified admin Gmail accounts (jubayer4732@gmail.com or jubayer0099yt@gmail.com) can reset credentials.',
    });
  }

  const passwordHash = hashPasswordScrypt(password);

  if (process.env.VERCEL) {
    return sendJson(res, 409, {
      ok: false,
      code: 'VERCEL_ENV_REQUIRED',
      username: cleanUsername,
      scryptHash: passwordHash,
      error:
        'Vercel Environment Variables override disk storage. Update ADMIN_USERNAME and ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH) in Vercel Project Settings and redeploy.',
    });
  }

  if (
    process.env.ADMIN_USERNAME?.trim() &&
    (process.env.ADMIN_PASSWORD_HASH?.trim() || process.env.ADMIN_PASSWORD)
  ) {
    return sendJson(res, 409, {
      ok: false,
      code: 'ENV_OVERRIDE_ACTIVE',
      username: cleanUsername,
      scryptHash: passwordHash,
      error:
        'Server environment secrets are overriding file credentials. Update ADMIN_USERNAME and ADMIN_PASSWORD in your environment secrets.',
    });
  }

  const credentials: StoredAdminCredentials = {
    username: cleanUsername,
    passwordHash,
    createdAt: new Date().toISOString(),
  };

  try {
    const authFile = getAdminAuthFilePath();
    const tempFile = `${authFile}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(credentials, null, 2), { mode: 0o600 });
    fs.renameSync(tempFile, authFile);
  } catch {
    return sendJson(res, 500, {
      ok: false,
      error: 'Could not save updated admin credentials.',
    });
  }

  const token = signAdminToken(cleanUsername);
  res.setHeader('Set-Cookie', buildSessionCookieHeader(req, token));
  return sendJson(res, 200, {
    ok: true,
    username: cleanUsername,
    token,
  });
}
