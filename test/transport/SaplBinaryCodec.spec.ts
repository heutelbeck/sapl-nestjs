import { SaplBinaryCodec } from '../../lib/transport/codec/SaplBinaryCodec';
import { SaplCodecError } from '../../lib/transport/codec/SaplCodecError';
import type { AuthorizationDecision, AuthorizationSubscription } from '../../lib/types';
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

/** The deepest nesting of arrays and objects the format allows. */
const DEPTH_LIMIT = 500;

/**
 * The subscription vectors whose payload is in the form a writer produces:
 * short forms wherever they fit and numbers a JavaScript number holds.
 */
const SUBSCRIPTIONS_IN_WRITER_FORM: ReadonlySet<string> = new Set([
  'three short texts, no environment and no secrets',
  'a subscription with all five parts',
  'values of every kind that JSON has',
  'characters outside ASCII',
  'an empty text and an empty key',
  'arrays nested to the limit',
  'objects nested to the limit',
  'secrets nested to the limit, the secrets object at depth 1',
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

function subscriptionWithSubject(subject: unknown): AuthorizationSubscription {
  return { subject, action: 'read', resource: 'doc' };
}

/**
 * Whether a value that was read holds a number beyond the numbers of
 * JavaScript. Such a number is read as infinite, as `JSON.parse` reads it, and
 * cannot be written again.
 */
function holdsInfiniteNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(holdsInfiniteNumber);
  }
  return false;
}

function nestedArray(depth: number): unknown {
  let value: unknown = [];
  for (let level = 1; level < depth; level++) {
    value = [value];
  }
  return value;
}

const DENY_WITH_EVERYTHING: AuthorizationDecision = {
  decision: 'DENY',
  obligations: [{ type: 'log' }],
  advice: ['hint', 2.5],
  resource: { name: 'Wilbur', age: 7 },
};

