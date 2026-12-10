#!/usr/bin/env node
// Create (once) the VAPID key pair and the app token, kept in worker/.keys.json (git-ignored).
// Re-running reuses the same keys: changing them would silently break existing push subscriptions.
//   node scripts/gen-keys.mjs            → prints the values
//   node scripts/gen-keys.mjs --secrets  → writes worker/.secrets.json for `wrangler secret bulk`
//   node scripts/gen-keys.mjs --setup-code https://court-wang.you.workers.dev
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto as crypto } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keysPath = join(root, 'worker', '.keys.json');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

async function makeKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return {
    VAPID_PUBLIC_KEY: b64u(pub),
    VAPID_PRIVATE_KEY: jwk.d,
    APP_TOKEN: b64u(crypto.getRandomValues(new Uint8Array(24))),
  };
}

let keys;
if (existsSync(keysPath)) {
  keys = JSON.parse(readFileSync(keysPath, 'utf8'));
} else {
  keys = await makeKeys();
  writeFileSync(keysPath, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
}

const arg = process.argv[2];
if (arg === '--secrets') {
  writeFileSync(join(root, 'worker', '.secrets.json'), JSON.stringify(keys), { mode: 0o600 });
  console.log('worker/.secrets.json written (delete it after `wrangler secret bulk`)');
} else if (arg === '--setup-code') {
  const workerUrl = String(process.argv[3] || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(workerUrl)) {
    console.error('usage: node scripts/gen-keys.mjs --setup-code https://<worker>.workers.dev');
    process.exit(1);
  }
  console.log(Buffer.from(JSON.stringify({ w: workerUrl, t: keys.APP_TOKEN })).toString('base64url'));
} else {
  console.log(JSON.stringify({ VAPID_PUBLIC_KEY: keys.VAPID_PUBLIC_KEY, APP_TOKEN: keys.APP_TOKEN }, null, 2));
  console.log(`(private key saved in ${keysPath} — never commit it)`);
}
