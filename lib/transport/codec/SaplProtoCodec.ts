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
import { numberOfText, textOf } from './SaplNumbers';
import { decodeUtf8, encodeUtf8, isPlainObject, isValidUtf8, MAX_VALUE_DEPTH, setMember } from './WireValues';

/**
 * The data MIME type of an RSocket connection whose payloads are protobuf. It
 * is the data MIME type of rsocket-java when none is configured, which every
 * SAPL node reads as protobuf.
 */
export const SAPL_PROTOBUF_MIME_TYPE = 'application/binary';

const WIRE_TYPE_VARINT = 0;
const WIRE_TYPE_FIXED64 = 1;
const WIRE_TYPE_LENGTH_DELIMITED = 2;
const WIRE_TYPE_FIXED32 = 5;

// Value: the fields of the oneof.
const VALUE_NULL = 1;
const VALUE_BOOL = 2;
const VALUE_NUMBER = 3;
const VALUE_TEXT = 4;
const VALUE_ARRAY = 5;
const VALUE_OBJECT = 6;
const VALUE_UNDEFINED = 7;
const VALUE_ERROR = 8;

const ARRAY_ELEMENTS = 1;
const OBJECT_ENTRIES = 1;
const ENTRY_KEY = 1;
const ENTRY_VALUE = 2;
const ERROR_MESSAGE = 1;

const SUBSCRIPTION_SUBJECT = 1;
const SUBSCRIPTION_ACTION = 2;
const SUBSCRIPTION_RESOURCE = 3;
const SUBSCRIPTION_ENVIRONMENT = 4;
const SUBSCRIPTION_SECRETS = 5;

const DECISION_DECISION = 1;
const DECISION_OBLIGATIONS = 2;
const DECISION_ADVICE = 3;
const DECISION_RESOURCE = 4;

// A decision under an id, an entry of the map of a multi-decision and an entry
// of a multi-subscription share their field numbers: the id and what it names.
const IDENTIFIABLE_ID = 1;
const IDENTIFIABLE_CONTENT = 2;

const MULTI_ENTRIES = 1;

const SUBSCRIPTION_PARTS = [
  SUBSCRIPTION_SUBJECT,
  SUBSCRIPTION_ACTION,
  SUBSCRIPTION_RESOURCE,
  SUBSCRIPTION_ENVIRONMENT,
  SUBSCRIPTION_SECRETS,
];
const DECISION_FIELDS = [DECISION_DECISION, DECISION_OBLIGATIONS, DECISION_ADVICE, DECISION_RESOURCE];
const IDENTIFIABLE_FIELDS = [IDENTIFIABLE_ID, IDENTIFIABLE_CONTENT];
const ENTRY_FIELDS = [ENTRY_KEY, ENTRY_VALUE];
const ERROR_FIELDS = [ERROR_MESSAGE];

/** The content of a field, by its wire type. */
type Content =
  | { readonly kind: 'varint'; readonly value: bigint }
  | { readonly kind: 'bytes'; readonly bytes: Buffer }
  /** A number of 32 or 64 bits, which no message of the schema holds. */
  | { readonly kind: 'fixed' };

/**
 * Protobuf wire codec for the RSocket transport. Reads and writes the wire
 * form of the messages of `sapl_types.proto` directly, without a schema at
 * runtime. The field numbers are the ones of that schema.
 * <p>
 * The reader is stricter than protobuf, as the readers of the SAPL engines
 * are. Protobuf lets the later of two fields win, so that two readers of one
 * payload could act on different values. This reader refuses a field that is
 * not repeated and given twice, a value with more than one field, an object
 * with a key twice, text that is not UTF-8, a number the value model does not
 * hold, and arrays and objects nested deeper than 500. Every refusal is a
 * {@link SaplCodecError}. Unknown fields are skipped.
 * <p>
 * The writer leaves out every field that holds its default: an undefined part
 * of a subscription, empty secrets, an indeterminate decision, empty
 * obligations and advice, and an undefined resource. Numbers are decimal
 * texts in plain notation.
 * <p>
 * The values of the application are JSON values. `undefined` is the undefined
 * value of SAPL and an `Error` is an error value, of which only the message
 * crosses the wire.
 */
export class SaplProtoCodec {
  encodeSubscription(subscription: AuthorizationSubscription): Buffer {
    return Buffer.concat(subscriptionFields(subscription));
  }

