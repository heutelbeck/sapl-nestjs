import { Logger } from '@nestjs/common';
import { format, isDeepStrictEqual } from 'node:util';
import { Observable, type Subscription } from 'rxjs';

type Handler = {
  onNext: (payload: { data?: Buffer }, isComplete: boolean) => void;
  onError: (error: Error) => void;
  onComplete: () => void;
  onExtension: () => void;
};

interface SentRequest {
  readonly route: string;
  readonly data: Buffer;
  readonly handler: Handler;
}

/** A connection that records the requests sent on it. A request for one answer is answered at once. */
class RecordingRSocket {
  readonly requests: SentRequest[] = [];
  private readonly closeListeners: ((error?: Error) => void)[] = [];

  constructor(readonly dataMimeType: string) {}

  requestResponse(payload: { data: Buffer; metadata: Buffer }, handler: Handler): { cancel: () => void } {
    this.requests.push({ route: payload.metadata.toString('utf8'), data: payload.data, handler });
    queueMicrotask(() => handler.onNext({}, true));
    return { cancel: () => undefined };
  }

  requestStream(
    payload: { data: Buffer; metadata: Buffer },
    _requestN: number,
    handler: Handler,
  ): { cancel: () => void } {
    this.requests.push({ route: payload.metadata.toString('utf8'), data: payload.data, handler });
    const refusal = streamRefusal;
    if (refusal !== undefined) {
      queueMicrotask(() => handler.onError(refusal));
    }
    return { cancel: () => undefined };
  }

