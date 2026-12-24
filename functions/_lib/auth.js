const COOKIE_NAME = 'nem_session';

function toBase64Url(bytes) {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sign(payloadB64, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
  return toBase64Url(new Uint8Array(sig));
}

export async function createSessionCookie(user, secret) {
  const payload = {
    id: user.id,
    username: user.username,
    role: user.role,
    rate_per_install: user.rate_per_install || 0,
    exp: Date.now() + 86400 * 1000
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sigB64 = await sign(payloadB64, secret);
  return `${COOKIE_NAME}=${payloadB64}.${sigB64}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export async function getSessionUser(request, secret) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const match = cookieHeader.match(new RegExp(`${COOKIE_NAME}=([^;]+)`));
  if (!match) return null;

  const [payloadB64, sigB64] = match[1].split('.');
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = await sign(payloadB64, secret);
  if (expectedSig !== sigB64) return null;

  const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  if (!data.exp || Date.now() > data.exp) return null;
  return data;
}
