// Makes a VAPID key pair for Web Push. Run once:  npm run vapid
// The public key goes in wrangler.jsonc "vars" as VAPID_PUBLIC_KEY (browsers need it).
// The private key is a secret:  npx wrangler secret put VAPID_PRIVATE_KEY
// With --env it prints the two lines for a .dev.vars file instead.
import { b64url } from '../src/push.js';

const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKey = b64url.encode(await crypto.subtle.exportKey('raw', keys.publicKey));
const { d: privateKey } = await crypto.subtle.exportKey('jwk', keys.privateKey);

if (process.argv.includes('--env')) {
  console.log(`VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}`);
} else {
  console.log(`Public key (wrangler.jsonc vars, VAPID_PUBLIC_KEY):\n  ${publicKey}\n`);
  console.log(`Private key (secret: npx wrangler secret put VAPID_PRIVATE_KEY, then paste):\n  ${privateKey}\n`);
  console.log("Keep the private key out of git. If you change the keys, everyone's notifications stop until they turn them on again.");
}
