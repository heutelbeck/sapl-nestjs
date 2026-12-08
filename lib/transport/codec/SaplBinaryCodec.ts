import {
  DECISION_BY_INT,
  INT_BY_DECISION,
  type AuthorizationDecision,
  type AuthorizationSubscription,
  type Decision,
  type IdentifiableAuthorizationDecision,
  type MultiAuthorizationDecision,
  type MultiAuthorizationSubscription,
} from '../../types';
import { SaplCodecError } from './SaplCodecError';
import { decimalOf, MAX_SCALE, numberOf } from './SaplNumbers';
import {
  decodeUtf8,
  encodeUtf8,
  isContinuationByte,
  isPlainObject,
  isValidUtf8,
  MAX_VALUE_DEPTH,
  setMember,
} from './WireValues';

/** The data MIME type of an RSocket connection whose payloads are in the SAPL binary format. */
export const SAPL_BINARY_MIME_TYPE = 'application/vnd.sapl.binary';

/** The first byte of every payload: the version of the format. */
const LEAD_BYTE = 0x00;

/**
 * The bit that marks a verdict byte as a plain decision: the verdict alone,
 * without obligations, advice and resource. Nothing of the decision follows.
 */
const PLAIN = 0x80;

const TAG_UNDEFINED = 0x00;
const TAG_NULL = 0x01;
const TAG_FALSE = 0x02;
const TAG_TRUE = 0x03;
/** A whole number within 64 bits, as a zigzag varint. */
const TAG_INTEGER = 0x04;
/** The unscaled value within 64 bits and the scale, both as zigzag varints. */
const TAG_DECIMAL = 0x05;
/** The scale as a zigzag varint, then the unscaled value as a length and big-endian two's complement bytes. */
const TAG_BIG_DECIMAL = 0x06;
const TAG_ERROR = 0x07;
const TAG_TEXT = 0x08;
const TAG_ARRAY = 0x09;
const TAG_OBJECT = 0x0a;
/** A text of up to 31 bytes, its length in the low five bits. */
const TAG_SHORT_TEXT = 0x20;
/** An array of up to 31 elements, their number in the low five bits. */
const TAG_SHORT_ARRAY = 0x40;
/** An object of up to 31 entries, their number in the low five bits. */
const TAG_SHORT_OBJECT = 0x60;
const TAG_SHORT_OBJECT_LAST = 0x7f;
/** A whole number from 0 to 127, in the low seven bits. */
const TAG_SMALL_INTEGER = 0x80;
/** The longest text, array or object whose length is held in its tag. */
const MAX_SHORT_LENGTH = 31;

/** The most bytes of the unscaled value of a big decimal: enough for 1000 decimal digits. */
const MAX_BIG_DECIMAL_BYTES = 418;

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

/**
 * The SAPL binary format, version 1: a compact encoding of the wire objects
 * of the RSocket API, selected by the data MIME type
 * {@link SAPL_BINARY_MIME_TYPE} of the connection. The format is specified in
 * the SAPL documentation under "SAPL Binary Format".
 * <p>
 * A payload starts with the lead byte `0x00`, the version of the format, then
 * all its texts in one region, which is checked to be UTF-8 once, then the
 * structure: one tag byte per value, with short texts, arrays, objects and
 * small integers in the tag itself, and numbers in binary.
 * <p>
 * A reader refuses every payload that is cut off, holds anything after its
 * end, names more elements than its bytes can hold, or nests arrays and
 * objects deeper than 500. Every refusal is a {@link SaplCodecError}.
 * <p>
 * The values of the application are JSON values. `undefined` is the undefined
 * value of SAPL and an `Error` is an error value, of which only the message
 * crosses the wire.
 */
export class SaplBinaryCodec {
  /**
   * Writes a subscription: the four parts, an undefined environment included,
   * and the secrets.
   */
  encodeSubscription(subscription: AuthorizationSubscription): Buffer {
    const writer = new BinaryWriter();
    writer.subscription(subscription);
    return writer.toBytes();
  }

