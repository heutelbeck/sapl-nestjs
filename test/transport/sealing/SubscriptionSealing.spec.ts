import { format } from 'node:util';
import { SaplCodecError } from '../../../lib/transport/codec/SaplCodecError';
import {
  ERROR_CANNOT_SEAL,
  ERROR_KEY_NOT_A_JWK,
  ERROR_KEY_NOT_X25519,
  ERROR_KEY_UNUSABLE,
  ERROR_KEY_WITHOUT_ID,
  ERROR_NO_SEALING_KEY,
  ERROR_SECRETS_NOT_SEALABLE,
  ERROR_UNSEALABLE_VALUE,
  SecretSealingError,
  SubscriptionSealing,
  WARN_UNSEALED_SECRETS_WITH_TLS,
  WARN_UNSEALED_SECRETS_WITHOUT_TLS,
  type SealingKey,
} from '../../../lib/transport/sealing/SubscriptionSealing';
import type { AuthorizationSubscription } from '../../../lib/types';
import {
  CLEAR_SECRETS,
  JAVA_SEALED_SECRETS,
  RECIPIENT_PRIVATE_KEY,
  RECIPIENT_PUBLIC_KEY,
  headerOf,
  isSealedLeaf,
  leavesOf,
  partLengthsOf,
  unsealed,
} from '../SealedSecrets';

/** A secret no failure may repeat. */
const SECRET = 'top-secret-value';

const sealing = SubscriptionSealing.to(RECIPIENT_PUBLIC_KEY);

function subscription(secrets: unknown): AuthorizationSubscription {
  return { subject: 'alice', action: 'read', resource: 'doc-1', environment: { tenant: 'a' }, secrets };
}

function sealedSecretsOf(secrets: unknown): unknown {
  return sealing.seal(subscription(secrets)).secrets;
}

/** The sealed leaves of a value, in the order the value holds them. */
function sealedLeavesOf(value: unknown): string[] {
  return leavesOf(value).filter(isSealedLeaf);
}

/** What a protected header declares, without the key material that differs from token to token. */
function declaredBy(leaf: string): object {
  const header = headerOf(leaf);
  const ephemeralKey = header.epk as Record<string, string>;
  return {
    fields: Object.keys(header).sort(),
    algorithm: header.alg,
    encryption: header.enc,
    keyId: header.kid,
    ephemeralKey: {
      fields: Object.keys(ephemeralKey).sort(),
      type: ephemeralKey.kty,
      curve: ephemeralKey.crv,
      bytes: Buffer.from(ephemeralKey.x, 'base64url').length,
    },
    parts: partLengthsOf(leaf),
  };
}

interface Failure {
  readonly sealingFailed: boolean;
  readonly message: string;
  readonly repeatsTheSecret: boolean;
}

/** How a call failed. A call that does not fail fails the test. */
function failureOf(call: () => unknown): Failure {
  try {
    call();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      sealingFailed: error instanceof SecretSealingError,
      message,
      repeatsTheSecret: message.includes(SECRET),
    };
  }
  throw new Error('The call did not fail.');
}

function refusedFor(reason: string): Failure {
  return {
    sealingFailed: true,
    message: format(ERROR_SECRETS_NOT_SEALABLE, reason),
    repeatsTheSecret: false,
  };
}

/** A text of the shape of a sealed value whose token has the given protected header. */
function looksSealedWith(header: object): string {
  return `ENC[${Buffer.from(JSON.stringify(header)).toString('base64url')}..aXY.Y2lwaGVy.dGFn]`;
}