  encodeMultiSubscription(subscription: MultiAuthorizationSubscription): Buffer {
    return Buffer.concat(
      Object.entries(subscription.subscriptions).map(([id, entry]) =>
        messageField(MULTI_ENTRIES, [
          textField(IDENTIFIABLE_ID, id),
          messageField(IDENTIFIABLE_CONTENT, subscriptionFields(entry)),
        ]),
      ),
    );
  }

  encodeDecision(decision: AuthorizationDecision): Buffer {
    return Buffer.concat(decisionFields(decision));
  }

  encodeIdentifiableDecision(decision: IdentifiableAuthorizationDecision): Buffer {
    return Buffer.concat(identifiableDecisionFields(decision.subscriptionId, decision.decision));
  }

  encodeMultiDecision(decision: MultiAuthorizationDecision): Buffer {
    return Buffer.concat(
      Object.entries(decision.decisions).map(([id, entry]) =>
        messageField(MULTI_ENTRIES, identifiableDecisionFields(id, entry)),
      ),
    );
  }

  /**
   * Reads a subscription. A missing subject, action, resource or environment
   * is undefined, missing secrets are empty.
   */
  decodeSubscription(payload: Buffer): Required<AuthorizationSubscription> {
    const subscription: Required<AuthorizationSubscription> = {
      subject: undefined,
      action: undefined,
      resource: undefined,
      environment: undefined,
      secrets: {},
    };
    forEachFieldOnce(payload, SUBSCRIPTION_PARTS, (number, content) => {
      switch (number) {
        case SUBSCRIPTION_SUBJECT:
          subscription.subject = readValue(bytesOf(content), 0);
          break;
        case SUBSCRIPTION_ACTION:
          subscription.action = readValue(bytesOf(content), 0);
          break;
        case SUBSCRIPTION_RESOURCE:
          subscription.resource = readValue(bytesOf(content), 0);
          break;
        case SUBSCRIPTION_ENVIRONMENT:
          subscription.environment = readValue(bytesOf(content), 0);
          break;
        case SUBSCRIPTION_SECRETS:
          subscription.secrets = readSecrets(bytesOf(content));
          break;
      }
    });
    return subscription;
  }

  /**
   * Reads a multi-subscription with at most `maxSubscriptions` subscriptions.
   * The entries are counted before any is read, so that too many are refused
   * as such.
   */
  decodeMultiSubscription(payload: Buffer, maxSubscriptions: number): MultiAuthorizationSubscription {
    const entries: Buffer[] = [];
    forEachField(payload, (number, content) => {
      if (number === MULTI_ENTRIES) {
        if (entries.length === maxSubscriptions) {
          throw new SaplCodecError('too many subscriptions');
        }
        entries.push(bytesOf(content));
      }
    });
    const subscriptions: Record<string, AuthorizationSubscription> = {};
    for (const entry of entries) {
      let id = '';
      let subscription = this.decodeSubscription(Buffer.alloc(0));
      forEachFieldOnce(entry, IDENTIFIABLE_FIELDS, (number, content) => {
        if (number === IDENTIFIABLE_ID) {
          id = readText(bytesOf(content));
        } else if (number === IDENTIFIABLE_CONTENT) {
          subscription = this.decodeSubscription(bytesOf(content));
        }
      });
      if (id.trim().length === 0) {
        throw new SaplCodecError('blank id');
      }
      if (Object.hasOwn(subscriptions, id)) {
        throw new SaplCodecError('duplicate id');
      }
      setMember(subscriptions, id, subscription);
    }
    return { subscriptions };
  }

  /**
   * Reads a decision. A missing decision is indeterminate, and so is a
   * decision the schema does not know, so that a newer node cannot make an
   * older client grant access. Missing obligations and advice are empty, a
   * missing resource is undefined.
   */
  decodeDecision(payload: Buffer): AuthorizationDecision {
    const decision: AuthorizationDecision = { decision: 'INDETERMINATE' };
    forEachFieldOnce(payload, DECISION_FIELDS, (number, content) => {
      switch (number) {
        case DECISION_DECISION:
          decision.decision = decisionOf(varintOf(content));
          break;
        case DECISION_OBLIGATIONS:
          setUnlessEmpty(decision, 'obligations', readArray(bytesOf(content), 0));
          break;
        case DECISION_ADVICE:
          setUnlessEmpty(decision, 'advice', readArray(bytesOf(content), 0));
          break;
        case DECISION_RESOURCE: {
          const resource = readValue(bytesOf(content), 0);
          if (resource !== undefined) {
            decision.resource = resource;
          }
          break;
        }
      }
    });
    return decision;
  }