  encodeMultiSubscription(subscription: MultiAuthorizationSubscription): Buffer {
    const entries = Object.entries(subscription.subscriptions);
    const writer = new BinaryWriter();
    writer.count(entries.length);
    for (const [id, entry] of entries) {
      writer.text(id);
      writer.subscription(entry);
    }
    return writer.toBytes();
  }

  /**
   * Writes a decision. A decision without obligations, advice and resource is
   * its plain verdict byte, and the empty payload if it is indeterminate.
   */
  encodeDecision(decision: AuthorizationDecision): Buffer {
    if (isPlain(decision)) {
      const verdict = INT_BY_DECISION[decision.decision];
      return verdict === 0 ? Buffer.alloc(0) : Buffer.from([PLAIN | verdict]);
    }
    const writer = new BinaryWriter();
    writer.decision(decision);
    return writer.toBytes();
  }

  encodeIdentifiableDecision(decision: IdentifiableAuthorizationDecision): Buffer {
    const writer = new BinaryWriter();
    writer.text(decision.subscriptionId);
    writer.decision(decision.decision);
    return writer.toBytes();
  }

  encodeMultiDecision(decision: MultiAuthorizationDecision): Buffer {
    const entries = Object.entries(decision.decisions);
    const writer = new BinaryWriter();
    writer.count(entries.length);
    for (const [id, entry] of entries) {
      writer.text(id);
      writer.decision(entry);
    }
    return writer.toBytes();
  }

  decodeSubscription(payload: Buffer): Required<AuthorizationSubscription> {
    const reader = new BinaryReader(payload);
    const subscription = reader.subscription();
    reader.end();
    return subscription;
  }

  /**
   * Reads a multi-subscription with at most `maxSubscriptions` subscriptions.
   * Too many subscriptions are refused before any is read.
   */
  decodeMultiSubscription(payload: Buffer, maxSubscriptions: number): MultiAuthorizationSubscription {
    const reader = new BinaryReader(payload);
    const count = reader.length();
    if (count > maxSubscriptions) {
      throw new SaplCodecError('too many subscriptions');
    }
    const subscriptions: Record<string, AuthorizationSubscription> = {};
    for (let index = 0; index < count; index++) {
      const id = reader.text();
      const subscription = reader.subscription();
      if (id.trim().length === 0) {
        throw new SaplCodecError('blank id');
      }
      if (Object.hasOwn(subscriptions, id)) {
        throw new SaplCodecError('duplicate id');
      }
      setMember(subscriptions, id, subscription);
    }
    reader.end();
    return { subscriptions };
  }

  /**
   * Reads a decision. A verdict the format does not know is indeterminate, so
   * that a newer node cannot make an older client grant access.
   */
  decodeDecision(payload: Buffer): AuthorizationDecision {
    if (payload.length === 0) {
      return { decision: 'INDETERMINATE' };
    }
    if ((payload[0] & PLAIN) !== 0) {
      if (payload.length !== 1) {
        throw new SaplCodecError('malformed');
      }
      return plainDecision(payload[0]);
    }
    const reader = new BinaryReader(payload);
    const decision = reader.longDecision();
    reader.end();
    return decision;
  }

  decodeIdentifiableDecision(payload: Buffer): IdentifiableAuthorizationDecision {
    const reader = new BinaryReader(payload);
    const subscriptionId = reader.text();
    const decision = reader.decision();
    reader.end();
    return { subscriptionId, decision };
  }

  decodeMultiDecision(payload: Buffer): MultiAuthorizationDecision {
    const reader = new BinaryReader(payload);
    const count = reader.length();
    const decisions: Record<string, AuthorizationDecision> = {};
    for (let index = 0; index < count; index++) {
      const id = reader.text();
      const decision = reader.decision();
      if (Object.hasOwn(decisions, id)) {
        throw new SaplCodecError('duplicate id');
      }
      setMember(decisions, id, decision);
    }
    reader.end();
    return { decisions };
  }
}

