import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { encryptPayload, importVapid, vapidHeader, sendPush, b64u, unb64u } from '../worker/src/webpush.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece');
const te = new TextEncoder();

function receiver() {
  const ecdh = nodeCrypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = nodeCrypto.randomBytes(16);
  return { ecdh, p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth), authBuf: auth };
}

async function serverKeysFrom(ecdh) {
  const pub = ecdh.getPublicKey();
  const jwk = {
    kty: 'EC', crv: 'P-256', ext: true,
    x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: b64u(ecdh.getPrivateKey()),
  };
  const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey, publicRaw: new Uint8Array(pub) };
}

test('base64url round-trip', () => {
  const bytes = nodeCrypto.randomBytes(65);
  assert.deepEqual(Buffer.from(unb64u(b64u(bytes))), bytes);
  assert.equal(b64u(bytes), bytes.toString('base64url'));
});

test('payload decrypts with the reference implementation (http_ece)', async () => {
  const r = receiver();
  const msg = JSON.stringify({ title: 'พรุ่งนี้ตีเทนนิส 18:00', body: 'Hatch Tennis Club Court 2' });
  const body = await encryptPayload(te.encode(msg), r.p256dh, r.auth);
  const out = ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: r.ecdh, authSecret: r.authBuf });
  assert.equal(out.toString('utf8'), msg);
});

test('byte-for-byte identical to http_ece with the same salt and server key', async () => {
  const r = receiver();
  const sender = nodeCrypto.createECDH('prime256v1');
  sender.generateKeys();
  const salt = nodeCrypto.randomBytes(16);
  const plain = Buffer.from('court-wang ✓ ทดสอบ');
  const ref = ece.encrypt(plain, {
    version: 'aes128gcm', dh: r.ecdh.getPublicKey(), privateKey: sender, salt, authSecret: r.authBuf, rs: 4096,
  });
  const mine = await encryptPayload(new Uint8Array(plain), r.p256dh, r.auth, {
    salt: new Uint8Array(salt), serverKeys: await serverKeysFrom(sender),
  });
  assert.equal(Buffer.from(mine).toString('hex'), ref.toString('hex'));
});

test('RFC 8291 appendix A test vector', async () => {
  // Keys and expected output from RFC 8291 §5 / Appendix A.
  const asPrivate = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
  const asPublic = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
  const uaPublic = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const authSecret = 'BTBZMqHH6r4Tts7J_aSIgg';
  const salt = 'DGv6ra1nlYgDCS1FRnbzlw';
  const expected = 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';
  const pub = unb64u(asPublic);
  const privateKey = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)), d: asPrivate,
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const body = await encryptPayload(te.encode('When I grow up, I want to be a watermelon'), uaPublic, authSecret, {
    salt: unb64u(salt), serverKeys: { privateKey, publicRaw: pub },
  });
  assert.equal(b64u(body), expected);
});

test('VAPID header is a valid ES256 JWT for the push origin', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const vapid = await importVapid(b64u(pubRaw), jwk.d);
  const header = await vapidHeader('https://web.push.apple.com/QGuQyavXutnMH-abc', vapid, 'mailto:me@example.com', 1_800_000_000);
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m, header);
  const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: 1_800_000_000 + 43200, sub: 'mailto:me@example.com' });
  assert.equal(m[4], b64u(pubRaw));
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, unb64u(m[3]), te.encode(`${m[1]}.${m[2]}`));
  assert.ok(ok, 'signature verifies');
});

test('sendPush posts an encrypted body with the right headers and flags dead subscriptions', async () => {
  const r = receiver();
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const vapid = await importVapid(b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))), jwk.d);
  const sub = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: r.p256dh, auth: r.auth } };
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response('', { status: 201 });
  };
  const res = await sendPush(sub, { title: 'x' }, { vapid, subject: 'mailto:a@b.c', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(seen.url, sub.endpoint);
  assert.equal(seen.init.headers['Content-Encoding'], 'aes128gcm');
  assert.match(seen.init.headers.Authorization, /^vapid t=/);
  assert.ok(Number(seen.init.headers.TTL) > 0);
  const plain = ece.decrypt(Buffer.from(seen.init.body), { version: 'aes128gcm', privateKey: r.ecdh, authSecret: r.authBuf });
  assert.deepEqual(JSON.parse(plain.toString()), { title: 'x' });

  const gone = await sendPush(sub, { title: 'x' }, { vapid, subject: 'mailto:a@b.c', fetchImpl: async () => new Response('', { status: 410 }) });
  assert.equal(gone.gone, true);
});
