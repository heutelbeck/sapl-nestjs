import {
  createCipheriv,
  createHash,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

const ALGORITHM = 'ECDH-ES';
const ENCRYPTION = 'A256GCM';
const CIPHER = 'aes-256-gcm';
const KEY_AGREEMENT = 'x25519';
const KEY_DERIVATION_HASH = 'sha256';

/** The bits of the content encryption key of A256GCM, which one digest of SHA-256 gives. */
const KEY_BITS = 256;

/** The bytes of the initialization vector of AES in GCM. */
const IV_BYTES = 12;

/** The recipient of sealed secrets: the public X25519 key of a PDP and the id its tokens name. */
export interface Recipient {
  readonly publicKey: KeyObject;
  readonly keyId: string;
}

/**
 * Seals a text to a recipient as a compact JWE (RFC 7516), as the Java engine
 * does: the key is agreed directly with ECDH-ES over X25519 (RFC 8037), the
 * content is encrypted with A256GCM, and the protected header names the key id
 * of the recipient. Every token is sealed under an ephemeral key of its own.
 * <p>
 * The cryptography is that of Node: the key agreement, the digest, the cipher
 * and the random bytes. What is written here is the form of the token and the
 * input of the key derivation.
 *
 * @param recipient the recipient, whose public key seals
 * @param plaintext the text to seal
 * @returns the compact JWE
 * @throws Error of Node if the key agreement or the encryption fails
 */
export function sealText(recipient: Recipient, plaintext: string): string {
  const ephemeral = generateKeyPairSync(KEY_AGREEMENT);
  const { kty, crv, x } = ephemeral.publicKey.export({ format: 'jwk' });
  const header = base64Url(
    Buffer.from(
      JSON.stringify({ alg: ALGORITHM, enc: ENCRYPTION, kid: recipient.keyId, epk: { kty, crv, x } }),
      'utf8',
    ),
  );
  const sharedSecret = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient.publicKey });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, contentEncryptionKey(sharedSecret), iv);
  cipher.setAAD(Buffer.from(header, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  // A direct key agreement has no encrypted key, so the second part is empty.
  return [header, '', base64Url(iv), base64Url(ciphertext), base64Url(cipher.getAuthTag())].join('.');
}

/**
 * The content encryption key of a direct key agreement: the Concat KDF of
 * RFC 7518, section 4.6.2, with SHA-256. A key of 256 bits is the digest of
 * its first round. The algorithm id is the encryption method. Neither party
 * adds information of its own.
 */
function contentEncryptionKey(sharedSecret: Buffer): Buffer {
  const algorithmId = Buffer.from(ENCRYPTION, 'ascii');
  return createHash(KEY_DERIVATION_HASH)
    .update(uint32(1))
    .update(sharedSecret)
    .update(uint32(algorithmId.length))
    .update(algorithmId)
    .update(uint32(0))
    .update(uint32(0))
    .update(uint32(KEY_BITS))
    .digest();
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64url');
}
