import { createPublicKey, type KeyObject } from 'node:crypto';
import { format } from 'node:util';
import type { AuthorizationSubscription, MultiAuthorizationSubscription } from '../../types';
import { SaplCodecError } from '../codec/SaplCodecError';
import { textOf } from '../codec/SaplNumbers';
import { MAX_VALUE_DEPTH, isPlainObject, setMember } from '../codec/WireValues';
import { sealText, type Recipient } from './SecretSealing';

export const ERROR_CANNOT_SEAL = 'Cannot seal a secret.';
export const ERROR_KEY_NOT_A_JWK = 'The key that seals the secrets of subscriptions must be a JWK object.';
export const ERROR_KEY_NOT_X25519 = 'The key that seals the secrets of subscriptions must be an X25519 key.';
export const ERROR_KEY_UNUSABLE =
  'The key that seals the secrets of subscriptions holds no usable X25519 public key.';
export const ERROR_KEY_WITHOUT_ID =
  'The key that seals the secrets of subscriptions must name a key id, so the PDP finds its private key.';
export const ERROR_NO_SEALING_KEY =
  'The client has no sealing key. Configure secretsSealingKey with the public key of the PDP, or set usePlaintextSubscriptionSecrets to send secrets unchanged.';
export const ERROR_SEALING_WITH_PLAINTEXT =
  'The client cannot use secretsSealingKey and usePlaintextSubscriptionSecrets together. Choose one option.';
export const ERROR_SECRETS_NOT_SEALABLE =
  'The secrets of the subscription cannot be sealed, so it is not sent: %s';
export const ERROR_UNSEALABLE_VALUE = 'Refusing to seal a value of the kind %s in a secrets object.';

export const WARN_PLAINTEXT_SECRETS_WITH_TLS =
  'The client sends subscription secrets unchanged because usePlaintextSubscriptionSecrets is set. TLS protects them in transit, but a proxy or load balancer that terminates TLS can read and log them. Configure secretsSealingKey with the public key of the PDP to seal them.';
export const WARN_PLAINTEXT_SECRETS_WITHOUT_TLS =
  'The client sends subscription secrets unchanged because usePlaintextSubscriptionSecrets is set. Without TLS everyone on the network path can read them. Configure secretsSealingKey with the public key of the PDP to seal them.';

const KEY_TYPE = 'OKP';
const CURVE = 'X25519';

const MARKER_PREFIX = 'ENC[';
const MARKER_SUFFIX = ']';

/** The depth of the secrets object of a subscription, as the wire formats count it. */
const SECRETS_DEPTH = 1;

/**
 * The public X25519 key of a PDP as a JWK (RFC 8037) that names its key id,
 * as `sapl bundle keygen-secrets` writes it to `<prefix>.pub.jwk`. A private
 * part of the key is ignored.
 */
export interface SealingKey {
  /** The key type, `OKP`. */
  readonly kty: string;
  /** The curve, `X25519`. */
  readonly crv: string;
  /** The public key, base64url. */
  readonly x: string;
  /** The key id, by which the PDP finds its private key. */
  readonly kid: string;
}

/**
 * Why the secrets of a subscription could not be sealed. The subscription was
 * not sent. The message states the reason and never the secrets.
 */
export class SecretSealingError extends Error {
  constructor(reason: string, cause?: unknown) {
    super(format(ERROR_SECRETS_NOT_SEALABLE, reason), { cause });
    this.name = 'SecretSealingError';
  }
}

/** A value in the secrets that has no sealed form. */
class UnsealableValue extends Error {
  constructor(kind: string) {
    super(format(ERROR_UNSEALABLE_VALUE, kind));
  }
}

/**
 * Seals the secrets of subscriptions to the public key of the PDP before a
 * client sends them, so only the PDP can read them. Names and nesting stay,
 * and every scalar leaf becomes an `ENC[...]` token that holds the JSON of the
 * leaf, so the PDP restores a number, a boolean or null to its type.
 * <p>
 * The values are not looked into. A text that has the shape of a sealed value
 * is a text like any other and is sealed. Without a key, secrets are refused
 * unless the client uses plaintext mode.
 */
export class SubscriptionSealing {
  private constructor(
    private readonly recipient: Recipient | undefined,
    private readonly usePlaintextSubscriptionSecrets: boolean,
  ) {}

  /**
   * Seals to the public part of the key or sends all secrets unchanged in
   * plaintext mode. Without either option, subscriptions with secrets fail.
   *
   * @param key the X25519 key of the PDP with a key id, or undefined
   * @param usePlaintextSubscriptionSecrets whether to send secrets unchanged
   * @returns the sealing
   * @throws Error if a key and plaintext mode are both configured or the key is invalid
   */
  static to(key: SealingKey | undefined, usePlaintextSubscriptionSecrets = false): SubscriptionSealing {
    if (key !== undefined && usePlaintextSubscriptionSecrets) {
      throw new Error(ERROR_SEALING_WITH_PLAINTEXT);
    }
    return new SubscriptionSealing(
      key === undefined ? undefined : recipientOf(key),
      usePlaintextSubscriptionSecrets,
    );
  }

  /**
   * The warning logged once when a client is built in plaintext mode.
   *
   * @param protectedByTls whether the connection to the PDP has TLS
   * @returns the warning, or undefined if secrets are sealed or refused
   */
  plaintextSecretsWarning(protectedByTls: boolean): string | undefined {
    if (!this.usePlaintextSubscriptionSecrets) {
      return undefined;
    }
    if (protectedByTls) {
      return WARN_PLAINTEXT_SECRETS_WITH_TLS;
    }
    return WARN_PLAINTEXT_SECRETS_WITHOUT_TLS;
  }