/** The decision a plain verdict byte stands for. A verdict the format does not know is indeterminate. */
function plainDecision(verdictByte: number): AuthorizationDecision {
  return { decision: verdictOf(verdictByte & ~PLAIN) };
}

function verdictOf(verdict: number): Decision {
  return DECISION_BY_INT[verdict] ?? 'INDETERMINATE';
}

/** Whether a decision is its verdict alone: no obligations, no advice and no resource. */
function isPlain(decision: AuthorizationDecision): boolean {
  return (
    (decision.obligations ?? []).length === 0 &&
    (decision.advice ?? []).length === 0 &&
    decision.resource === undefined
  );
}

/**
 * Reads the wire objects of one payload: the lead byte, the text region, which
 * is checked to be UTF-8 once, and the structure behind it.
 */
class BinaryReader {
  private readonly regionEnd: number;
  private position = 0;
  private regionPosition: number;

  /** A reader at the start of the structure, behind the lead byte and the text region. */
  constructor(private readonly payload: Buffer) {
    if (this.nextByte() !== LEAD_BYTE) {
      throw new SaplCodecError('malformed');
    }
    const regionLength = this.length();
    if (
      regionLength > payload.length - this.position ||
      !isValidUtf8(payload.subarray(this.position, this.position + regionLength))
    ) {
      throw new SaplCodecError('malformed');
    }
    this.regionPosition = this.position;
    this.regionEnd = this.position + regionLength;
    this.position = this.regionEnd;
  }

  /** A subscription: subject, action, resource, environment, and the secrets, which must be an object. */
  subscription(): Required<AuthorizationSubscription> {
    const subject = this.value(0);
    const action = this.value(0);
    const resource = this.value(0);
    const environment = this.value(0);
    return { subject, action, resource, environment, secrets: this.secrets() };
  }

  /** A decision under an id: its plain verdict byte, or its long form. */
  decision(): AuthorizationDecision {
    if (this.position < this.payload.length && (this.payload[this.position] & PLAIN) !== 0) {
      return plainDecision(this.nextByte());
    }
    return this.longDecision();
  }

  /** The long form of a decision: the verdict, the obligations, the advice and the resource. */
  longDecision(): AuthorizationDecision {
    const verdict = this.nextByte();
    if ((verdict & PLAIN) !== 0) {
      throw new SaplCodecError('malformed');
    }
    const decision: AuthorizationDecision = { decision: verdictOf(verdict) };
    const obligations = this.values();
    const advice = this.values();
    const resource = this.value(0);
    if (obligations.length > 0) {
      decision.obligations = obligations;
    }
    if (advice.length > 0) {
      decision.advice = advice;
    }
    if (resource !== undefined) {
      decision.resource = resource;
    }
    return decision;
  }

  /** A text that carries no tag, such as a key or an id: its length, its characters in the region. */
  text(): string {
    return this.regionText(this.length());
  }