  /** Reads a decision under the id of its subscription. A missing id is empty, a missing decision indeterminate. */
  decodeIdentifiableDecision(payload: Buffer): IdentifiableAuthorizationDecision {
    let subscriptionId = '';
    let decision: AuthorizationDecision = { decision: 'INDETERMINATE' };
    forEachFieldOnce(payload, IDENTIFIABLE_FIELDS, (number, content) => {
      if (number === IDENTIFIABLE_ID) {
        subscriptionId = readText(bytesOf(content));
      } else if (number === IDENTIFIABLE_CONTENT) {
        decision = this.decodeDecision(bytesOf(content));
      }
    });
    return { subscriptionId, decision };
  }

  /**
   * Reads the decisions of a multi-subscription. Each entry of the map is read
   * as a decision under an id, whose fields it shares.
   */
  decodeMultiDecision(payload: Buffer): MultiAuthorizationDecision {
    const decisions: Record<string, AuthorizationDecision> = {};
    forEachField(payload, (number, content) => {
      if (number === MULTI_ENTRIES) {
        const entry = this.decodeIdentifiableDecision(bytesOf(content));
        if (Object.hasOwn(decisions, entry.subscriptionId)) {
          throw new SaplCodecError('duplicate id');
        }
        setMember(decisions, entry.subscriptionId, entry.decision);
      }
    });
    return { decisions };
  }
}

function decisionOf(number: bigint): Decision {
  return DECISION_BY_INT[Number(number)] ?? 'INDETERMINATE';
}

function setUnlessEmpty(
  decision: AuthorizationDecision,
  key: 'obligations' | 'advice',
  values: unknown[],
): void {
  if (values.length > 0) {
    decision[key] = values;
  }
}

/** Hands each field of a message to `visit` with its number and content, in the order of the payload. */
function forEachField(message: Buffer, visit: (number: number, content: Content) => void): void {
  let position = 0;
  const varint = (): bigint => {
    let number = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      if (position >= message.length) {
        throw new SaplCodecError('malformed');
      }
      const byte = message[position++];
      number |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        return BigInt.asUintN(64, number);
      }
    }
    throw new SaplCodecError('malformed');
  };
  const take = (length: bigint | number): Buffer => {
    if (length > message.length - position) {
      throw new SaplCodecError('malformed');
    }
    const taken = message.subarray(position, position + Number(length));
    position += Number(length);
    return taken;
  };
  while (position < message.length) {
    const key = varint();
    const number = key >> 3n;
    if (number === 0n || number > 0xffffffffn) {
      throw new SaplCodecError('malformed');
    }
    visit(Number(number), contentOf(Number(key & 7n), varint, take));
  }
}

function contentOf(
  wireType: number,
  varint: () => bigint,
  take: (length: bigint | number) => Buffer,
): Content {
  switch (wireType) {
    case WIRE_TYPE_VARINT:
      return { kind: 'varint', value: varint() };
    case WIRE_TYPE_FIXED64:
      take(8);
      return { kind: 'fixed' };
    case WIRE_TYPE_LENGTH_DELIMITED:
      return { kind: 'bytes', bytes: take(varint()) };
    case WIRE_TYPE_FIXED32:
      take(4);
      return { kind: 'fixed' };
    default:
      // The group wire types are deprecated and appear in no message of the schema.
      throw new SaplCodecError('malformed');
  }
}

/**
 * Hands each field of a message to `visit` as {@link forEachField} does, and
 * refuses the message as malformed if one of the `singular` fields is given
 * twice.
 */
function forEachFieldOnce(
  message: Buffer,
  singular: readonly number[],
  visit: (number: number, content: Content) => void,
): void {
  const given = new Set<number>();
  forEachField(message, (number, content) => {
    if (singular.includes(number)) {
      if (given.has(number)) {
        throw new SaplCodecError('malformed');
      }
      given.add(number);
    }
    visit(number, content);
  });
}

/** The bytes of a length-delimited field: a text or a message. */
function bytesOf(content: Content): Buffer {
  if (content.kind !== 'bytes') {
    throw new SaplCodecError('malformed');
  }
  return content.bytes;
}