  onClose(listener: (error?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    for (const listener of this.closeListeners) {
      listener();
    }
  }
}

const connections: RecordingRSocket[] = [];

/** The error frame the PDP answers every stream with, if it refuses them. */
let streamRefusal: Error | undefined;

jest.mock('@rsocket/core', () => ({
  ...jest.requireActual('@rsocket/core'),
  RSocketConnector: jest.fn().mockImplementation((config: { setup: { dataMimeType: string } }) => ({
    connect: () => {
      const socket = new RecordingRSocket(config.setup.dataMimeType);
      connections.push(socket);
      return Promise.resolve(socket);
    },
  })),
}));

import { ErrorCodes, RSocketError } from '@rsocket/core';
import { PdpService } from '../../lib/pdp.service';
import { SaplBinaryCodec } from '../../lib/transport/codec/SaplBinaryCodec';
import { SaplProtoCodec } from '../../lib/transport/codec/SaplProtoCodec';
import {
  ERROR_HTTP_WITHOUT_TLS,
  HttpPdpClient,
  WARN_HTTP_WITHOUT_TLS,
} from '../../lib/transport/HttpPdpClient';
import type { PdpClient } from '../../lib/transport/PdpClient';
import {
  ERROR_RSOCKET_WITHOUT_TLS,
  RsocketPdpClient,
  WARN_RSOCKET_WITHOUT_TLS,
} from '../../lib/transport/RsocketPdpClient';
import {
  ERROR_KEY_WITHOUT_ID,
  ERROR_NO_SEALING_KEY,
  ERROR_SECRETS_NOT_SEALABLE,
  SecretSealingError,
  WARN_UNSEALED_SECRETS_WITH_TLS,
  WARN_UNSEALED_SECRETS_WITHOUT_TLS,
  type SealingKey,
} from '../../lib/transport/sealing/SubscriptionSealing';
import type { AuthorizationSubscription, MultiAuthorizationSubscription } from '../../lib/types';
import {
  CLEAR_SECRETS,
  JAVA_SEALED_SECRETS,
  RECIPIENT_PUBLIC_KEY,
  isSealedLeaf,
  leavesOf,
  unsealed,
} from './SealedSecrets';

/** A secret no log line and no failure may repeat. */
const SECRET = 'top-secret-value';

/** The marker every sealed value begins with. */
const TOKEN_MARKER = 'ENC[';

/** A value the Java engine sealed. */
const JAVA_LEAF = leavesOf(JAVA_SEALED_SECRETS).filter(isSealedLeaf)[0];

const HOST = 'localhost';
const HTTP_PORT = 8443;
const RSOCKET_PORT = 7000;
const TLS_URL = `https://${HOST}:${HTTP_PORT}`;
const PLAIN_URL = `http://${HOST}:${HTTP_PORT}`;

const UNSEALED_WARNINGS = [WARN_UNSEALED_SECRETS_WITH_TLS, WARN_UNSEALED_SECRETS_WITHOUT_TLS];

const MULTI_ROUTE = /multi/;

/** More subscriptions than any request of these tests holds. */
const MAX_SUBSCRIPTIONS = 16;

/** Longer than the delay before a stream is opened again. */
const RECONNECT_WAIT_MS = 60;

const RETRY_DELAY_MS = 5;

/** Statuses with which a node over HTTP refuses a request, for clear text secrets with 400. */
const NODE_ERROR_STATUSES = [400, 401, 403, 500];

/** Codes of the error frames with which a node over RSocket refuses a request. */
const NODE_ERROR_CODES = [ErrorCodes.INVALID, ErrorCodes.REJECTED, ErrorCodes.APPLICATION_ERROR];

const INDETERMINATE = { decision: 'INDETERMINATE' };

/** Lets the client run until it waits for the PDP again. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const reconnected = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, RECONNECT_WAIT_MS));

function subscription(secrets: unknown): AuthorizationSubscription {
  return { subject: 'alice', action: 'read', resource: 'doc-1', secrets };
}

const secretsOf = (sent: AuthorizationSubscription): unknown => sent.secrets;

/** How the client of a test is configured. Its connection has TLS unless the test says otherwise. */
interface Setup {
  readonly secretsSealingKey?: SealingKey;
  readonly allowUnsealedSubscriptionSecrets?: boolean;
  readonly allowInsecureConnections?: boolean;
  readonly withoutTls?: boolean;
}

const SEALING: Setup = { secretsSealingKey: RECIPIENT_PUBLIC_KEY };

/** A transport whose requests the test reads instead of a PDP. */
interface Wire {
  readonly name: string;
  /** What building a client without TLS fails with. */
  readonly withoutTlsError: string;
  /** What a client that may connect without TLS warns of when it is built. */
  readonly withoutTlsWarning: string;
  start(): void;
  stop(): Promise<void>;
  client(setup?: Setup): PdpClient;
  /** The service of a module that is configured for this transport. */
  service(setup?: Setup): PdpService;
  /** The secrets of the subscriptions of every request that was sent, request by request. */
  sentSecrets(): unknown[][];
  /** Ends the stream that was opened first, as a lost connection does. */
  loseStream(): void;
  /** The ways the PDP of this transport refuses a stream, by name. Each makes it refuse every stream from then on. */
  readonly refusals: Record<string, () => void>;
}

function httpWire(): Wire {
  const originalFetch = globalThis.fetch;
  const bodies: { url: string; body: string }[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let refusedWithStatus: number | undefined;

  const respond = (url: string, init: { body: string }): Promise<unknown> => {
    bodies.push({ url, body: init.body });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(controller);
      },
    });
    const status = refusedWithStatus ?? 200;
    return Promise.resolve({
      ok: refusedWithStatus === undefined,
      status,
      statusText: refusedWithStatus === undefined ? 'OK' : 'Refused',
      body,
      text: async () => '{}',
      json: async () => ({ decision: 'PERMIT' }),
    });
  };

  return {
    name: 'HTTP',
    withoutTlsError: format(ERROR_HTTP_WITHOUT_TLS, PLAIN_URL),
    withoutTlsWarning: format(WARN_HTTP_WITHOUT_TLS, PLAIN_URL),
    start() {
      globalThis.fetch = respond as unknown as typeof fetch;
    },
    async stop() {
      globalThis.fetch = originalFetch;
      bodies.length = 0;
      streams.length = 0;
      refusedWithStatus = undefined;
    },
    client: ({ withoutTls, ...options } = {}) =>
      new HttpPdpClient({
        baseUrl: withoutTls ? PLAIN_URL : TLS_URL,
        streamingRetryBaseDelay: RETRY_DELAY_MS,
        streamingRetryMaxDelay: RETRY_DELAY_MS,
        ...options,
      }),
    service: ({ withoutTls, ...options } = {}) =>
      new PdpService({ baseUrl: withoutTls ? PLAIN_URL : TLS_URL, ...options }),
    sentSecrets: () =>
      bodies.map(({ url, body }) => {
        const sent = JSON.parse(body);
        return MULTI_ROUTE.test(url)
          ? Object.values<AuthorizationSubscription>(sent).map(secretsOf)
          : [secretsOf(sent)];
      }),
    loseStream: () => streams[0].close(),
    refusals: Object.fromEntries(
      NODE_ERROR_STATUSES.map((status) => [
        `the status ${status}`,
        () => {
          refusedWithStatus = status;
        },
      ]),
    ),
  };
}