  /** A length or a count. Anything beyond the bytes of a payload is beyond any payload. */
  length(): number {
    const length = this.varint();
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SaplCodecError('malformed');
    }
    return Number(length);
  }

  /** Nothing may follow the structure, and every text of the region must have been named. */
  end(): void {
    if (this.position !== this.payload.length || this.regionPosition !== this.regionEnd) {
      throw new SaplCodecError('malformed');
    }
  }

  /** One value inside `enclosing` arrays and objects. */
  private value(enclosing: number): unknown {
    const tag = this.nextByte();
    if (tag >= TAG_SMALL_INTEGER) {
      return tag - TAG_SMALL_INTEGER;
    }
    if (tag >= TAG_SHORT_OBJECT) {
      return this.object(tag - TAG_SHORT_OBJECT, enclosing);
    }
    if (tag >= TAG_SHORT_ARRAY) {
      return this.array(tag - TAG_SHORT_ARRAY, enclosing);
    }
    if (tag >= TAG_SHORT_TEXT) {
      return this.regionText(tag - TAG_SHORT_TEXT);
    }
    switch (tag) {
      case TAG_UNDEFINED:
        return undefined;
      case TAG_NULL:
        return null;
      case TAG_FALSE:
        return false;
      case TAG_TRUE:
        return true;
      case TAG_INTEGER:
        return Number(this.signed());
      case TAG_DECIMAL: {
        const unscaled = this.signed();
        return decimal(unscaled, this.signed());
      }
      case TAG_BIG_DECIMAL:
        return this.bigDecimal();
      case TAG_ERROR:
        return new Error(this.text());
      case TAG_TEXT:
        return this.text();
      case TAG_ARRAY:
        return this.array(this.length(), enclosing);
      case TAG_OBJECT:
        return this.object(this.length(), enclosing);
      default:
        throw new SaplCodecError('malformed');
    }
  }

  private nextByte(): number {
    if (this.position >= this.payload.length) {
      throw new SaplCodecError('malformed');
    }
    return this.payload[this.position++];
  }

  /**
   * An unsigned varint: seven bits per byte, the least significant first, at
   * most ten bytes, of which the tenth may hold the 64th bit only.
   */
  private varint(): bigint {
    const first = this.nextByte();
    if (first < 0x80) {
      return BigInt(first);
    }
    let number = BigInt(first & 0x7f);
    for (let shift = 7n; shift < 64n; shift += 7n) {
      const next = this.nextByte();
      if (shift === 63n && next > 1) {
        throw new SaplCodecError('malformed');
      }
      number |= BigInt(next & 0x7f) << shift;
      if (next < 0x80) {
        return number;
      }
    }
    throw new SaplCodecError('malformed');
  }

  /** A signed number as a zigzag varint. */
  private signed(): bigint {
    const zigzag = this.varint();
    return (zigzag >> 1n) ^ -(zigzag & 1n);
  }

  /** The next `length` bytes of the region, which must end at a character boundary. */
  private regionText(length: number): string {
    const start = this.regionPosition;
    if (length > this.regionEnd - start) {
      throw new SaplCodecError('malformed');
    }
    const stop = start + length;
    // The region is UTF-8 as a whole, so a text ends at a boundary unless the next
    // byte continues a character. It starts at one, as the text before it ended at one.
    if (stop < this.regionEnd && isContinuationByte(this.payload[stop])) {
      throw new SaplCodecError('malformed');
    }
    this.regionPosition = stop;
    return decodeUtf8(this.payload, start, stop);
  }

  /** The secrets of a subscription, which must be an object. */
  private secrets(): unknown {
    if (this.position >= this.payload.length) {
      throw new SaplCodecError('malformed');
    }
    const tag = this.payload[this.position];
    if (tag === TAG_OBJECT || (tag >= TAG_SHORT_OBJECT && tag <= TAG_SHORT_OBJECT_LAST)) {
      return this.value(0);
    }
    throw new SaplCodecError('secrets not an object');
  }

  /** The obligations or the advice of a decision. Their list does not count as nesting. */
  private values(): unknown[] {
    const count = this.length();
    this.checkCount(count);
    const values: unknown[] = [];
    for (let index = 0; index < count; index++) {
      values.push(this.value(0));
    }
    return values;
  }

  private bigDecimal(): number {
    const scale = this.signed();
    const length = this.length();
    if (length === 0 || length > MAX_BIG_DECIMAL_BYTES) {
      throw new SaplCodecError('invalid number');
    }
    if (length > this.payload.length - this.position) {
      throw new SaplCodecError('malformed');
    }
    const bytes = this.payload.subarray(this.position, this.position + length);
    this.position += length;
    return decimal(BigInt.asIntN(8 * length, BigInt(`0x${bytes.toString('hex')}`)), scale);
  }

  private array(count: number, enclosing: number): unknown[] {
    this.open(count, enclosing);
    const elements: unknown[] = [];
    for (let index = 0; index < count; index++) {
      elements.push(this.value(enclosing + 1));
    }
    return elements;
  }

  /** An object. One with fewer members than entries was given a key twice. */
  private object(count: number, enclosing: number): Record<string, unknown> {
    this.open(count, enclosing);
    const object: Record<string, unknown> = {};
    let memberTwice = false;
    for (let index = 0; index < count; index++) {
      const key = this.text();
      memberTwice ||= Object.hasOwn(object, key);
      setMember(object, key, this.value(enclosing + 1));
    }
    if (memberTwice) {
      throw new SaplCodecError('member twice');
    }
    return object;
  }

  /** Checks an array or object of `count` elements or entries inside `enclosing` arrays and objects. */
  private open(count: number, enclosing: number): void {
    if (enclosing >= MAX_VALUE_DEPTH) {
      throw new SaplCodecError('too deep');
    }
    this.checkCount(count);
  }

  /**
   * Every element takes at least one byte, so a larger count cannot be true.
   * Checking it here keeps a lying count from being looped over.
   */
  private checkCount(count: number): void {
    if (count > this.payload.length - this.position) {
      throw new SaplCodecError('malformed');
    }
  }
}

