import { Logger } from '@nestjs/common';
import { format } from 'node:util';

type Handler = {
  onNext: (payload: { data?: Buffer }, isComplete: boolean) => void;
  onError: (error: Error) => void;
  onComplete: () => void;
  onExtension: () => void;
};

interface SentRequest {
  readonly data: Buffer;
  readonly handler: Handler;
}

/**
 * A connection a test controls: it records the requests sent on it and lets
 * the test answer, refuse and close as a node would.
 */
class FakeRSocket {
  readonly requests: SentRequest[] = [];
  closed = false;
  private readonly closeListeners: ((error?: Error) => void)[] = [];

  constructor(readonly dataMimeType: string) {}

  requestResponse(payload: { data: Buffer }, handler: Handler): { cancel: () => void } {
    this.requests.push({ data: payload.data, handler });
    return { cancel: () => undefined };
  }

  requestStream(payload: { data: Buffer }, _requestN: number, handler: Handler): { cancel: () => void } {
    this.requests.push({ data: payload.data, handler });
    return { cancel: () => undefined };
  }

  onClose(listener: (error?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  close(error?: Error): void {
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener(error);
    }
  }

  /** The node ends the connection: the requests it carried fail first, then the reason is told. */
  endedByNode(reason: Error): void {
    for (const request of this.requests) {
      request.handler.onError(new Error(`Closed. Original cause [${String(reason)}].`));
    }
    this.close(reason);
  }
}

const connections: FakeRSocket[] = [];

jest.mock('@rsocket/core', () => ({
  ...jest.requireActual('@rsocket/core'),
  RSocketConnector: jest.fn().mockImplementation((config: { setup: { dataMimeType: string } }) => ({
    connect: () => {
      const socket = new FakeRSocket(config.setup.dataMimeType);
      connections.push(socket);
      return Promise.resolve(socket);
    },
  })),
}));

import { ErrorCodes, RSocketError } from '@rsocket/core';
import { SaplBinaryCodec } from '../../lib/transport/codec/SaplBinaryCodec';
import { SaplProtoCodec } from '../../lib/transport/codec/SaplProtoCodec';
import {
  ERROR_RSOCKET_FORMAT_UNKNOWN,
  RsocketPdpClient,
  WARN_FALLBACK_TO_PROTOBUF,
  type RsocketPayloadFormat,
} from '../../lib/transport/RsocketPdpClient';
import type { AuthorizationDecision } from '../../lib/types';

const BINARY_MIME_TYPE = 'application/vnd.sapl.binary';
const PROTOBUF_MIME_TYPE = 'application/binary';

const SUBSCRIPTION = { subject: 'alice', action: 'read', resource: 'doc-1' };
const PERMIT: AuthorizationDecision = { decision: 'PERMIT' };
const DENY: AuthorizationDecision = { decision: 'DENY' };
const INDETERMINATE: AuthorizationDecision = { decision: 'INDETERMINATE' };

const binary = new SaplBinaryCodec();
const protobuf = new SaplProtoCodec();

const unsupportedSetup = (): Error =>
  new RSocketError(ErrorCodes.UNSUPPORTED_SETUP, 'Unsupported data MIME type.');
const invalid = (): Error => new RSocketError(ErrorCodes.INVALID, 'Bad request.');

/** Lets the client run until it waits for the node again. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function newClient(format?: RsocketPayloadFormat): RsocketPdpClient {
  return new RsocketPdpClient({
    host: 'localhost',
    port: 7000,
    format,
    tls: {},
    timeoutMs: 1000,
    streamingRetryBaseDelayMs: 5,
    streamingRetryMaxDelayMs: 5,
  });
}

function answer(connection: FakeRSocket, payload: Buffer, request = connection.requests.length - 1): void {
  connection.requests[request].handler.onNext({ data: payload }, true);
}

function refuse(connection: FakeRSocket, error: Error, request = connection.requests.length - 1): void {
  connection.requests[request].handler.onError(error);
}

interface Stream {
  readonly emissions: AuthorizationDecision[];
  readonly unsubscribe: () => void;
}

function open(client: RsocketPdpClient): Stream {
  const emissions: AuthorizationDecision[] = [];
  const subscription = client.decide(SUBSCRIPTION).subscribe((decision) => emissions.push(decision));
  return { emissions, unsubscribe: () => subscription.unsubscribe() };
}

describe('RsocketPdpClient payload format', () => {
  let warn: jest.SpyInstance;
  let clients: RsocketPdpClient[];

  const client = (format?: RsocketPayloadFormat): RsocketPdpClient => {
    const created = newClient(format);
    clients.push(created);
    return created;
  };

  const mimeTypes = (): string[] => connections.map((connection) => connection.dataMimeType);

  beforeEach(() => {
    connections.length = 0;
    clients = [];
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await Promise.all(clients.map((created) => created.close()));
    jest.restoreAllMocks();
  });

  describe('selection', () => {
    it.each([
      ['by default', undefined],
      ['when it may fall back', 'auto' as const],
      ['when it speaks nothing else', 'binary' as const],
    ])('the client speaks the SAPL binary format %s', async (_description, format) => {
      const decision = client(format).decideOnce(SUBSCRIPTION);
      await settle();
      const sent = connections[0].requests[0].data;
      answer(connections[0], binary.encodeDecision(DENY));

      expect([mimeTypes(), sent, await decision]).toStrictEqual([
        [BINARY_MIME_TYPE],
        binary.encodeSubscription(SUBSCRIPTION),
        DENY,
      ]);
    });

    it('a client told to speak protobuf never tries the binary format', async () => {
      const decision = client('protobuf').decideOnce(SUBSCRIPTION);
      await settle();
      const sent = connections[0].requests[0].data;
      answer(connections[0], protobuf.encodeDecision(DENY));

      expect([mimeTypes(), sent, await decision]).toStrictEqual([
        [PROTOBUF_MIME_TYPE],
        protobuf.encodeSubscription(SUBSCRIPTION),
        DENY,
      ]);
    });

    it('a format the client does not know is refused when the client is built', () => {
      const unknown = 'json' as RsocketPayloadFormat;

      expect(() => newClient(unknown)).toThrow(format(ERROR_RSOCKET_FORMAT_UNKNOWN, unknown));
    });

    it('a multi-subscription and its decisions travel in the format of the connection', async () => {
      const subscriptions = { subscriptions: { a: SUBSCRIPTION } };
      const decisions = { decisions: { a: PERMIT } };

      const decision = client().multiDecideAllOnce(subscriptions);
      await settle();
      const sent = connections[0].requests[0].data;
      answer(connections[0], binary.encodeMultiDecision(decisions));

      expect([sent, await decision]).toStrictEqual([
        binary.encodeMultiSubscription(subscriptions),
        decisions,
      ]);
    });
  });

  describe('a node that does not read the binary format', () => {
    it('refuses the SETUP: the request is sent again in protobuf and answered', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      connections[0].endedByNode(unsupportedSetup());
      await settle();
      const sentAgain = connections[1].requests[0].data;
      answer(connections[1], protobuf.encodeDecision(PERMIT));

      expect([mimeTypes(), sentAgain, await decision]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
        protobuf.encodeSubscription(SUBSCRIPTION),
        PERMIT,
      ]);
    });

    it('refuses the first request as invalid: the connection is replaced by one in protobuf', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      refuse(connections[0], invalid());
      await settle();
      answer(connections[1], protobuf.encodeDecision(PERMIT));

      expect([mimeTypes(), connections[0].closed, await decision]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
        true,
        PERMIT,
      ]);
    });

    it('is spoken to in protobuf for as long as the client lives, on new connections too', async () => {
      const falling = client();
      const first = falling.decideOnce(SUBSCRIPTION);
      await settle();
      connections[0].endedByNode(unsupportedSetup());
      await settle();
      answer(connections[1], protobuf.encodeDecision(PERMIT));
      await first;
      connections[1].close();

      const second = falling.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[2], protobuf.encodeDecision(DENY));

      expect([mimeTypes(), await second]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE, PROTOBUF_MIME_TYPE],
        DENY,
      ]);
    });

    it('is warned about once, however many requests it refused', async () => {
      const falling = client();
      const decisions = [falling.decideOnce(SUBSCRIPTION), falling.decideOnce(SUBSCRIPTION)];
      await settle();
      connections[0].endedByNode(unsupportedSetup());
      await settle();
      answer(connections[1], protobuf.encodeDecision(PERMIT), 0);
      answer(connections[1], protobuf.encodeDecision(DENY), 1);

      expect([mimeTypes(), await Promise.all(decisions), warn.mock.calls]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
        [PERMIT, DENY],
        [[WARN_FALLBACK_TO_PROTOBUF]],
      ]);
    });

    it('opens a stream again in protobuf without a decision in between', async () => {
      const stream = open(client());
      await settle();
      connections[0].endedByNode(unsupportedSetup());
      await settle();
      connections[1].requests[0].handler.onNext({ data: protobuf.encodeDecision(PERMIT) }, false);
      stream.unsubscribe();

      expect([mimeTypes(), stream.emissions]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
        [PERMIT],
      ]);
    });

    it('opens a stream it refused as invalid again in protobuf without a decision in between', async () => {
      const stream = open(client());
      await settle();
      refuse(connections[0], invalid());
      await settle();
      connections[1].requests[0].handler.onNext({ data: protobuf.encodeDecision(DENY) }, false);
      stream.unsubscribe();

      expect([mimeTypes(), connections[0].closed, stream.emissions]).toStrictEqual([
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
        true,
        [DENY],
      ]);
    });
  });

  describe('failures that are no refusal of the format', () => {
    it('a request refused as invalid after the connection answered is indeterminate', async () => {
      const speaking = client();
      const first = speaking.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[0], binary.encodeDecision(PERMIT));
      await first;

      const second = speaking.decideOnce(SUBSCRIPTION);
      await settle();
      refuse(connections[0], invalid());

      expect([await second, mimeTypes(), warn.mock.calls]).toStrictEqual([
        INDETERMINATE,
        [BINARY_MIME_TYPE],
        [],
      ]);
    });

    it.each([
      ['a SETUP rejected for its credentials', ErrorCodes.REJECTED_SETUP],
      ['a connection error', ErrorCodes.CONNECTION_ERROR],
    ])(
      '%s is indeterminate and the next request tries the binary format again',
      async (_description, code) => {
        const failing = client();
        const first = failing.decideOnce(SUBSCRIPTION);
        await settle();
        connections[0].endedByNode(new RSocketError(code, 'Refused.'));
        const failed = await first;

        const second = failing.decideOnce(SUBSCRIPTION);
        await settle();
        answer(connections[1], binary.encodeDecision(PERMIT));

        expect([failed, await second, mimeTypes()]).toStrictEqual([
          INDETERMINATE,
          PERMIT,
          [BINARY_MIME_TYPE, BINARY_MIME_TYPE],
        ]);
      },
    );

    it('a request rejected by the node is indeterminate, as secrets in clear text are', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      refuse(connections[0], new RSocketError(ErrorCodes.REJECTED, 'Refused.'));

      expect([await decision, mimeTypes()]).toStrictEqual([INDETERMINATE, [BINARY_MIME_TYPE]]);
    });

    it('a request refused in protobuf after the fallback is indeterminate and is not sent a third time', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      refuse(connections[0], invalid());
      await settle();
      refuse(connections[1], invalid());

      expect([await decision, mimeTypes()]).toStrictEqual([
        INDETERMINATE,
        [BINARY_MIME_TYPE, PROTOBUF_MIME_TYPE],
      ]);
    });

    it('a decision that is not in the format of the connection is indeterminate', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[0], protobuf.encodeDecision(PERMIT));

      expect(await decision).toStrictEqual(INDETERMINATE);
    });

    it('a stream refused as invalid after its first decision turns indeterminate and is opened again', async () => {
      const stream = open(client());
      await settle();
      connections[0].requests[0].handler.onNext({ data: binary.encodeDecision(PERMIT) }, false);
      refuse(connections[0], invalid());
      await new Promise((resolve) => setTimeout(resolve, 20));
      stream.unsubscribe();

      expect([stream.emissions, connections[0].requests.length, mimeTypes()]).toStrictEqual([
        [PERMIT, INDETERMINATE],
        2,
        [BINARY_MIME_TYPE],
      ]);
    });
  });

  describe('a decision without bytes', () => {
    it.each([
      ['the binary format', 'binary' as const, binary],
      ['protobuf', 'protobuf' as const, protobuf],
    ])(
      'in a stream in %s is the indeterminate decision it stands for',
      async (_description, format, codec) => {
        const stream = open(client(format));
        await settle();
        const handler = connections[0].requests[0].handler;
        handler.onNext({ data: codec.encodeDecision(PERMIT) }, false);
        handler.onNext({}, false);
        handler.onNext({ data: codec.encodeDecision(DENY) }, false);
        stream.unsubscribe();

        expect(stream.emissions).toStrictEqual([PERMIT, INDETERMINATE, DENY]);
      },
    );

    it('as the answer to a request is indeterminate', async () => {
      const decision = client().decideOnce(SUBSCRIPTION);
      await settle();
      connections[0].requests[0].handler.onNext({}, true);

      expect(await decision).toStrictEqual(INDETERMINATE);
    });
  });

  describe('a client that speaks one format only', () => {
    it.each([
      ['its SETUP is refused', (connection: FakeRSocket) => connection.endedByNode(unsupportedSetup())],
      ['its first request is refused as invalid', (connection: FakeRSocket) => refuse(connection, invalid())],
    ])(
      'in the binary format is indeterminate when %s and never speaks protobuf',
      async (_description, fail) => {
        const decision = client('binary').decideOnce(SUBSCRIPTION);
        await settle();
        fail(connections[0]);

        expect([await decision, mimeTypes(), warn.mock.calls]).toStrictEqual([
          INDETERMINATE,
          [BINARY_MIME_TYPE],
          [],
        ]);
      },
    );

    it('in protobuf is indeterminate when its first request is refused as invalid', async () => {
      const decision = client('protobuf').decideOnce(SUBSCRIPTION);
      await settle();
      refuse(connections[0], invalid());

      expect([await decision, mimeTypes()]).toStrictEqual([INDETERMINATE, [PROTOBUF_MIME_TYPE]]);
    });
  });

  describe('a connection that ended', () => {
    it('is replaced by a new one for the next request', async () => {
      const recovering = client();
      const first = recovering.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[0], binary.encodeDecision(PERMIT));
      await first;
      connections[0].close();

      const second = recovering.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[1], binary.encodeDecision(DENY));

      expect([await second, connections.length]).toStrictEqual([DENY, 2]);
    });

    it('fails the request it carried as indeterminate and the next request is answered', async () => {
      const recovering = client();
      const lost = recovering.decideOnce(SUBSCRIPTION);
      await settle();
      connections[0].endedByNode(new Error('Connection reset.'));
      const failed = await lost;

      const next = recovering.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[1], binary.encodeDecision(PERMIT));

      expect([failed, await next]).toStrictEqual([INDETERMINATE, PERMIT]);
    });

    it('is not closed a second time when the client is closed', async () => {
      const closing = client();
      const first = closing.decideOnce(SUBSCRIPTION);
      await settle();
      answer(connections[0], binary.encodeDecision(PERMIT));
      await first;
      const close = jest.spyOn(connections[0], 'close');
      connections[0].close();
      close.mockClear();

      await closing.close();

      expect(close).not.toHaveBeenCalled();
    });
  });
});