describe('sealing the secrets of subscriptions', () => {
  /** A value the Java engine sealed. */
  const javaLeaf = sealedLeavesOf(JAVA_SEALED_SECRETS)[0];

  describe('the recipient side of these tests', () => {
    it('opens the secrets the Java engine sealed to the leaves they held, each of its type', () => {
      expect(unsealed(JAVA_SEALED_SECRETS)).toStrictEqual(CLEAR_SECRETS);
    });
  });

  describe('secrets the client seals', () => {
    it('open to the leaves they held, each of its type, under the same names and nesting', () => {
      expect(unsealed(sealedSecretsOf(CLEAR_SECRETS))).toStrictEqual(CLEAR_SECRETS);
    });

    it.each([
      ['a text', 'token'],
      ['an empty text', ''],
      ['a text with a quote and a backslash', 'a"b\\c'],
      ['a text that reads as JSON', '{"port":5432}'],
      ['a text that reads as a number', '42'],
      ['a whole number', 42],
      ['a negative number', -7],
      ['a decimal', 2.5],
      ['zero', 0],
      ['a number beyond the plain notation of JavaScript', 1e21],
      ['a small number', 1.5e-9],
      ['the largest number of JavaScript', Number.MAX_VALUE],
      ['true', true],
      ['false', false],
      ['null', null],
    ])('%s becomes one token that opens to the same scalar', (_description, leaf) => {
      const sealed = sealedSecretsOf({ leaf });

      expect([sealedLeavesOf(sealed).length, unsealed(sealed)]).toStrictEqual([1, { leaf }]);
    });

    it('a bigint is sealed as the number it is', () => {
      expect(unsealed(sealedSecretsOf({ leaf: 10n ** 30n }))).toStrictEqual({ leaf: 1e30 });
    });

    it('a name that names the prototype stays a name', () => {
      const secrets = JSON.parse('{"__proto__":"token","other":1}');

      const sealed = sealedSecretsOf(secrets) as object;

      expect([Object.keys(sealed), Object.getPrototypeOf(sealed), unsealed(sealed)]).toStrictEqual([
        ['__proto__', 'other'],
        Object.prototype,
        secrets,
      ]);
    });

    it('carry the protected header fields and the parts of a token of the Java engine', () => {
      const ofJava = sealedLeavesOf(JAVA_SEALED_SECRETS).map(declaredBy);

      const ofClient = sealedLeavesOf(sealedSecretsOf(CLEAR_SECRETS)).map(declaredBy);

      expect(ofClient).toStrictEqual(ofJava);
    });

    it('are sealed leaf by leaf, each under an ephemeral key of its own', () => {
      const leaves = sealedLeavesOf(sealedSecretsOf(CLEAR_SECRETS));
      const ephemeralKeys = leaves.map((leaf) => (headerOf(leaf).epk as { x: string }).x);

      expect(new Set(ephemeralKeys).size).toBe(leavesOf(CLEAR_SECRETS).length);
    });

    it('leave the other parts of the subscription and the subscription they came in untouched', () => {
      const given = subscription({ apiKey: SECRET, nested: { port: 5432 } });

      const { secrets: _sealed, ...others } = sealing.seal(given);

      expect([others, given]).toStrictEqual([
        { subject: 'alice', action: 'read', resource: 'doc-1', environment: { tenant: 'a' } },
        subscription({ apiKey: SECRET, nested: { port: 5432 } }),
      ]);
    });

    it('may be sealed to a key that holds its private part, which the client does not need', () => {
      const sealed = SubscriptionSealing.to(RECIPIENT_PRIVATE_KEY).seal(subscription({ apiKey: SECRET }));

      expect(unsealed(sealed.secrets)).toStrictEqual({ apiKey: SECRET });
    });

    it.each([
      ['secrets the Java engine sealed', JAVA_SEALED_SECRETS],
      ['secrets the client sealed before', sealedSecretsOf(CLEAR_SECRETS)],
      ['one sealed value next to clear ones', { sealed: javaLeaf, clear: 1, list: [{ deep: javaLeaf }] }],
      [
        'a token under the key id of another key',
        { other: looksSealedWith({ alg: 'ECDH-ES', enc: 'A256GCM', kid: 'another-key' }) },
      ],
      ['a text of the sealed shape that holds no token', { looksSealed: 'ENC[not a token]', apiKey: SECRET }],
    ])('%s are sealed like any other text and open to exactly what was given', (_description, given) => {
      const sealed = sealedSecretsOf(given);
      const leftAsGiven = leavesOf(sealed).filter((leaf) => leavesOf(given).includes(leaf));

      expect([leftAsGiven, unsealed(sealed)]).toStrictEqual([[], given]);
    });
  });

  describe('a subscription that is sent as given', () => {
    it.each([
      ['has no secrets', { subject: 'alice', action: 'read', resource: 'doc-1' }],
      ['has undefined secrets', subscription(undefined)],
      ['has null secrets', subscription(null)],
      ['has empty secrets', subscription({})],
    ])('%s', (_description, given) => {
      expect(sealing.seal(given)).toBe(given);
    });
  });

  describe('a sealing without the key', () => {
    const withoutKey = SubscriptionSealing.to(undefined);
    const unsealedAllowed = SubscriptionSealing.to(undefined, true);

    it.each([
      ['secrets', { apiKey: SECRET }],
      ['secrets that look sealed', JAVA_SEALED_SECRETS],
      ['a text in place of the object', SECRET],
      ['an empty array in place of the object', []],
    ])('fails a subscription that holds %s, without the secrets', (_description, secrets) => {
      expect(failureOf(() => withoutKey.seal(subscription(secrets)))).toStrictEqual(
        refusedFor(ERROR_NO_SEALING_KEY),
      );
    });

    it('fails a multi-subscription as a whole if one of its subscriptions holds secrets', () => {
      const multi = {
        subscriptions: {
          withoutSecrets: { subject: 'alice', action: 'read', resource: 'doc-1' },
          withSecrets: subscription({ apiKey: SECRET }),
        },
      };

      expect(failureOf(() => withoutKey.sealAll(multi))).toStrictEqual(refusedFor(ERROR_NO_SEALING_KEY));
    });

    it.each([
      ['has no secrets', { subject: 'alice', action: 'read', resource: 'doc-1' }],
      ['has undefined secrets', subscription(undefined)],
      ['has null secrets', subscription(null)],
      ['has empty secrets', subscription({})],
    ])('sends as given a subscription that %s, alone and in a multi-subscription', (_description, given) => {
      const multi = { subscriptions: { a: given } };

      expect([withoutKey.seal(given), withoutKey.sealAll(multi)]).toStrictEqual([given, multi]);
    });

    it('sends secrets as given if unsealed secrets are allowed', () => {
      const given = subscription({ apiKey: SECRET });
      const multi = { subscriptions: { a: given } };

      expect([unsealedAllowed.seal(given) === given, unsealedAllowed.sealAll(multi) === multi]).toStrictEqual(
        [true, true],
      );
    });
  });

  describe('a sealing with the key', () => {
    it('seals also if unsealed secrets are allowed', () => {
      const both = SubscriptionSealing.to(RECIPIENT_PUBLIC_KEY, true);

      expect(unsealed(both.seal(subscription({ apiKey: SECRET })).secrets)).toStrictEqual({ apiKey: SECRET });
    });
  });

  describe('the warning about unsealed secrets', () => {
    const noKey = undefined;

    it.each([
      ['no key, unsealed secrets allowed and TLS', noKey, true, true, WARN_UNSEALED_SECRETS_WITH_TLS],
      ['no key, unsealed secrets allowed and no TLS', noKey, true, false, WARN_UNSEALED_SECRETS_WITHOUT_TLS],
      ['no key and unsealed secrets not allowed', noKey, false, false, undefined],
      ['a key and TLS', RECIPIENT_PUBLIC_KEY, false, true, undefined],
      ['a key, unsealed secrets allowed and no TLS', RECIPIENT_PUBLIC_KEY, true, false, undefined],
    ])('for %s', (_description, key, unsealedSecretsAllowed, tls, warning) => {
      expect(SubscriptionSealing.to(key, unsealedSecretsAllowed).unsealedSecretsWarning(tls)).toBe(warning);
    });

    it('names the option that seals in both of its texts, which differ', () => {
      const texts = [WARN_UNSEALED_SECRETS_WITH_TLS, WARN_UNSEALED_SECRETS_WITHOUT_TLS];

      expect([texts.every((text) => text.includes('secretsSealingKey')), new Set(texts).size]).toStrictEqual([
        true,
        2,
      ]);
    });
  });

  describe('the key', () => {
    const { kty, crv, x, kid } = RECIPIENT_PUBLIC_KEY;

    it.each([
      ['null', null, ERROR_KEY_NOT_A_JWK],
      ['the text of a JWK', JSON.stringify(RECIPIENT_PUBLIC_KEY), ERROR_KEY_NOT_A_JWK],
      ['an array', [RECIPIENT_PUBLIC_KEY], ERROR_KEY_NOT_A_JWK],
      ['a key of another type', { kty: 'EC', crv: 'P-256', x, y: x, kid }, ERROR_KEY_NOT_X25519],
      ['a key of another curve', { kty, crv: 'Ed25519', x, kid }, ERROR_KEY_NOT_X25519],
      ['a key without a type', { crv, x, kid }, ERROR_KEY_NOT_X25519],
      ['a key without a key id', { kty, crv, x }, ERROR_KEY_WITHOUT_ID],
      ['a key with a blank key id', { kty, crv, x, kid: '  ' }, ERROR_KEY_WITHOUT_ID],
      ['a key whose key id is no text', { kty, crv, x, kid: 7 }, ERROR_KEY_WITHOUT_ID],
      ['a key without a public part', { kty, crv, kid }, ERROR_KEY_UNUSABLE],
      ['a key whose public part is too short', { kty, crv, x: 'AAAA', kid }, ERROR_KEY_UNUSABLE],
    ])('is refused when the sealing is configured: %s', (_description, key, message) => {
      expect(failureOf(() => SubscriptionSealing.to(key as unknown as SealingKey))).toStrictEqual({
        sealingFailed: false,
        message,
        repeatsTheSecret: false,
      });
    });
  });

  describe('secrets that cannot be sealed', () => {
    const holdingThemselves: Record<string, unknown> = { apiKey: SECRET };
    holdingThemselves.self = holdingThemselves;

    it.each([
      [
        'an undefined leaf',
        { apiKey: SECRET, missing: undefined },
        format(ERROR_UNSEALABLE_VALUE, 'undefined'),
      ],
      ['a function', { apiKey: SECRET, supplier: () => SECRET }, format(ERROR_UNSEALABLE_VALUE, 'function')],
      ['a symbol', { apiKey: SECRET, symbol: Symbol(SECRET) }, format(ERROR_UNSEALABLE_VALUE, 'symbol')],
      ['an error', { apiKey: SECRET, failure: new Error(SECRET) }, format(ERROR_UNSEALABLE_VALUE, 'error')],
      [
        'a leaf deep in an array that cannot be sealed',
        { apiKey: SECRET, list: [[SECRET, undefined]] },
        format(ERROR_UNSEALABLE_VALUE, 'undefined'),
      ],
      ['a number that is not a number', { count: Number.NaN }, new SaplCodecError('invalid number').message],
      [
        'an infinite number',
        { count: Number.POSITIVE_INFINITY },
        new SaplCodecError('invalid number').message,
      ],
      ['a text in place of the object', SECRET, new SaplCodecError('secrets not an object').message],
      ['an array in place of the object', [SECRET], new SaplCodecError('secrets not an object').message],
      ['secrets that hold themselves', holdingThemselves, new SaplCodecError('too deep').message],
    ])('%s fails the call with the reason and without the secrets', (_description, secrets, reason) => {
      expect(failureOf(() => sealing.seal(subscription(secrets)))).toStrictEqual(refusedFor(reason));
    });

    it('a key that agrees on no shared secret fails the call', () => {
      const lowOrderPoint = Buffer.alloc(32).toString('base64url');
      const toLowOrderPoint = SubscriptionSealing.to({ ...RECIPIENT_PUBLIC_KEY, x: lowOrderPoint });

      expect(failureOf(() => toLowOrderPoint.seal(subscription({ apiKey: SECRET })))).toStrictEqual(
        refusedFor(ERROR_CANNOT_SEAL),
      );
    });
  });

  describe('a multi-subscription', () => {
    it('leaves with the secrets of every subscription sealed under its id', () => {
      const secrets = { a: CLEAR_SECRETS, b: { token: SECRET } };

      const sealed = sealing.sealAll({
        subscriptions: { a: subscription(secrets.a), b: subscription(secrets.b) },
      });

      expect(
        Object.fromEntries(
          Object.entries(sealed.subscriptions).map(([id, each]) => [id, unsealed(each.secrets)]),
        ),
      ).toStrictEqual(secrets);
    });

    it('keeps the subscriptions without secrets and seals the others, also those that look sealed', () => {
      const withoutSecrets = { subject: 'alice', action: 'read', resource: 'doc-1' };
      const emptySecrets = subscription({});

      const sealed = sealing.sealAll({
        subscriptions: {
          withoutSecrets,
          emptySecrets,
          looksSealed: subscription(JAVA_SEALED_SECRETS),
          clear: subscription({ token: SECRET }),
        },
      });

      expect([
        sealed.subscriptions.withoutSecrets === withoutSecrets,
        sealed.subscriptions.emptySecrets === emptySecrets,
        unsealed(sealed.subscriptions.looksSealed.secrets),
        unsealed(sealed.subscriptions.clear.secrets),
      ]).toStrictEqual([true, true, JAVA_SEALED_SECRETS, { token: SECRET }]);
    });

    it('keeps an id that names the prototype as an id', () => {
      const subscriptions = JSON.parse('{"__proto__":{"subject":"alice","secrets":{"token":"t"}}}');

      const sealed = sealing.sealAll({ subscriptions }).subscriptions;

      expect([Object.keys(sealed), unsealed(Object.values(sealed)[0].secrets)]).toStrictEqual([
        ['__proto__'],
        { token: 't' },
      ]);
    });

    it('fails as a whole if the secrets of one subscription cannot be sealed', () => {
      const multi = {
        subscriptions: {
          sealable: subscription({ token: SECRET }),
          unsealable: subscription({ token: SECRET, missing: undefined }),
        },
      };

      expect(failureOf(() => sealing.sealAll(multi))).toStrictEqual(
        refusedFor(format(ERROR_UNSEALABLE_VALUE, 'undefined')),
      );
    });
  });
});