/** The number of a varint field. */
function varintOf(content: Content): bigint {
  if (content.kind !== 'varint') {
    throw new SaplCodecError('malformed');
  }
  return content.value;
}

function readText(bytes: Buffer): string {
  if (!isValidUtf8(bytes)) {
    throw new SaplCodecError('malformed');
  }
  return decodeUtf8(bytes, 0, bytes.length);
}

/** The depth of an array or object inside `enclosing` arrays and objects. */
function nestedDepth(enclosing: number): number {
  if (enclosing >= MAX_VALUE_DEPTH) {
    throw new SaplCodecError('too deep');
  }
  return enclosing + 1;
}

/**
 * The value in a message, inside `enclosing` arrays and objects. A value has
 * at most one field. A value without any field is undefined.
 */
function readValue(message: Buffer, enclosing: number): unknown {
  let value: unknown = undefined;
  let given = false;
  forEachField(message, (number, content) => {
    if (number < VALUE_NULL || number > VALUE_ERROR) {
      return;
    }
    if (given) {
      throw new SaplCodecError('malformed');
    }
    given = true;
    value = readValueField(number, content, enclosing);
  });
  return value;
}

function readValueField(number: number, content: Content, enclosing: number): unknown {
  switch (number) {
    case VALUE_NULL:
      bytesOf(content);
      return null;
    case VALUE_BOOL:
      return varintOf(content) !== 0n;
    case VALUE_NUMBER:
      return numberOfText(readText(bytesOf(content)));
    case VALUE_TEXT:
      return readText(bytesOf(content));
    case VALUE_ARRAY:
      return readArray(bytesOf(content), nestedDepth(enclosing));
    case VALUE_OBJECT:
      return readObject(bytesOf(content), nestedDepth(enclosing));
    case VALUE_UNDEFINED:
      varintOf(content);
      return undefined;
    default:
      return new Error(readErrorMessage(bytesOf(content)));
  }
}

/** The elements of an array at `depth`. */
function readArray(message: Buffer, depth: number): unknown[] {
  const elements: unknown[] = [];
  forEachField(message, (number, content) => {
    if (number === ARRAY_ELEMENTS) {
      elements.push(readValue(bytesOf(content), depth));
    }
  });
  return elements;
}

/** The entries of an object at `depth`. A key given twice refuses the payload. */
function readObject(message: Buffer, depth: number): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  forEachField(message, (number, content) => {
    if (number === OBJECT_ENTRIES) {
      readEntry(bytesOf(content), depth, object);
    }
  });
  return object;
}

/**
 * The secrets are read strictly: a field other than an object entry refuses
 * them. Skipping it would evaluate the subscription as if it had no secrets.
 */
function readSecrets(message: Buffer): Record<string, unknown> {
  const secrets: Record<string, unknown> = {};
  forEachField(message, (number, content) => {
    if (number !== OBJECT_ENTRIES || content.kind !== 'bytes') {
      throw new SaplCodecError('secrets not an object');
    }
    readEntry(content.bytes, 1, secrets);
  });
  return secrets;
}

/** Puts an entry of an object at `depth` into the object. A missing key is empty, a missing value undefined. */
function readEntry(message: Buffer, depth: number, object: Record<string, unknown>): void {
  let key = '';
  let value: unknown = undefined;
  forEachFieldOnce(message, ENTRY_FIELDS, (number, content) => {
    if (number === ENTRY_KEY) {
      key = readText(bytesOf(content));
    } else if (number === ENTRY_VALUE) {
      value = readValue(bytesOf(content), depth);
    }
  });
  if (Object.hasOwn(object, key)) {
    throw new SaplCodecError('member twice');
  }
  setMember(object, key, value);
}

/** The message of an error value, which carries nothing else. */
function readErrorMessage(message: Buffer): string {
  let text = '';
  forEachFieldOnce(message, ERROR_FIELDS, (number, content) => {
    if (number === ERROR_MESSAGE) {
      text = readText(bytesOf(content));
    }
  });
  return text;
}

