import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  type JsonWebKey,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The sealing fixtures and the recipient side of sealed secrets, as a SAPL
 * PDP holds it: it opens the `ENC[...]` tokens of a secrets object with the
 * private key and restores every leaf to its scalar. It is written apart from
 * the client and shares no code with it, and it opens the tokens the Java
 * engine sealed, so tokens of the client that it opens are tokens a PDP reads.
 */
const FIXTURES = join(__dirname, '..', 'fixtures', 'sealing');

const MARKER_PREFIX = 'ENC[';
const MARKER_SUFFIX = ']';

const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** A JWK of the test key pair. The private key holds `d`. */
export interface TestKey {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly kid: string;
  readonly d?: string;
}

/** The public X25519 key the fixtures are sealed to, as `sapl bundle keygen-secrets` wrote it. */
export const RECIPIENT_PUBLIC_KEY: TestKey = JSON.parse(fixture('recipient.pub.jwk'));

/** The file of the private key, for the keyring of a PDP. */
export const RECIPIENT_PRIVATE_KEY_PATH = join(FIXTURES, 'recipient.jwk');

/** The private key that opens what is sealed to {@link RECIPIENT_PUBLIC_KEY}. */
export const RECIPIENT_PRIVATE_KEY: TestKey = JSON.parse(fixture('recipient.jwk'));

/** Secrets with a leaf of every scalar type, nested objects and arrays. */
export const CLEAR_SECRETS: Readonly<Record<string, unknown>> = JSON.parse(fixture('secrets.json'));

/** {@link CLEAR_SECRETS} sealed by `sapl secrets seal` of the Java engine. */
export const JAVA_SEALED_SECRETS: Readonly<Record<string, unknown>> = JSON.parse(
  fixture('secrets.java-sealed.json'),
);

/** The parts of a compact JWE, still encoded. */
interface Token {
  readonly header: string;
  readonly encryptedKey: string;
  readonly iv: string;
  readonly ciphertext: string;
  readonly tag: string;
}

function tokenOf(leaf: string): Token {
  const [header, encryptedKey, iv, ciphertext, tag, ...rest] = leaf
    .slice(MARKER_PREFIX.length, -MARKER_SUFFIX.length)
    .split('.');
  if (tag === undefined || rest.length > 0) {
    throw new Error('A sealed leaf does not hold a compact JWE of five parts.');
  }
  return { header, encryptedKey, iv, ciphertext, tag };
}

const bytesOf = (part: string): Buffer => Buffer.from(part, 'base64url');

const uint32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

/** Whether a leaf has the shape of a sealed value. */
export function isSealedLeaf(leaf: unknown): leaf is string {
  return typeof leaf === 'string' && leaf.startsWith(MARKER_PREFIX) && leaf.endsWith(MARKER_SUFFIX);
}

/** The protected header of a sealed leaf. */
export function headerOf(leaf: string): Record<string, unknown> {
  return JSON.parse(bytesOf(tokenOf(leaf).header).toString('utf8'));
}

/** The byte lengths of the encrypted key, the IV and the tag of a sealed leaf. */
export function partLengthsOf(leaf: string): { encryptedKey: number; iv: number; tag: number } {
  const token = tokenOf(leaf);
  return {
    encryptedKey: bytesOf(token.encryptedKey).length,
    iv: bytesOf(token.iv).length,
    tag: bytesOf(token.tag).length,
  };
}

/**
 * The key of a direct ECDH-ES agreement for A256GCM: one round of the Concat
 * KDF of RFC 7518 with SHA-256.
 */
function contentEncryptionKey(sharedSecret: Buffer, encryption: string): Buffer {
  const algorithmId = Buffer.from(encryption, 'ascii');
  return createHash('sha256')
    .update(uint32(1))
    .update(sharedSecret)
    .update(uint32(algorithmId.length))
    .update(algorithmId)
    .update(uint32(0))
    .update(uint32(0))
    .update(uint32(256))
    .digest();
}

/** The scalar a sealed leaf holds. */
function openedLeaf(leaf: string, privateKey: TestKey): unknown {
  const token = tokenOf(leaf);
  const header = headerOf(leaf);
  if (header.alg !== 'ECDH-ES' || header.enc !== 'A256GCM' || header.zip !== undefined) {
    throw new Error('A sealed leaf is not sealed with ECDH-ES and A256GCM without compression.');
  }
  if (header.kid !== privateKey.kid) {
    throw new Error('A sealed leaf names another key id than the key that opens it.');
  }
  const sharedSecret = diffieHellman({
    privateKey: createPrivateKey({ key: { ...privateKey }, format: 'jwk' }),
    publicKey: createPublicKey({ key: header.epk as JsonWebKey, format: 'jwk' }),
  });
  const decipher = createDecipheriv(
    'aes-256-gcm',
    contentEncryptionKey(sharedSecret, header.enc),
    bytesOf(token.iv),
  );
  decipher.setAAD(Buffer.from(token.header, 'ascii'));
  decipher.setAuthTag(bytesOf(token.tag));
  const plaintext = Buffer.concat([decipher.update(bytesOf(token.ciphertext)), decipher.final()]);
  const scalar: unknown = JSON.parse(plaintext.toString('utf8'));
  if (typeof scalar === 'object' && scalar !== null) {
    throw new Error('A sealed leaf holds an array or an object.');
  }
  return scalar;
}

/**
 * The secrets a PDP reads from sealed secrets: names and nesting as they are,
 * every leaf opened to its scalar.
 *
 * @throws Error if a leaf is not sealed, or cannot be opened with the key
 */
export function unsealed(value: unknown, privateKey: TestKey = RECIPIENT_PRIVATE_KEY): unknown {
  if (Array.isArray(value)) {
    return value.map((element) => unsealed(element, privateKey));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, member]) => [name, unsealed(member, privateKey)]),
    );
  }
  if (!isSealedLeaf(value)) {
    throw new Error('A leaf of the secrets is not sealed.');
  }
  return openedLeaf(value, privateKey);
}

/** Every leaf of a value, depth first. */
export function leavesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value.flatMap(leavesOf);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).flatMap(leavesOf);
  }
  return [value];
}
