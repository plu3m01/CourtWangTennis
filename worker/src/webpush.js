// Web Push for any WebCrypto runtime (Cloudflare Workers, Node ≥ 20, browsers).
//   RFC 8291 message encryption (aes128gcm, RFC 8188 framing)
//   RFC 8292 VAPID (ES256 JWT)
// Apple's push service (web.push.apple.com) accepts exactly this.

const te = new TextEncoder();

export function b64u(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

const RECORD_SIZE = 4096;

/**
 * Encrypt `plaintext` for a push subscription.
 * opts.salt / opts.serverKeys ({ privateKey: CryptoKey, publicRaw: Uint8Array }) exist for tests.
 */
export async function encryptPayload(plaintext, p256dh, auth, opts = {}) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh key');
  if (authSecret.length !== 16) throw new Error('bad auth secret');
  if (plaintext.length > RECORD_SIZE - 17) throw new Error('payload too large');

  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  let server = opts.serverKeys;
  if (!server) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    server = { privateKey: kp.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  }

  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, server.privateKey, 256));

  const keyInfo = concat(te.encode('WebPush: info\0'), uaPublic, server.publicRaw);
  const ikm = await hkdf(authSecret, ecdh, keyInfo, 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const record = concat(plaintext, new Uint8Array([2])); // 0x02 = last record, no padding
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record));

  const header = new Uint8Array(21 + server.publicRaw.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = server.publicRaw.length;
  header.set(server.publicRaw, 21);
  return concat(header, sealed);
}

/** Import a VAPID key pair given as base64url (public: 65-byte point, private: 32-byte scalar). */
export async function importVapid(publicKey, privateKey) {
  const pub = unb64u(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 point');
  const jwk = {
    kty: 'EC', crv: 'P-256', ext: true,
    x: b64u(pub.slice(1, 33)),
    y: b64u(pub.slice(33, 65)),
    d: privateKey,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key, publicKey };
}

export async function vapidHeader(endpoint, vapid, subject, nowSec = Math.floor(Date.now() / 1000)) {
  const enc = (obj) => b64u(te.encode(JSON.stringify(obj)));
  const head = enc({ typ: 'JWT', alg: 'ES256' });
  const body = enc({ aud: new URL(endpoint).origin, exp: nowSec + 12 * 3600, sub: subject });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.key, te.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/**
 * Send one notification. Returns { ok, status, gone } — gone means the subscription is dead.
 */
export async function sendPush(subscription, message, { vapid, subject, ttl = 6 * 3600, urgency = 'high', fetchImpl = fetch } = {}) {
  const body = await encryptPayload(te.encode(JSON.stringify(message)), subscription.keys.p256dh, subscription.keys.auth);
  const res = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: String(ttl),
      Urgency: urgency,
      Authorization: await vapidHeader(subscription.endpoint, vapid, subject),
    },
    body,
  });
  const detail = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200);
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410, detail };
}