function rsocketWire(payloadFormat: 'binary' | 'protobuf'): Wire {
  const codec = payloadFormat === 'binary' ? new SaplBinaryCodec() : new SaplProtoCodec();
  const clients: RsocketPdpClient[] = [];
  const services: PdpService[] = [];

  return {
    name: `RSocket in ${payloadFormat}`,
    withoutTlsError: format(ERROR_RSOCKET_WITHOUT_TLS, HOST, RSOCKET_PORT),
    withoutTlsWarning: format(WARN_RSOCKET_WITHOUT_TLS, HOST, RSOCKET_PORT),
    start() {
      connections.length = 0;
      streamRefusal = undefined;
    },
    async stop() {
      await Promise.all(clients.splice(0).map((client) => client.close()));
      await Promise.all(services.splice(0).map((service) => service.onModuleDestroy()));
    },
    client({ withoutTls, ...options } = {}) {
      const client = new RsocketPdpClient({
        host: HOST,
        port: RSOCKET_PORT,
        format: payloadFormat,
        timeoutMs: 1000,
        streamingRetryBaseDelayMs: RETRY_DELAY_MS,
        streamingRetryMaxDelayMs: RETRY_DELAY_MS,
        tls: withoutTls ? undefined : {},
        ...options,
      });
      clients.push(client);
      return client;
    },
    service({ withoutTls, ...options } = {}) {
      const service = new PdpService({
        transport: 'rsocket',
        baseUrl: TLS_URL,
        rsocketPort: RSOCKET_PORT,
        rsocketFormat: payloadFormat,
        tls: withoutTls ? undefined : {},
        ...options,
      });
      services.push(service);
      return service;
    },
    sentSecrets: () =>
      connections.flatMap((connection) =>
        connection.requests.map(({ route, data }) =>
          MULTI_ROUTE.test(route)
            ? Object.values(codec.decodeMultiSubscription(data, MAX_SUBSCRIPTIONS).subscriptions).map(
                secretsOf,
              )
            : [secretsOf(codec.decodeSubscription(data))],
        ),
      ),
    loseStream: () => connections[0].requests[0].handler.onError(new Error('Connection lost.')),
    refusals: Object.fromEntries(
      NODE_ERROR_CODES.map((code) => [
        `an error frame with the code ${ErrorCodes[code]}`,
        () => {
          streamRefusal = new RSocketError(code, 'Refused.');
        },
      ]),
    ),
  };
}

/** A request of the client with the given secrets. A multi-subscription holds them under two ids. */
interface Route {
  readonly name: string;
  readonly subscriptions: number;
  request(client: PdpClient, secrets: unknown): Promise<unknown> | Observable<unknown>;
}

const multi = (secrets: unknown) => ({
  subscriptions: { a: subscription(secrets), b: subscription(secrets) },
});

/** A request for a stream of decisions, with what it gives when the PDP refuses it. */
interface StreamRoute extends Route {
  readonly refused: unknown[];
  request(client: PdpClient, secrets: unknown): Observable<unknown>;
}

const STREAMS: StreamRoute[] = [
  {
    name: 'decide',
    subscriptions: 1,
    refused: [INDETERMINATE],
    request: (client, secrets) => client.decide(subscription(secrets)),
  },
  {
    name: 'multiDecide',
    subscriptions: 2,
    refused: [
      { subscriptionId: 'a', decision: INDETERMINATE },
      { subscriptionId: 'b', decision: INDETERMINATE },
    ],
    request: (client, secrets) => client.multiDecide(multi(secrets)),
  },
  {
    name: 'multiDecideAll',
    subscriptions: 2,
    refused: [{ decisions: { a: INDETERMINATE, b: INDETERMINATE } }],
    request: (client, secrets) => client.multiDecideAll(multi(secrets)),
  },
];

const ROUTES: Route[] = [
  {
    name: 'decideOnce',
    subscriptions: 1,
    request: (client, secrets) => client.decideOnce(subscription(secrets)),
  },
  {
    name: 'multiDecideAllOnce',
    subscriptions: 2,
    request: (client, secrets) => client.multiDecideAllOnce(multi(secrets)),
  },
  ...STREAMS,
];