  /**
   * Seals the secrets of a subscription. Called before the request is built,
   * so secrets that cannot be sealed fail the call itself and never reach a
   * connection or its retries.
   *
   * @param subscription the subscription
   * @returns the subscription with sealed secrets, or the subscription itself
   * if it holds no secrets or the client uses plaintext mode
   * @throws SecretSealingError if sealing fails or the subscription holds
   * secrets and neither option is configured
   */
  seal(subscription: AuthorizationSubscription): AuthorizationSubscription {
    const secrets = subscription.secrets;
    if (secrets === undefined || secrets === null) {
      return subscription;
    }
    if (this.recipient === undefined) {
      if (this.usePlaintextSubscriptionSecrets || isEmptyObject(secrets)) {
        return subscription;
      }
      throw new SecretSealingError(ERROR_NO_SEALING_KEY);
    }
    try {
      if (!isPlainObject(secrets)) {
        throw new SaplCodecError('secrets not an object');
      }
      if (isEmptyObject(secrets)) {
        return subscription;
      }
      return { ...subscription, secrets: sealedMembers(this.recipient, secrets, SECRETS_DEPTH) };
    } catch (error) {
      throw new SecretSealingError(reasonOf(error), error);
    }
  }

  /**
   * Seals the secrets of every subscription of a multi-subscription.
   *
   * @param subscriptions the multi-subscription
   * @returns the multi-subscription with sealed secrets, or the
   * multi-subscription itself in plaintext mode
   * @throws SecretSealingError if sealing fails or a subscription holds
   * secrets and neither option is configured
   */
  sealAll(subscriptions: MultiAuthorizationSubscription): MultiAuthorizationSubscription {
    if (this.usePlaintextSubscriptionSecrets) {
      return subscriptions;
    }
    const sealed: Record<string, AuthorizationSubscription> = {};
    for (const [id, subscription] of Object.entries(subscriptions.subscriptions)) {
      setMember(sealed, id, this.seal(subscription));
    }
    return { ...subscriptions, subscriptions: sealed };
  }
}

function isEmptyObject(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function recipientOf(key: unknown): Recipient {
  if (!isPlainObject(key)) {
    throw new Error(ERROR_KEY_NOT_A_JWK);
  }
  if (key.kty !== KEY_TYPE || key.crv !== CURVE) {
    throw new Error(ERROR_KEY_NOT_X25519);
  }
  if (typeof key.kid !== 'string' || key.kid.trim() === '') {
    throw new Error(ERROR_KEY_WITHOUT_ID);
  }
  return { publicKey: publicKeyOf(key.x), keyId: key.kid };
}

/** The public key alone, so a private part of the JWK is never read. */
function publicKeyOf(x: unknown): KeyObject {
  if (typeof x !== 'string') {
    throw new Error(ERROR_KEY_UNUSABLE);
  }
  try {
    return createPublicKey({ key: { kty: KEY_TYPE, crv: CURVE, x }, format: 'jwk' });
  } catch (error) {
    throw new Error(ERROR_KEY_UNUSABLE, { cause: error });
  }
}

/**
 * The reason of a failure in words that are fixed. A failure of the
 * cryptography is not repeated in the message.
 */
function reasonOf(error: unknown): string {
  return error instanceof UnsealableValue || error instanceof SaplCodecError
    ? error.message
    : ERROR_CANNOT_SEAL;
}

/**
 * The value with every scalar leaf sealed. `depth` is the depth of an array
 * or object that the value may be.
 *
 * @throws UnsealableValue if a leaf is undefined, an error or no JSON value
 * @throws SaplCodecError if a number is not finite or beyond the value model,
 * or the value is nested deeper than the wire formats allow
 */
function sealedValue(recipient: Recipient, value: unknown, depth: number): unknown {
  switch (typeof value) {
    case 'string':
      return sealedLeaf(recipient, JSON.stringify(value));
    case 'number':
    case 'bigint':
      return sealedLeaf(recipient, textOf(value));
    case 'boolean':
      return sealedLeaf(recipient, String(value));
    case 'object':
      return sealedReference(recipient, value, depth);
    default:
      throw new UnsealableValue(typeof value);
  }
}

function sealedReference(recipient: Recipient, value: object | null, depth: number): unknown {
  if (value === null) {
    return sealedLeaf(recipient, 'null');
  }
  if (value instanceof Error) {
    throw new UnsealableValue('error');
  }
  if (depth > MAX_VALUE_DEPTH) {
    throw new SaplCodecError('too deep');
  }
  if (Array.isArray(value)) {
    return value.map((element) => sealedValue(recipient, element, depth + 1));
  }
  return sealedMembers(recipient, value, depth);
}

/** The object at `depth` with the leaves of every member sealed. */
function sealedMembers(recipient: Recipient, object: object, depth: number): Record<string, unknown> {
  const sealed: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(object)) {
    setMember(sealed, name, sealedValue(recipient, member, depth + 1));
  }
  return sealed;
}

/** The token of a leaf, which holds the leaf as JSON. */
function sealedLeaf(recipient: Recipient, json: string): string {
  return MARKER_PREFIX + sealText(recipient, json) + MARKER_SUFFIX;
}