/** A number from its unscaled value and scale, refused if the scale is beyond the limits. */
function decimal(unscaled: bigint, scale: bigint): number {
  if (scale > BigInt(MAX_SCALE) || scale < BigInt(-MAX_SCALE)) {
    throw new SaplCodecError('invalid number');
  }
  return numberOf({ unscaled, scale: Number(scale) });
}

/**
 * Writes the wire objects of one payload: the structure and the texts apart,
 * joined behind the lead byte at the end. Arrays and objects nested deeper
 * than 500 are refused.
 */
class BinaryWriter {
  private readonly structure: number[] = [];
  private readonly region: Buffer[] = [];
  private regionLength = 0;

  /** The payload: the lead byte, the length of the text region, the region, the structure. */
  toBytes(): Buffer {
    const head: number[] = [LEAD_BYTE];
    pushVarint(head, BigInt(this.regionLength));
    return Buffer.concat([Buffer.from(head), ...this.region, Buffer.from(this.structure)]);
  }

  /** A subscription: the four parts, an undefined environment included, and the secrets. */
  subscription(subscription: AuthorizationSubscription): void {
    const secrets = subscription.secrets ?? {};
    if (subscription.secrets === null || !isPlainObject(secrets)) {
      throw new SaplCodecError('secrets not an object');
    }
    this.value(subscription.subject, 0);
    this.value(subscription.action, 0);
    this.value(subscription.resource, 0);
    this.value(subscription.environment, 0);
    this.object(secrets, 0);
  }

  /** A decision: its plain verdict byte, or the verdict, the obligations, the advice and the resource. */
  decision(decision: AuthorizationDecision): void {
    const verdict = INT_BY_DECISION[decision.decision];
    if (isPlain(decision)) {
      this.structure.push(PLAIN | verdict);
      return;
    }
    this.structure.push(verdict);
    for (const values of [decision.obligations ?? [], decision.advice ?? []]) {
      this.count(values.length);
      for (const value of values) {
        this.value(value, 0);
      }
    }
    this.value(decision.resource, 0);
  }

  /** A text that carries no tag, such as a key or an id: its length, its characters to the region. */
  text(text: string): void {
    this.count(this.regionText(text));
  }

  /** A count or a length. */
  count(count: number): void {
    pushVarint(this.structure, BigInt(count));
  }

  /** A value inside `enclosing` arrays and objects. */
  private value(value: unknown, enclosing: number): void {
    switch (typeof value) {
      case 'undefined':
        this.structure.push(TAG_UNDEFINED);
        return;
      case 'boolean':
        this.structure.push(value ? TAG_TRUE : TAG_FALSE);
        return;
      case 'number':
      case 'bigint':
        this.number(value);
        return;
      case 'string':
        this.head(TAG_SHORT_TEXT, TAG_TEXT, this.regionText(value));
        return;
      case 'object':
        this.reference(value, enclosing);
        return;
      default:
        throw new SaplCodecError('no wire form');
    }
  }

