import { isUtf8 } from 'node:buffer';
import { SaplCodecError } from './SaplCodecError';

/** The deepest nesting of arrays and objects in a value, in every wire format. */
export const MAX_VALUE_DEPTH = 500;

const PROTOTYPE_KEY = '__proto__';

const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/**
 * Whether the bytes are strict UTF-8 (RFC 3629): no overlong forms, no encoded
 * surrogates, nothing beyond U+10FFFF, no truncated or stray continuation
 * bytes. Decoding alone replaces malformed input silently.
 */
export function isValidUtf8(bytes: Uint8Array): boolean {
  return isUtf8(bytes);
}

export function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Decodes bytes that were validated before. A byte order mark stays in the text. */
export function decodeUtf8(bytes: Buffer, start: number, end: number): string {
  return bytes.toString('utf8', start, end);
}

/**
 * The UTF-8 bytes of a text.
 *
 * @throws SaplCodecError if the text holds an unpaired surrogate, which
 * JavaScript strings may and UTF-8 may not
 */
export function encodeUtf8(text: string): Buffer {
  if (UNPAIRED_SURROGATE.test(text)) {
    throw new SaplCodecError('unpaired surrogate');
  }
  return Buffer.from(text, 'utf8');
}

/** Whether a value is an object with members: neither null nor an array. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Sets a member that was read from a payload. A key that names the prototype
 * becomes a member of its own, as `JSON.parse` makes it, and never changes the
 * prototype of the object.
 */
export function setMember<T>(object: Record<string, T>, key: string, value: T): void {
  if (key === PROTOTYPE_KEY) {
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    object[key] = value;
  }
}