describe('SaplBinaryCodec', () => {
  const codec = new SaplBinaryCodec();

  describe('test vectors of the binary format', () => {
    const subscriptionCases = casesIn('subscriptions-binary.cases');
    const decisionCases = casesIn('decisions.cases');

    it.each(named(subscriptionCases))(
      'a subscription vector reads as its parts or is refused for its reason: %s',
      (_name, vector) => {
        const payload = bytesOfHex(vector.document);

        const read = outcome(() => withAnyError(codec.decodeSubscription(payload)));

        expect(read).toStrictEqual(expected(vector, subscriptionOf));
      },
    );

    it.each(named(casesIn('multi-subscriptions-binary.cases')))(
      'a multi-subscription vector reads as its ids or is refused for its reason: %s',
      (_name, vector) => {
        const payload = bytesOfHex(vector.document);

        const read = outcome(() =>
          Object.keys(codec.decodeMultiSubscription(payload, MAX_SUBSCRIPTIONS).subscriptions),
        );

        expect(read).toStrictEqual(expected(vector, idsOf));
      },
    );

    it.each(named(decisionCases))('a decision vector is read from its binary form: %s', (_name, vector) => {
      const payload = form(vector.expectation, 'binary') as Buffer;

      const read = withAnyError(codec.decodeDecision(payload));

      expect(read).toStrictEqual(withAnyError(decisionOf(vector)));
    });

    it.each(named(decisionCases.filter((vector) => !statesNotationNoNumberHolds(vector))))(
      'a decision vector is written byte for byte: %s',
      (_name, vector) => {
        const stated = form(vector.expectation, 'binary') as Buffer;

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

    it.each(named(subscriptionCases.filter((vector) => refusalOf(vector) === undefined)))(
      'an accepted subscription vector is written again and reads back unchanged, unless JavaScript reads one of its numbers as infinite: %s',
      (_name, vector) => {
        const subscription = codec.decodeSubscription(bytesOfHex(vector.document));

        const readBack = outcome(() => codec.decodeSubscription(codec.encodeSubscription(subscription)));

        expect(readBack).toStrictEqual(
          holdsInfiniteNumber(subscription) ? { refused: 'invalid number' } : subscription,
        );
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
  });

  describe('decisions', () => {
    it.each([
      ['a plain verdict followed by another byte', '81 00', 'malformed'],
      ['a plain verdict behind the lead byte', '00 00 81', 'malformed'],
      ['only the lead byte', '00', 'malformed'],
      ['cut off after the verdict', '00 00 01', 'malformed'],
      ['cut off before the resource', '00 00 01 00 00', 'malformed'],
      ['a byte after the resource', '00 00 01 00 00 00 00', 'malformed'],
      ['a permit without the lead byte', '00 01 00 00 00', 'malformed'],
      ['the lead byte of another version', '01 00 01 00 00 00', 'malformed'],
      ['a permit in protobuf', '08 01', 'malformed'],
      ['more obligations than the payload has bytes', '00 00 01 ff 7f 00', 'malformed'],
      ['an obligation with the scale 1001', '00 00 01 01 05 02 d2 0f 00 00', 'invalid number'],
      ['an obligation with a key given twice', '00 02 61 61 01 01 62 01 81 01 82 00 00', 'member twice'],
    ])('a payload that is no decision is refused for its reason: %s', (_description, hex, reason) => {
      const payload = bytesOfHex(hex);

      expect(outcome(() => codec.decodeDecision(payload))).toStrictEqual({ refused: reason });
    });

    it.each([
      ['the empty payload', '', 'INDETERMINATE'],
      ['plain indeterminate', '80', 'INDETERMINATE'],
      ['plain permit', '81', 'PERMIT'],
      ['plain deny', '82', 'DENY'],
      ['plain not applicable', '83', 'NOT_APPLICABLE'],
      ['plain suspend', '84', 'SUSPEND'],
      ['a plain verdict the format does not know', '85', 'INDETERMINATE'],
      ['the last plain verdict the format does not know', 'ff', 'INDETERMINATE'],
      ['a permit in the long form', '00 00 01 00 00 00', 'PERMIT'],
      ['a verdict the format does not know in the long form', '00 00 09 00 00 00', 'INDETERMINATE'],
    ])(
      'a decision that is its verdict alone is read from its plain or its long form: %s',
      (_description, hex, verdict) => {
        expect(codec.decodeDecision(bytesOfHex(hex))).toStrictEqual({ decision: verdict });
      },
    );

    it('a decision that is its verdict alone is written in at most one byte', () => {
      const written = (['PERMIT', 'DENY', 'INDETERMINATE'] as const).map((decision) =>
        hexOf(codec.encodeDecision({ decision })),
      );

      expect(written).toStrictEqual(['81', '82', '']);
    });

    it('under an id a decision that is its verdict alone is one byte after the id', () => {
      const written = codec.encodeIdentifiableDecision({
        subscriptionId: 'a',
        decision: { decision: 'INDETERMINATE' },
      });

      expect(hexOf(written)).toBe('00 01 61 01 80');
    });

    it.each([
      [
        'a permit under the id a',
        '00 01 61 01 81',
        { subscriptionId: 'a', decision: { decision: 'PERMIT' } },
      ],
      [
        'a permit in the long form under the id a',
        '00 01 61 01 01 00 00 00',
        { subscriptionId: 'a', decision: { decision: 'PERMIT' } },
      ],
    ])('a decision under an id is read: %s', (_description, hex, decision) => {
      expect(codec.decodeIdentifiableDecision(bytesOfHex(hex))).toStrictEqual(decision);
    });

    it('a multi-decision is read with the plain verdict of each id', () => {
      const read = codec.decodeMultiDecision(bytesOfHex('00 02 62 61 02 01 82 01 80'));

      expect(read).toStrictEqual({
        decisions: { b: { decision: 'DENY' }, a: { decision: 'INDETERMINATE' } },
      });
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

    it('a decision under an id that is cut off anywhere is refused', () => {
      const payload = codec.encodeIdentifiableDecision({
        subscriptionId: 'a',
        decision: DENY_WITH_EVERYTHING,
      });

      const accepted = Array.from({ length: payload.length }, (_unused, length) => length).filter(
        (length) =>
          !('refused' in outcome(() => codec.decodeIdentifiableDecision(payload.subarray(0, length)))),
      );

      expect(accepted).toStrictEqual([]);
    });

    it.each([
      ['an id given twice', '00 02 61 61 02 01 01 00 00 00 01 01 00 00 00', 'duplicate id'],
      ['fewer decisions than announced', '00 01 61 02 01 81', 'malformed'],
      ['a byte after the last decision', '00 01 61 01 01 81 00', 'malformed'],
      ['the empty payload', '', 'malformed'],
      ['a plain verdict without the lead byte', '81', 'malformed'],
    ])('a payload that is no multi-decision is refused for its reason: %s', (_description, hex, reason) => {
      const payload = bytesOfHex(hex);

      expect(outcome(() => codec.decodeMultiDecision(payload))).toStrictEqual({ refused: reason });
    });

    it.each([
      ['the empty payload', ''],
      ['a plain verdict without an id', '81'],
      ['an id without a decision', '00 01 61 01'],
      ['a byte after the decision', '00 01 61 01 81 00'],
    ])('a payload that is no decision under an id is refused as malformed: %s', (_description, hex) => {
      const payload = bytesOfHex(hex);

      expect(outcome(() => codec.decodeIdentifiableDecision(payload))).toStrictEqual({
        refused: 'malformed',
      });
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
          a: subscriptionWithSubject('alice'),
          b: subscriptionWithSubject({ name: 'bob', roles: [1, 2.5] }),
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
            secrets: {},
          },
        },
      });
    });

    it('a multi-subscription with more subscriptions than allowed is refused before any is read', () => {
      const payload = bytesOfHex('00 00 80 89 7a');

      expect(outcome(() => codec.decodeMultiSubscription(payload, MAX_SUBSCRIPTIONS))).toStrictEqual({
        refused: 'too many subscriptions',
      });
    });

    it('arrays nested to the limit are written, one level more is refused', () => {
      const atLimit = subscriptionWithSubject(nestedArray(DEPTH_LIMIT));
      const beyond = subscriptionWithSubject(nestedArray(DEPTH_LIMIT + 1));

      const written = [
        outcome(() => codec.decodeSubscription(codec.encodeSubscription(atLimit)).subject),
        outcome(() => codec.encodeSubscription(beyond)),
      ];

      expect(written).toStrictEqual([nestedArray(DEPTH_LIMIT), { refused: 'too deep' }]);
    });

    it('a value that holds itself is refused as nested too deeply', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;

      expect(outcome(() => codec.encodeSubscription(subscriptionWithSubject(cyclic)))).toStrictEqual({
        refused: 'too deep',
      });
    });

    it.each([
      ['in a text', 'a\uD800b'],
      ['in a key', { 'a\uDC00': 1 }],
      ['at the end of a text', 'a\uD83D'],
    ])('an unpaired surrogate, which UTF-8 cannot carry, is refused: %s', (_description, subject) => {
      expect(outcome(() => codec.encodeSubscription(subscriptionWithSubject(subject)))).toStrictEqual({
        refused: 'unpaired surrogate',
      });
    });

    it.each([
      ['a text', 'token'],
      ['a number', 42],
      ['an array', ['token']],
      ['null', null],
    ])('secrets that are %s are refused', (_description, secrets) => {
      const subscription = { ...subscriptionWithSubject('alice'), secrets };

      expect(outcome(() => codec.encodeSubscription(subscription))).toStrictEqual({
        refused: 'secrets not an object',
      });
    });

    it('the secrets of each subscription of a multi-subscription must be an object', () => {
      const subscriptions = {
        subscriptions: { a: { ...subscriptionWithSubject('alice'), secrets: 'token' } },
      };

      expect(outcome(() => codec.encodeMultiSubscription(subscriptions))).toStrictEqual({
        refused: 'secrets not an object',
      });
    });

    it('the example of the specification is written byte for byte', () => {
      const written = codec.encodeSubscription({
        subject: 'alice',
        action: 'read',
        resource: { id: 7 },
        environment: null,
        secrets: { token: 's3cr3t' },
      });

      expect(hexOf(written)).toBe(
        '00 16 61 6c 69 63 65 72 65 61 64 69 64 74 6f 6b 65 6e 73 33 63 72 33 74 25 24 61 02 87 01 61 05 26',
      );
    });
  });

  describe('values of JavaScript', () => {
    const subjectAsWritten = (subject: unknown): string => {
      const written = codec.encodeSubscription({ subject });
      // Behind the subject follow an undefined action, resource and environment and the empty secrets.
      return hexOf(written.subarray(0, written.length - 4));
    };

    it.each([
      ['zero', 0, '00 00 80'],
      ['negative zero', -0, '00 00 80'],
      ['the largest integer in the tag', 127, '00 00 ff'],
      ['the first integer behind the tag', 128, '00 00 04 80 02'],
      ['a negative integer', -1, '00 00 04 01'],
      ['a fraction', 12.5, '00 00 05 fa 01 02'],
      ['a negative fraction', -0.5, '00 00 05 09 02'],
      ['a small number in scientific notation', 1e-7, '00 00 05 02 0e'],
      ['a whole number beyond 64 bits in scientific notation', 1e21, '00 00 05 02 29'],
      ['the largest 64-bit integer', 9223372036854775807n, '00 00 04 fe ff ff ff ff ff ff ff ff 01'],
      ['the smallest 64-bit integer', -9223372036854775808n, '00 00 04 ff ff ff ff ff ff ff ff ff 01'],
      ['a whole number beyond 64 bits', 100000000000000000000n, '00 00 06 00 09 05 6b c7 5e 2d 63 10 00 00'],
    ])('a number is written in the shortest form of the format: %s', (_description, number, hex) => {
      expect(subjectAsWritten(number)).toBe(hex);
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
      ['a negative whole number beyond 64 bits', -100000000000000000000n, -1e20],
      ['a power of ten of 1001 digits', 10n ** 1000n, Number.POSITIVE_INFINITY],
      ['the largest number of JavaScript', Number.MAX_VALUE, Number.MAX_VALUE],
      ['the smallest number of JavaScript', Number.MIN_VALUE, Number.MIN_VALUE],
    ])('a number reads back as JavaScript reads its text: %s', (_description, number, nearest) => {
      const readBack = codec.decodeSubscription(codec.encodeSubscription({ subject: number })).subject;

      expect(readBack).toBe(nearest);
    });

    it.each([
      ['a function', () => 1],
      ['a symbol', Symbol('subject')],
    ])('a value that is neither JSON nor undefined nor an error has no form: %s', (_description, subject) => {
      expect(outcome(() => codec.encodeSubscription({ subject }))).toStrictEqual({ refused: 'no wire form' });
    });

    it('an error is written with its message alone and reads back as an error', () => {
      const written = codec.encodeDecision({ decision: 'DENY', resource: new Error('Boom.') });
      const readBack = codec.decodeDecision(written).resource;

      expect([hexOf(written), readBack]).toStrictEqual([
        '00 05 42 6f 6f 6d 2e 02 00 00 07 05',
        new Error('Boom.'),
      ]);
    });

    it('a member that is undefined stays a member', () => {
      const readBack = codec.decodeSubscription(
        codec.encodeSubscription({ subject: { a: undefined } }),
      ).subject;

      expect(readBack).toStrictEqual({ a: undefined });
    });

    it('a key that names a property of every object is read as a member of its own', () => {
      const subject = codec.decodeSubscription(
        bytesOfHex('00 09 5f 5f 70 72 6f 74 6f 5f 5f 61 09 81 00 00 00 60'),
      ).subject as object;

      expect([Object.entries(subject), Object.getPrototypeOf(subject)]).toStrictEqual([
        [['__proto__', 1]],
        Object.prototype,
      ]);
    });

    it('a byte order mark at the start of a text stays in the text', () => {
      const marked = `${String.fromCharCode(0xfeff)}alice`;
      const readBack = codec.decodeSubscription(codec.encodeSubscription({ subject: marked })).subject;

      expect(readBack).toBe(marked);
    });
  });
});