  private reference(value: object | null, enclosing: number): void {
    if (value === null) {
      this.structure.push(TAG_NULL);
    } else if (value instanceof Error) {
      this.structure.push(TAG_ERROR);
      this.text(value.message);
    } else if (Array.isArray(value)) {
      this.array(value, enclosing);
    } else {
      this.object(value, enclosing);
    }
  }

  private array(array: unknown[], enclosing: number): void {
    checkDepth(enclosing);
    this.head(TAG_SHORT_ARRAY, TAG_ARRAY, array.length);
    for (const element of array) {
      this.value(element, enclosing + 1);
    }
  }

  private object(object: object, enclosing: number): void {
    checkDepth(enclosing);
    const entries = Object.entries(object);
    this.head(TAG_SHORT_OBJECT, TAG_OBJECT, entries.length);
    for (const [key, member] of entries) {
      this.text(key);
      this.value(member, enclosing + 1);
    }
  }

  /** Appends a text to the region and returns its length in bytes. */
  private regionText(text: string): number {
    const bytes = encodeUtf8(text);
    this.region.push(bytes);
    this.regionLength += bytes.length;
    return bytes.length;
  }

  /**
   * The tag of a text, array or object with its length: the short tag if the
   * length fits into it, else the long tag and the length.
   */
  private head(shortTag: number, longTag: number, length: number): void {
    if (length <= MAX_SHORT_LENGTH) {
      this.structure.push(shortTag | length);
    } else {
      this.structure.push(longTag);
      this.count(length);
    }
  }

  /**
   * A whole number within 64 bits as an integer, any other as its unscaled
   * value and scale: a decimal if the unscaled value is within 64 bits, a big
   * decimal otherwise.
   */
  private number(value: number | bigint): void {
    const { unscaled, scale } = decimalOf(value);
    const withinInt64 = unscaled >= MIN_INT64 && unscaled <= MAX_INT64;
    if (withinInt64 && scale === 0) {
      if (unscaled >= 0n && unscaled < BigInt(TAG_SMALL_INTEGER)) {
        this.structure.push(TAG_SMALL_INTEGER | Number(unscaled));
      } else {
        this.structure.push(TAG_INTEGER);
        pushVarint(this.structure, zigzag(unscaled));
      }
    } else if (withinInt64) {
      this.structure.push(TAG_DECIMAL);
      pushVarint(this.structure, zigzag(unscaled));
      pushVarint(this.structure, zigzag(BigInt(scale)));
    } else {
      const bytes = twosComplement(unscaled);
      this.structure.push(TAG_BIG_DECIMAL);
      pushVarint(this.structure, zigzag(BigInt(scale)));
      this.count(bytes.length);
      this.structure.push(...bytes);
    }
  }
}

function checkDepth(enclosing: number): void {
  if (enclosing >= MAX_VALUE_DEPTH) {
    throw new SaplCodecError('too deep');
  }
}

/** The zigzag form of a signed number within 64 bits, which keeps numbers near zero short as varints. */
function zigzag(number: bigint): bigint {
  return (number << 1n) ^ (number >> 63n);
}

/** Appends an unsigned varint: seven bits per byte, the least significant first. */
function pushVarint(target: number[], value: bigint): void {
  let rest = value;
  while (rest > 0x7fn) {
    target.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  target.push(Number(rest));
}

/** A whole number as big-endian two's complement in the fewest bytes. */
function twosComplement(number: bigint): Buffer {
  const magnitude = number < 0n ? ~number : number;
  const bits = 8 * (Math.floor(magnitude.toString(2).length / 8) + 1);
  return Buffer.from(
    BigInt.asUintN(bits, number)
      .toString(16)
      .padStart(bits / 4, '0'),
    'hex',
  );
}