function varintBytes(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function lengthDelimitedField(number: number, content: Buffer): Buffer {
  return Buffer.concat([
    varintBytes(number * 8 + WIRE_TYPE_LENGTH_DELIMITED),
    varintBytes(content.length),
    content,
  ]);
}

function messageField(number: number, fields: Buffer[]): Buffer {
  return lengthDelimitedField(number, Buffer.concat(fields));
}

function textField(number: number, text: string): Buffer {
  return lengthDelimitedField(number, encodeUtf8(text));
}

function varintField(number: number, value: number): Buffer {
  return Buffer.concat([varintBytes(number * 8 + WIRE_TYPE_VARINT), varintBytes(value)]);
}

/** The fields of a subscription. An undefined part and empty secrets are left out. */
function subscriptionFields(subscription: AuthorizationSubscription): Buffer[] {
  const secrets = subscription.secrets ?? {};
  if (subscription.secrets === null || !isPlainObject(secrets)) {
    throw new SaplCodecError('secrets not an object');
  }
  const fields = [
    ...definedValueField(SUBSCRIPTION_SUBJECT, subscription.subject),
    ...definedValueField(SUBSCRIPTION_ACTION, subscription.action),
    ...definedValueField(SUBSCRIPTION_RESOURCE, subscription.resource),
    ...definedValueField(SUBSCRIPTION_ENVIRONMENT, subscription.environment),
  ];
  const entries = entryFields(secrets, nestedDepth(0));
  if (entries.length > 0) {
    fields.push(messageField(SUBSCRIPTION_SECRETS, entries));
  }
  return fields;
}

/**
 * The fields of a decision. An indeterminate decision, empty obligations and
 * advice, and an undefined resource are left out.
 */
function decisionFields(decision: AuthorizationDecision): Buffer[] {
  const fields: Buffer[] = [];
  const verdict = INT_BY_DECISION[decision.decision];
  if (verdict !== 0) {
    fields.push(varintField(DECISION_DECISION, verdict));
  }
  const lists: [number, unknown[]][] = [
    [DECISION_OBLIGATIONS, decision.obligations ?? []],
    [DECISION_ADVICE, decision.advice ?? []],
  ];
  for (const [number, values] of lists) {
    if (values.length > 0) {
      fields.push(messageField(number, elementFields(values, 0)));
    }
  }
  fields.push(...definedValueField(DECISION_RESOURCE, decision.resource));
  return fields;
}

function identifiableDecisionFields(id: string, decision: AuthorizationDecision): Buffer[] {
  return [textField(IDENTIFIABLE_ID, id), messageField(IDENTIFIABLE_CONTENT, decisionFields(decision))];
}

function definedValueField(number: number, value: unknown): Buffer[] {
  return value === undefined ? [] : [messageField(number, [valueField(value, 0)])];
}

/** The elements of an array, each inside `enclosing` arrays and objects. */
function elementFields(elements: unknown[], enclosing: number): Buffer[] {
  return elements.map((element) => messageField(ARRAY_ELEMENTS, [valueField(element, enclosing)]));
}

/** The entries of an object, each value inside `enclosing` arrays and objects. */
function entryFields(object: object, enclosing: number): Buffer[] {
  return Object.entries(object).map(([key, member]) =>
    messageField(OBJECT_ENTRIES, [
      textField(ENTRY_KEY, key),
      messageField(ENTRY_VALUE, [valueField(member, enclosing)]),
    ]),
  );
}

/** The one field of a `Value` message that holds the value, inside `enclosing` arrays and objects. */
function valueField(value: unknown, enclosing: number): Buffer {
  switch (typeof value) {
    case 'undefined':
      return varintField(VALUE_UNDEFINED, 1);
    case 'boolean':
      return varintField(VALUE_BOOL, value ? 1 : 0);
    case 'number':
    case 'bigint':
      return textField(VALUE_NUMBER, textOf(value));
    case 'string':
      return textField(VALUE_TEXT, value);
    case 'object':
      return referenceField(value, enclosing);
    default:
      throw new SaplCodecError('no wire form');
  }
}

function referenceField(value: object | null, enclosing: number): Buffer {
  if (value === null) {
    return messageField(VALUE_NULL, []);
  }
  if (value instanceof Error) {
    return messageField(VALUE_ERROR, [textField(ERROR_MESSAGE, value.message)]);
  }
  const depth = nestedDepth(enclosing);
  if (Array.isArray(value)) {
    return messageField(VALUE_ARRAY, elementFields(value, depth));
  }
  return messageField(VALUE_OBJECT, entryFields(value, depth));
}