const named = (routes: Route[]): [string, Route][] => routes.map((route) => [route.name, route]);

/** The requests that carry a multi-subscription. */
const MULTI_ROUTES: [
  string,
  (client: PdpClient, subscriptions: MultiAuthorizationSubscription) => unknown,
][] = [
  ['multiDecideAllOnce', (client, subscriptions) => client.multiDecideAllOnce(subscriptions)],
  ['multiDecide', (client, subscriptions) => client.multiDecide(subscriptions)],
  ['multiDecideAll', (client, subscriptions) => client.multiDecideAll(subscriptions)],
];

/** What a request fails with whose secrets a client without the key may not send. */
const NO_KEY_FAILURE = {
  sealingFailed: true,
  message: format(ERROR_SECRETS_NOT_SEALABLE, ERROR_NO_SEALING_KEY),
};

const WIRES: [string, Wire][] = [httpWire(), rsocketWire('binary'), rsocketWire('protobuf')].map((wire) => [
  wire.name,
  wire,
]);

describe.each(WIRES)('secrets of subscriptions over %s', (_name, wire) => {
  let streams: Subscription[];
  let logged: jest.SpyInstance[];
  let warned: jest.SpyInstance;

  /** Makes the request and lets the client send it. A stream stays open until the test ends. */
  async function send(route: Route, client: PdpClient, secrets: unknown): Promise<void> {
    const outcome = route.request(client, secrets);
    if (outcome instanceof Observable) {
      streams.push(outcome.subscribe());
    } else {
      await outcome;
    }
    await settle();
  }

  /** What the call failed with, or undefined if it did not fail. */
  async function failureOf(call: () => unknown): Promise<unknown> {
    try {
      await call();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  /** Whether the call failed as a sealing fails, and with which message. */
  async function sealingFailureOf(call: () => unknown): Promise<object> {
    const failure = await failureOf(call);
    return {
      sealingFailed: failure instanceof SecretSealingError,
      message: failure instanceof Error ? failure.message : undefined,
    };
  }

  const linesOf = (levels: jest.SpyInstance[]): string[] =>
    levels.flatMap((level) => level.mock.calls.map((line) => line.map(String).join(' ')));

  const logLines = (): string[] => linesOf(logged);

  const warnings = (): string[] => linesOf([warned]);

  const unsealedWarnings = (): string[] => warnings().filter((line) => UNSEALED_WARNINGS.includes(line));

  beforeEach(() => {
    streams = [];
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    logged = [
      warned,
      ...(['log', 'debug', 'verbose', 'error'] as const).map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
      ),
    ];
    wire.start();
  });

  afterEach(async () => {
    streams.forEach((stream) => stream.unsubscribe());
    await wire.stop();
    jest.restoreAllMocks();
  });

  describe('of a client that seals', () => {
    it.each(named(ROUTES))('%s sends every leaf sealed for the PDP', async (_route, route) => {
      await send(route, wire.client(SEALING), CLEAR_SECRETS);

      expect(wire.sentSecrets().map((request) => request.map((secrets) => unsealed(secrets)))).toStrictEqual([
        Array(route.subscriptions).fill(CLEAR_SECRETS),
      ]);
    });

    it.each(named(ROUTES))(
      '%s fails the call and sends nothing, also not later, if the secrets cannot be sealed',
      async (_route, route) => {
        const client = wire.client(SEALING);

        const failure = await failureOf(() => route.request(client, { apiKey: SECRET, missing: undefined }));
        await reconnected();

        expect([failure instanceof SecretSealingError, wire.sentSecrets()]).toStrictEqual([true, []]);
      },
    );

    it.each(named(STREAMS))(
      '%s sends the same sealed secrets again when its stream is opened again',
      async (_route, route) => {
        await send(route, wire.client(SEALING), { apiKey: SECRET });

        wire.loseStream();
        await reconnected();

        const requests = wire.sentSecrets();
        expect([
          requests.length,
          requests[1],
          requests.flat().map((secrets) => unsealed(secrets)),
        ]).toStrictEqual([2, requests[0], Array(2 * route.subscriptions).fill({ apiKey: SECRET })]);
      },
    );

    it.each([
      ['every value looks sealed', JAVA_SEALED_SECRETS],
      ['one value looks sealed', { sealed: JAVA_LEAF, clear: 1 }],
    ])(
      'secrets of which %s are sealed like any other and open to exactly what was given',
      async (_description, given) => {
        await send(ROUTES[0], wire.client(SEALING), given);

        expect(
          wire.sentSecrets().map((request) => request.map((secrets) => unsealed(secrets))),
        ).toStrictEqual([[given]]);
      },
    );

    it('seals also if unsealed secrets are allowed, and does not warn of unsealed secrets', async () => {
      const client = wire.client({ ...SEALING, allowUnsealedSubscriptionSecrets: true });

      await send(ROUTES[0], client, { apiKey: SECRET });

      expect([
        wire.sentSecrets().map((request) => request.map((secrets) => unsealed(secrets))),
        unsealedWarnings(),
      ]).toStrictEqual([[[{ apiKey: SECRET }]], []]);
    });

    it('neither the secrets nor their tokens are logged, sent or refused', async () => {
      const client = wire.client(SEALING);
      const failures: unknown[] = [];
      for (const route of ROUTES) {
        await send(route, client, { apiKey: SECRET });
        failures.push(await failureOf(() => route.request(client, { apiKey: SECRET, missing: undefined })));
      }

      const telling = [...logLines(), ...failures.map(String)].filter(
        (line) => line.includes(SECRET) || line.includes(TOKEN_MARKER),
      );

      expect([failures.every((failure) => failure instanceof SecretSealingError), telling]).toStrictEqual([
        true,
        [],
      ]);
    });
  });

  describe('of a client without the key', () => {
    it.each(named(ROUTES))('%s fails the call and sends nothing, also not later', async (_route, route) => {
      const client = wire.client();

      const failure = await sealingFailureOf(() => route.request(client, { apiKey: SECRET }));
      await reconnected();

      expect([failure, wire.sentSecrets()]).toStrictEqual([NO_KEY_FAILURE, []]);
    });

    it.each(MULTI_ROUTES)(
      '%s fails the call and sends nothing, also not later, if one of its subscriptions holds secrets',
      async (_route, request) => {
        const client = wire.client();
        const subscriptions = {
          withoutSecrets: subscription(undefined),
          withSecrets: subscription({ apiKey: SECRET }),
        };

        const failure = await sealingFailureOf(() => request(client, { subscriptions }));
        await reconnected();

        expect([failure, wire.sentSecrets()]).toStrictEqual([NO_KEY_FAILURE, []]);
      },
    );

    it.each(named(ROUTES))('%s sends a subscription that holds no secrets', async (_route, route) => {
      const client = wire.client();

      await send(route, client, undefined);
      await send(route, client, {});

      expect(wire.sentSecrets().length).toBe(2);
    });

    it('neither a failure nor a log line repeats the secrets, and unsealed secrets are not warned of', async () => {
      const client = wire.client();
      const failures: unknown[] = [];
      for (const route of ROUTES) {
        failures.push(await failureOf(() => route.request(client, { apiKey: SECRET })));
      }

      const telling = [...logLines(), ...failures.map(String)].filter((line) => line.includes(SECRET));

      expect([
        failures.map((failure) => failure instanceof SecretSealingError),
        telling,
        unsealedWarnings(),
      ]).toStrictEqual([ROUTES.map(() => true), [], []]);
    });
  });

  describe('of a client without the key that may send secrets unsealed', () => {
    it.each(named(ROUTES))('%s sends the secrets as given', async (_route, route) => {
      const secrets = { apiKey: SECRET, nested: { port: 5432 } };

      await send(route, wire.client({ allowUnsealedSubscriptionSecrets: true }), secrets);

      expect(wire.sentSecrets()).toStrictEqual([Array(route.subscriptions).fill(secrets)]);
    });

    it.each([
      ['with TLS that others on the way may end', false, WARN_UNSEALED_SECRETS_WITH_TLS],
      ['without TLS that everyone on the way can read them', true, WARN_UNSEALED_SECRETS_WITHOUT_TLS],
    ])(
      'the client warns %s, once when it is built and for no request',
      async (_description, withoutTls, warning) => {
        const client = wire.client({
          allowUnsealedSubscriptionSecrets: true,
          withoutTls,
          allowInsecureConnections: withoutTls,
        });
        const whenBuilt = unsealedWarnings();
        for (const route of ROUTES) {
          await send(route, client, { apiKey: SECRET });
        }

        expect([whenBuilt, unsealedWarnings()]).toStrictEqual([[warning], [warning]]);
      },
    );

    it.each(
      STREAMS.flatMap((route) =>
        Object.keys(wire.refusals).map((refusal): [string, string, StreamRoute] => [
          route.name,
          refusal,
          route,
        ]),
      ),
    )(
      '%s that the PDP refuses with %s gives INDETERMINATE, stays open and sends the same secrets again',
      async (_route, refusal, route) => {
        wire.refusals[refusal]();
        const decisions: unknown[] = [];
        let ended = false;
        const stream = route.request(wire.client({ allowUnsealedSubscriptionSecrets: true }), {
          apiKey: SECRET,
        });
        streams.push(
          stream.subscribe({
            next: (decision) => decisions.push(decision),
            error: () => (ended = true),
            complete: () => (ended = true),
          }),
        );

        await reconnected();

        const requests = wire.sentSecrets();
        expect({
          ended,
          firstDecisions: decisions.slice(0, route.refused.length),
          onlyIndeterminate: decisions.every((decision) =>
            route.refused.some((refused) => isDeepStrictEqual(refused, decision)),
          ),
          sentAgain: requests.length > 1,
          secretsOfEveryRequest: [...new Set(requests.map((secrets) => JSON.stringify(secrets)))],
        }).toStrictEqual({
          ended: false,
          firstDecisions: route.refused,
          onlyIndeterminate: true,
          sentAgain: true,
          secretsOfEveryRequest: [JSON.stringify(Array(route.subscriptions).fill({ apiKey: SECRET }))],
        });
      },
    );
  });

  describe('of the service of a module', () => {
    it('are sent with every leaf sealed for the PDP with the option secretsSealingKey', async () => {
      await wire.service(SEALING).decideOnce(subscription(CLEAR_SECRETS));
      await settle();

      expect(wire.sentSecrets().map((request) => request.map((secrets) => unsealed(secrets)))).toStrictEqual([
        [CLEAR_SECRETS],
      ]);
    });

    it('fail the call and are not sent without the key', async () => {
      const service = wire.service();

      const failure = await sealingFailureOf(() => service.decideOnce(subscription({ apiKey: SECRET })));
      await settle();

      expect([failure, wire.sentSecrets()]).toStrictEqual([NO_KEY_FAILURE, []]);
    });

    it('are sent as given with the option allowUnsealedSubscriptionSecrets, which is warned of', async () => {
      const service = wire.service({ allowUnsealedSubscriptionSecrets: true });

      await service.decideOnce(subscription({ apiKey: SECRET }));
      await settle();

      expect([wire.sentSecrets(), unsealedWarnings()]).toStrictEqual([
        [[{ apiKey: SECRET }]],
        [WARN_UNSEALED_SECRETS_WITH_TLS],
      ]);
    });
  });

  describe.each([
    ['client', (setup: Setup): unknown => wire.client(setup)],
    ['service of a module', (setup: Setup): unknown => wire.service(setup)],
  ])('the connection of a %s to the PDP', (_built, build) => {
    const withoutTlsWarnings = (): string[] => warnings().filter((line) => line === wire.withoutTlsWarning);

    it('without TLS fails the build', () => {
      expect(() => build({ withoutTls: true })).toThrow(wire.withoutTlsError);
    });

    it('without TLS fails the build also if only unsealed secrets are allowed', () => {
      expect(() => build({ withoutTls: true, allowUnsealedSubscriptionSecrets: true })).toThrow(
        wire.withoutTlsError,
      );
    });

    it('without TLS is accepted with the option allowInsecureConnections and warned of once', () => {
      build({ withoutTls: true, allowInsecureConnections: true });

      expect(withoutTlsWarnings()).toStrictEqual([wire.withoutTlsWarning]);
    });

    it('with TLS is not warned of, with or without the option allowInsecureConnections', () => {
      build({});
      build({ allowInsecureConnections: true });

      expect(withoutTlsWarnings()).toStrictEqual([]);
    });
  });

  it.each([
    ['client', (setup: Setup): unknown => wire.client(setup)],
    ['service of a module', (setup: Setup): unknown => wire.service(setup)],
  ])('a key that cannot seal for a PDP is refused when the %s is built', (_built, build) => {
    const { kid: _kid, ...withoutKeyId } = RECIPIENT_PUBLIC_KEY;

    expect(() => build({ secretsSealingKey: withoutKeyId as SealingKey })).toThrow(ERROR_KEY_WITHOUT_ID);
  });
});
