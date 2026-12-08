import { SaplCodecError } from '../../lib/transport/codec/SaplCodecError';
import { SaplProtoCodec } from '../../lib/transport/codec/SaplProtoCodec';
import type { AuthorizationDecision } from '../../lib/types';
import {
  bytesOfHex,
  casesIn,
  decisionOf,
  form,
  hexOf,
  idsOf,
  refusalOf,
  statesNotationNoNumberHolds,
  subscriptionOf,
  withAnyError,
  type WireCase,
} from './WireCases';

/** The most subscriptions the vectors allow in a multi-subscription. */
const MAX_SUBSCRIPTIONS = 256;

/** The deepest nesting of arrays and objects the wire formats allow. */
const DEPTH_LIMIT = 500;

/** The subscription vectors whose payload is in the form a writer produces. */
const SUBSCRIPTIONS_IN_WRITER_FORM: ReadonlySet<string> = new Set([
  'the empty payload',
  'a text subject and nothing else',
  'a subscription with all five parts',
  'values of every kind that JSON has',
]);

interface Refusal {
  readonly refused: string;
}

/** The result of reading or writing, or the reason it was refused for. */
function outcome<T>(coding: () => T): T | Refusal {
  try {
    return coding();
  } catch (error) {
    if (error instanceof SaplCodecError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

function named(cases: WireCase[]): [string, WireCase][] {
  return cases.map((vector) => [`${vector.heading} (${vector.origin})`, vector]);
}

function expected<T>(vector: WireCase, accepted: (vector: WireCase) => T): T | Refusal {
  const reason = refusalOf(vector);
  return reason === undefined ? accepted(vector) : { refused: reason };
}

function nestedArray(depth: number): unknown {
  let value: unknown = [];
  for (let level = 1; level < depth; level++) {
    value = [value];
  }
  return value;
}

/** A length-delimited field with the number 1: an array element, or a subject. */
function inFieldOne(content: Buffer): Buffer {
  const length: number[] = [];
  let rest = content.length;
  while (rest > 0x7f) {
    length.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  length.push(rest);
  return Buffer.concat([Buffer.from([0x0a]), Buffer.from(length), content]);
}

/** The value of an array with one element in a `Value` message: the field 5 that holds the element as its field 1. */
function inArrayValue(value: Buffer): Buffer {
  const array = inFieldOne(value);
  return Buffer.concat([Buffer.from([0x2a]), inFieldOne(array).subarray(1)]);
}

const DENY_WITH_EVERYTHING: AuthorizationDecision = {
  decision: 'DENY',
  obligations: [{ type: 'log' }],
  advice: ['hint', 2.5],
  resource: { name: 'Wilbur', age: 7 },
};

describe('SaplProtoCodec', () => {
  const codec = new SaplProtoCodec();

  describe('wire cases shared with the engines', () => {
    const subscriptionCases = casesIn('subscriptions-protobuf.cases');
    const decisionCases = casesIn('decisions.cases');

    it.each(named(subscriptionCases))(
      'a subscription vector reads as its parts or is refused for its reason: %s',
      (_name, vector) => {
        const payload = bytesOfHex(vector.document);

        const read = outcome(() => withAnyError(codec.decodeSubscription(payload)));

        expect(read).toStrictEqual(expected(vector, subscriptionOf));
      },
    );

    it.each(named(casesIn('multi-subscriptions-protobuf.cases')))(
      'a multi-subscription vector reads as its ids or is refused for its reason: %s',
      (_name, vector) => {
        const payload = bytesOfHex(vector.document);

        const read = outcome(() =>
          Object.keys(codec.decodeMultiSubscription(payload, MAX_SUBSCRIPTIONS).subscriptions),
        );

        expect(read).toStrictEqual(expected(vector, idsOf));
      },
    );

    it.each(named(decisionCases))('a decision vector is read from its protobuf form: %s', (_name, vector) => {
      const payload = form(vector.expectation, 'protobuf') as Buffer;

      const read = withAnyError(codec.decodeDecision(payload));

      expect(read).toStrictEqual(withAnyError(decisionOf(vector)));
    });

    it.each(named(decisionCases.filter((vector) => !statesNotationNoNumberHolds(vector))))(
      'a decision vector is written byte for byte: %s',
      (_name, vector) => {
        const stated = form(vector.expectation, 'protobuf') as Buffer;

        const written = codec.encodeDecision(decisionOf(vector));

        expect(hexOf(written)).toBe(hexOf(stated));
      },
    );

    it.each(named(decisionCases))(
      'a decision vector is written and reads back unchanged: %s',
      (_name, vector) => {
        const decision = decisionOf(vector);

        const readBack = codec.decodeDecision(codec.encodeDecision(decision));

        expect(withAnyError(readBack)).toStrictEqual(withAnyError(decision));
      },
    );

    it.each(named(subscriptionCases.filter((vector) => SUBSCRIPTIONS_IN_WRITER_FORM.has(vector.heading))))(
      'a subscription vector in the form of a writer is written byte for byte: %s',
      (_name, vector) => {
        const payload = bytesOfHex(vector.document);

        const written = codec.encodeSubscription(codec.decodeSubscription(payload));

        expect(hexOf(written)).toBe(hexOf(payload));
      },
    );

    it('every subscription vector in the form of a writer is among the vectors', () => {
      const headings = new Set(subscriptionCases.map((vector) => vector.heading));

      expect([...SUBSCRIPTIONS_IN_WRITER_FORM].filter((heading) => !headings.has(heading))).toStrictEqual([]);
    });

    it.each([
      [
        'without secrets',
        { subject: 'librarian', action: 'read', resource: 'necronomicon' },
        '0a0b22096c696272617269616e12062204726561641a0e220c6e6563726f6e6f6d69636f6e',
      ],
      [
        'with secrets',
        {
          subject: 'librarian',
          action: 'read',
          resource: 'necronomicon',
          environment: 'night',
          secrets: { archiveKey: 'miskatonic-restricted-section-7731' },
        },
        '0a0b22096c696272617269616e12062204726561641a0e220c6e6563726f6e6f6d69636f6e220722056e696768742a340a320a0a617263686976654b6579122422226d69736b61746f6e69632d726573747269637465642d73656374696f6e2d37373331',
      ],
    ])('a subscription is written in the wire form of the schema: %s', (_description, subscription, hex) => {
      expect(codec.encodeSubscription(subscription).toString('hex')).toBe(hex);
    });
  });

  describe('decisions', () => {
    it.each([
      ['the decision given twice', '08 01 08 02', 'malformed'],
      ['the resource given twice', '22 02 0a 00 22 02 0a 00', 'malformed'],
      ['the obligations given twice', '12 00 12 00', 'malformed'],
      ['a resource with two fields', '22 05 22 01 61 10 01', 'malformed'],
      [
        'an obligation with a key given twice',
        '12 18 0a 16 32 14 0a 08 0a 01 61 12 03 1a 01 31 0a 08 0a 01 61 12 03 1a 01 32',
        'member twice',
      ],
      ['a resource that is no number', '22 05 1a 03 61 62 63', 'invalid number'],
      ['a resource whose exponent is beyond the limit', '22 08 1a 06 31 65 32 30 30 30', 'invalid number'],
      ['a resource that is not UTF-8', '22 03 22 01 ff', 'malformed'],
      ['a resource that is cut off', '22 05 22 03 61', 'malformed'],
      ['a length beyond the payload', '22 ff ff ff ff 0f', 'malformed'],
      ['a decision of the wrong wire type', '0a 00', 'malformed'],
      ['obligations of the wrong wire type', '10 01', 'malformed'],
      ['a field of the group wire type', '0b', 'malformed'],
      ['the field number 0', '02 00', 'malformed'],
      ['a varint of eleven bytes', '48 ff ff ff ff ff ff ff ff ff ff 01', 'malformed'],
      ['the message of an error given twice', '22 08 42 06 0a 01 61 0a 01 62', 'malformed'],
    ])('a payload that is no decision is refused for its reason: %s', (_description, hex, reason) => {
      const payload = bytesOfHex(hex);

      expect(outcome(() => codec.decodeDecision(payload))).toStrictEqual({ refused: reason });
    });

    it.each([
      ['the empty payload', '', { decision: 'INDETERMINATE' }],
      ['a verdict the schema does not know', '08 09', { decision: 'INDETERMINATE' }],
      [
        'a verdict beyond 32 bits that ends in the bits of a permit',
        '08 81 80 80 80 10',
        { decision: 'INDETERMINATE' },
      ],
      [
        'unknown fields of every wire type',
        '08 01 48 05 52 02 01 02 5d 00 00 00 00 61 00 00 00 00 00 00 00 00',
        { decision: 'PERMIT' },
      ],
      ['empty obligations and advice', '08 01 12 00 1a 00', { decision: 'PERMIT' }],
      ['a resource marked undefined', '08 01 22 02 38 01', { decision: 'PERMIT' }],
      ['a resource without any field', '08 01 22 00', { decision: 'PERMIT' }],
      ['a resource that is null', '08 02 22 02 0a 00', { decision: 'DENY', resource: null }],
    ])('a decision is read: %s', (_description, hex, decision) => {
      expect(codec.decodeDecision(bytesOfHex(hex))).toStrictEqual(decision);
    });

    it.each([
      [
        'a permit under the id a',
        '0a 01 61 12 02 08 01',
        { subscriptionId: 'a', decision: { decision: 'PERMIT' } },
      ],
      ['the empty payload', '', { subscriptionId: '', decision: { decision: 'INDETERMINATE' } }],
      [
        'an id without a decision',
        '0a 01 61',
        { subscriptionId: 'a', decision: { decision: 'INDETERMINATE' } },
      ],
    ])('a decision under an id is read: %s', (_description, hex, decision) => {
      expect(codec.decodeIdentifiableDecision(bytesOfHex(hex))).toStrictEqual(decision);
    });

    it.each([
      ['the id given twice', '0a 01 61 0a 01 62', 'malformed'],
      ['the decision given twice', '12 02 08 01 12 02 08 02', 'malformed'],
      ['an id that is not UTF-8', '0a 01 ff', 'malformed'],
      ['a decision that is cut off', '0a 01 61 12 05 08', 'malformed'],
    ])(
      'a payload that is no decision under an id is refused for its reason: %s',
      (_description, hex, reason) => {
        const payload = bytesOfHex(hex);

        expect(outcome(() => codec.decodeIdentifiableDecision(payload))).toStrictEqual({ refused: reason });
      },
    );

    it('a multi-decision is read with the decision of each id', () => {
      const read = codec.decodeMultiDecision(bytesOfHex('0a 07 0a 01 62 12 02 08 02 0a 03 0a 01 61 10 01'));

      expect(read).toStrictEqual({
        decisions: { b: { decision: 'DENY' }, a: { decision: 'INDETERMINATE' } },
      });
    });

    it('the empty payload is the multi-decision without decisions', () => {
      expect(codec.decodeMultiDecision(Buffer.alloc(0))).toStrictEqual({ decisions: {} });
    });

    it.each([
      ['an id given twice', '0a 07 0a 01 61 12 02 08 01 0a 07 0a 01 61 12 02 08 02', 'duplicate id'],
      ['an entry with its id given twice', '0a 06 0a 01 61 0a 01 62', 'malformed'],
      ['an entry that is cut off', '0a 09 0a 01 61', 'malformed'],
      ['an entry of the wrong wire type', '08 01', 'malformed'],
    ])('a payload that is no multi-decision is refused for its reason: %s', (_description, hex, reason) => {
      const payload = bytesOfHex(hex);

      expect(outcome(() => codec.decodeMultiDecision(payload))).toStrictEqual({ refused: reason });
    });

    it('decisions under ids are written and read back unchanged', () => {
      const identifiable = { subscriptionId: 'a', decision: DENY_WITH_EVERYTHING };
      const multi = { decisions: { a: DENY_WITH_EVERYTHING, b: { decision: 'PERMIT' as const } } };

      const readIdentifiable = codec.decodeIdentifiableDecision(
        codec.encodeIdentifiableDecision(identifiable),
      );
      const readMulti = codec.decodeMultiDecision(codec.encodeMultiDecision(multi));

      expect([readIdentifiable, readMulti]).toStrictEqual([identifiable, multi]);
    });

    it('a decision under an id that is cut off anywhere is refused or read without what was cut off', () => {
      const payload = codec.encodeIdentifiableDecision({
        subscriptionId: 'a',
        decision: DENY_WITH_EVERYTHING,
      });

      const grantedMore = Array.from({ length: payload.length }, (_unused, length) => length)
        .map((length) => outcome(() => codec.decodeIdentifiableDecision(payload.subarray(0, length))))
        .filter((read) => !('refused' in read) && read.decision.decision !== 'INDETERMINATE');

      expect(grantedMore).toStrictEqual([]);
    });

    it('a multi-decision keeps an id that names a property of every object as a member of its own', () => {
      const read = codec.decodeMultiDecision(
        codec.encodeMultiDecision({ decisions: JSON.parse('{"__proto__":{"decision":"DENY"}}') }),
      );

      expect([Object.keys(read.decisions), Object.getPrototypeOf(read.decisions)]).toStrictEqual([
        ['__proto__'],
        Object.prototype,
      ]);
    });
  });

  describe('subscriptions', () => {
    it('a multi-subscription is written and reads back unchanged', () => {
      const subscriptions = {
        subscriptions: {
          a: { subject: 'alice', action: 'read', resource: 'doc' },
          b: {
            subject: { name: 'bob', roles: [1, 2.5] },
            action: 'read',
            resource: 'doc',
            secrets: { k: 'x' },
          },
        },
      };

      const readBack = codec.decodeMultiSubscription(
        codec.encodeMultiSubscription(subscriptions),
        MAX_SUBSCRIPTIONS,
      );

      expect(readBack).toStrictEqual({
        subscriptions: {
          a: { subject: 'alice', action: 'read', resource: 'doc', environment: undefined, secrets: {} },
          b: {
            subject: { name: 'bob', roles: [1, 2.5] },
            action: 'read',
            resource: 'doc',
            environment: undefined,
            secrets: { k: 'x' },
          },
        },
      });
    });

    it('arrays nested to the limit are written and read, one level more is refused', () => {
      const written = [
        outcome(
          () =>
            codec.decodeSubscription(codec.encodeSubscription({ subject: nestedArray(DEPTH_LIMIT) })).subject,
        ),
        outcome(() => codec.encodeSubscription({ subject: nestedArray(DEPTH_LIMIT + 1) })),
      ];

      expect(written).toStrictEqual([nestedArray(DEPTH_LIMIT), { refused: 'too deep' }]);
    });

    it('a number inside arrays nested to the limit is read, inside one level more it is refused', () => {
      let atLimit: Buffer = Buffer.from([0x1a, 0x01, 0x37]);
      for (let level = 0; level < DEPTH_LIMIT; level++) {
        atLimit = inArrayValue(atLimit);
      }
      const beyond = inArrayValue(atLimit);
      let expectedAtLimit: unknown = 7;
      for (let level = 0; level < DEPTH_LIMIT; level++) {
        expectedAtLimit = [expectedAtLimit];
      }

      const read = [
        outcome(() => codec.decodeSubscription(inFieldOne(atLimit)).subject),
        outcome(() => codec.decodeSubscription(inFieldOne(beyond))),
      ];

      expect(read).toStrictEqual([expectedAtLimit, { refused: 'too deep' }]);
    });

    it('a value that holds itself is refused as nested too deeply', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;

      expect(outcome(() => codec.encodeSubscription({ subject: cyclic }))).toStrictEqual({
        refused: 'too deep',
      });
    });

    it.each([
      ['in a text', 'a\uD800b'],
      ['in a key', { 'a\uDC00': 1 }],
    ])('an unpaired surrogate, which UTF-8 cannot carry, is refused: %s', (_description, subject) => {
      expect(outcome(() => codec.encodeSubscription({ subject }))).toStrictEqual({
        refused: 'unpaired surrogate',
      });
    });

    it('the secrets of each subscription of a multi-subscription must be an object', () => {
      const subscriptions = { subscriptions: { a: { subject: 'alice', secrets: 'token' } } };

      expect(outcome(() => codec.encodeMultiSubscription(subscriptions))).toStrictEqual({
        refused: 'secrets not an object',
      });
    });
  });

  describe('values of JavaScript', () => {
    /** The text of the number that is the subject of a subscription, as it is on the wire. */
    const numberAsWritten = (number: number | bigint): string => {
      const written = codec.encodeSubscription({ subject: number });
      // The subject field and the number field each take a key and a length of one byte.
      return written.subarray(4).toString('latin1');
    };

    it.each([
      ['zero', 0, '0'],
      ['negative zero', -0, '0'],
      ['a negative integer', -1, '-1'],
      ['a fraction', 12.5, '12.5'],
      ['a negative fraction', -0.5, '-0.5'],
      ['a small number that JavaScript writes with an exponent', 1e-7, '0.0000001'],
      ['a small number with several digits', 1.5e-9, '0.0000000015'],
      ['a large number that JavaScript writes with an exponent', 1e21, '1000000000000000000000'],
      ['a large number with several digits', 1.25e22, '12500000000000000000000'],
      ['the largest safe integer', Number.MAX_SAFE_INTEGER, '9007199254740991'],
      ['a whole number beyond 64 bits', 100000000000000000000n, '100000000000000000000'],
      ['a negative whole number beyond 64 bits', -100000000000000000000n, '-100000000000000000000'],
    ])('a number is written in plain notation: %s', (_description, number, text) => {
      expect(numberAsWritten(number)).toBe(text);
    });

    it.each([
      ['not a number', Number.NaN],
      ['positive infinity', Number.POSITIVE_INFINITY],
      ['negative infinity', Number.NEGATIVE_INFINITY],
      ['a whole number of 1001 digits', 10n ** 1000n + 1n],
    ])('a number the value model does not hold is refused: %s', (_description, number) => {
      expect(outcome(() => codec.encodeSubscription({ subject: number }))).toStrictEqual({
        refused: 'invalid number',
      });
    });

    it.each([
      ['the largest number of JavaScript', Number.MAX_VALUE],
      ['the smallest number of JavaScript', Number.MIN_VALUE],
      ['a number with seventeen digits', 0.1 + 0.2],
    ])('a number of JavaScript reads back unchanged: %s', (_description, number) => {
      const readBack = codec.decodeSubscription(codec.encodeSubscription({ subject: number })).subject;

      expect(readBack).toBe(number);
    });

    it.each([
      ['a function', () => 1],
      ['a symbol', Symbol('subject')],
    ])('a value that is neither JSON nor undefined nor an error has no form: %s', (_description, subject) => {
      expect(outcome(() => codec.encodeSubscription({ subject }))).toStrictEqual({ refused: 'no wire form' });
    });

    it('a member that is undefined stays a member', () => {
      const readBack = codec.decodeSubscription(
        codec.encodeSubscription({ subject: { a: undefined } }),
      ).subject;

      expect(readBack).toStrictEqual({ a: undefined });
    });

    it('a key that names a property of every object is read as a member of its own', () => {
      const written = codec.encodeSubscription({ subject: JSON.parse('{"__proto__":1}') });

      const subject = codec.decodeSubscription(written).subject as object;

      expect([Object.entries(subject), Object.getPrototypeOf(subject)]).toStrictEqual([
        [['__proto__', 1]],
        Object.prototype,
      ]);
    });
  });
});
