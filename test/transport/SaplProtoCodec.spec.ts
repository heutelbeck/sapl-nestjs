import { loadSync, Reader, type Type } from 'protobufjs';
import { resolve } from 'node:path';
import { SaplProtoCodec } from '../../lib/transport/codec/SaplProtoCodec';

/**
 * The secrets of a subscription travel as an `ObjectValue` message, as the
 * schema declares. A PDP refuses a subscription whose secrets are encoded any
 * other way, so these tests inspect the produced bytes instead of trusting a
 * codec-only round trip.
 */
describe('SaplProtoCodec secrets on the wire', () => {
  const SECRETS_FIELD = 5;
  const OBJECT_FIELDS_TAG = 0x0a;
  const subscription = { subject: 'alice', action: 'read', resource: 'document' };

  let subscriptionType: Type;
  let multiSubscriptionType: Type;
  let codec: SaplProtoCodec;

  beforeAll(() => {
    const loaded = loadSync(resolve(__dirname, 'proto/sapl_types.proto'));
    subscriptionType = loaded.lookupType('io.sapl.api.proto.AuthorizationSubscription');
    multiSubscriptionType = loaded.lookupType('io.sapl.api.proto.MultiAuthorizationSubscription');
  });

  beforeEach(() => {
    codec = new SaplProtoCodec();
  });

  const payloadOfSecretsField = (bytes: Uint8Array): Uint8Array | undefined => {
    const reader = Reader.create(bytes);
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      if (tag >>> 3 === SECRETS_FIELD) {
        return reader.bytes();
      }
      reader.skipType(tag & 7);
    }
    return undefined;
  };

  it('encodes secrets as an object message', () => {
    const bytes = codec.encodeSubscription({ ...subscription, secrets: { apiKey: 's3cr3t', port: 5432 } });

    expect(subscriptionType.decode(bytes).toJSON().secrets).toEqual({
      fields: { apiKey: { textValue: 's3cr3t' }, port: { numberValue: '5432' } },
    });
    expect(payloadOfSecretsField(bytes)?.[0]).toBe(OBJECT_FIELDS_TAG);
  });

  it('omits the secrets field when the subscription has no secrets', () => {
    const bytes = codec.encodeSubscription(subscription);

    expect(payloadOfSecretsField(bytes)).toBeUndefined();
  });

  it.each([
    ['a string', 'token'],
    ['a number', 42],
    ['an array', ['token']],
    ['null', null],
  ])('refuses secrets that are %s', (_label, secrets) => {
    expect(() => codec.encodeSubscription({ ...subscription, secrets })).toThrow(
      'The secrets of an authorization subscription must be an object.',
    );
  });

  it('encodes the secrets of every subscription of a multi-subscription as an object message', () => {
    const bytes = codec.encodeMultiSubscription({
      subscriptions: { first: { ...subscription, secrets: { apiKey: 's3cr3t' } }, second: subscription },
    });

    const decoded = multiSubscriptionType.decode(bytes).toJSON() as {
      subscriptions: { subscriptionId: string; subscription: { secrets?: unknown } }[];
    };
    const secretsById = Object.fromEntries(
      decoded.subscriptions.map((entry) => [entry.subscriptionId, entry.subscription.secrets]),
    );
    expect(secretsById).toEqual({
      first: { fields: { apiKey: { textValue: 's3cr3t' } } },
      second: undefined,
    });
  });
});

/**
 * The codec reads and writes the wire form without the schema. These tests
 * hold it against a reader and a writer that are generated from the schema,
 * which a round trip through the codec alone cannot replace.
 */
describe('SaplProtoCodec and the schema', () => {
  let subscriptionType: Type;
  let decisionType: Type;
  let multiDecisionType: Type;
  const codec = new SaplProtoCodec();

  beforeAll(() => {
    const loaded = loadSync(resolve(__dirname, 'proto/sapl_types.proto'));
    subscriptionType = loaded.lookupType('io.sapl.api.proto.AuthorizationSubscription');
    decisionType = loaded.lookupType('io.sapl.api.proto.AuthorizationDecision');
    multiDecisionType = loaded.lookupType('io.sapl.api.proto.MultiAuthorizationDecision');
  });

  it.each([
    ['a text', 'anonymous', { textValue: 'anonymous' }],
    ['a number', 42, { numberValue: '42' }],
    ['a fraction', 2.5, { numberValue: '2.5' }],
    ['true', true, { boolValue: true }],
    ['null', null, { nullValue: {} }],
    ['an error', new Error('Boom.'), { errorValue: { message: 'Boom.' } }],
    [
      'an object',
      { name: 'alice', age: 30 },
      { objectValue: { fields: { name: { textValue: 'alice' }, age: { numberValue: '30' } } } },
    ],
    [
      'an array',
      ['read', undefined],
      { arrayValue: { elements: [{ textValue: 'read' }, { undefinedValue: true }] } },
    ],
  ])('the schema reads %s as the codec wrote it', (_label, value, message) => {
    const bytes = codec.encodeSubscription({ subject: value });

    expect(subscriptionType.decode(bytes).toJSON()).toEqual({ subject: message });
  });

  it('the codec reads a decision as the schema wrote it', () => {
    const bytes = decisionType
      .encode(
        decisionType.create({
          decision: 2,
          obligations: { elements: [{ objectValue: { fields: { type: { textValue: 'log' } } } }] },
          advice: { elements: [{ numberValue: '2.5' }, { boolValue: false }] },
          resource: { arrayValue: { elements: [{ nullValue: {} }, { errorValue: { message: 'Boom.' } }] } },
        }),
      )
      .finish();

    expect(codec.decodeDecision(Buffer.from(bytes))).toStrictEqual({
      decision: 'DENY',
      obligations: [{ type: 'log' }],
      advice: [2.5, false],
      resource: [null, new Error('Boom.')],
    });
  });

  it('the codec reads a multi-decision as the schema wrote it', () => {
    const bytes = multiDecisionType
      .encode(multiDecisionType.create({ decisions: { a: { decision: 1 }, b: { decision: 4 } } }))
      .finish();

    expect(codec.decodeMultiDecision(Buffer.from(bytes))).toStrictEqual({
      decisions: { a: { decision: 'PERMIT' }, b: { decision: 'SUSPEND' } },
    });
  });
});
