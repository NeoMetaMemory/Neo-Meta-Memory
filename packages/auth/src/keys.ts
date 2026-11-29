import { KeyPair, PrivateKey, PublicKey, SignatureAlgorithm } from '@biscuit-auth/biscuit-wasm';

// RFC 8032 requires a canonical compressed y-coordinate. The WASM parser accepts
// some noncanonical and small-order encodings; reject these before passing keys
// to it. The five canonical small-order y values (either sign bit) are from
// the published Ed25519 small-order point list:
// https://github.com/WordPress/WordPress/blob/master/wp-includes/sodium_compat/src/Core/Ed25519.php
const smallOrderY = new Set([
  '00'.repeat(32),
  '01' + '00'.repeat(31),
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ec' + 'ff'.repeat(30) + '7f',
]);
const fieldPrime = Buffer.from('7f' + 'ff'.repeat(30) + 'ed', 'hex');

export function publicKey(value: string): PublicKey {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid Ed25519 public key');
  const bytes = Buffer.from(value, 'hex');
  const y = Buffer.from(bytes);
  y[31] = y[31]! & 0x7f;
  if (smallOrderY.has(y.toString('hex')) || y.reverse().compare(fieldPrime) >= 0) {
    throw new Error('Invalid Ed25519 public key');
  }
  return PublicKey.fromBytes(bytes, SignatureAlgorithm.Ed25519);
}

export function normalizePublicKey(value: string): string {
  const normalized = value.toLowerCase();
  const key = publicKey(normalized);
  try {
    const bytes = new Uint8Array(32);
    key.toBytes(bytes);
    if (Buffer.from(bytes).toString('hex') !== normalized) throw new Error('Invalid Ed25519 public key');
    return normalized;
  } finally { key.free(); }
}

export function privateKey(value: string): PrivateKey {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid Ed25519 private key');
  return PrivateKey.fromBytes(Buffer.from(value, 'hex'), SignatureAlgorithm.Ed25519);
}

export function generateIssuerKey(): { publicKey: string; privateKey: string } {
  const pair = new KeyPair(SignatureAlgorithm.Ed25519);
  const pub = pair.getPublicKey();
  const secret = pair.getPrivateKey();
  try {
    const publicBytes = new Uint8Array(32);
    const privateBytes = new Uint8Array(32);
    pub.toBytes(publicBytes);
    secret.toBytes(privateBytes);
    return { publicKey: Buffer.from(publicBytes).toString('hex'), privateKey: Buffer.from(privateBytes).toString('hex') };
  } finally { pub.free(); secret.free(); pair.free(); }
}
