import { Logger } from '@nestjs/common';
import { ErrorCodes, RSocket, RSocketConnector, RSocketError } from '@rsocket/core';
import {
  WellKnownMimeType,
  encodeBearerAuthMetadata,
  encodeSimpleAuthMetadata,
} from '@rsocket/composite-metadata';
import { TcpClientTransport } from '@rsocket/tcp-client';
import * as tls from 'node:tls';
import * as net from 'node:net';
import { format, isDeepStrictEqual } from 'node:util';
import { distinctUntilChanged, Observable, retry, timer } from 'rxjs';
import type {
  AuthorizationDecision,
  AuthorizationSubscription,
  IdentifiableAuthorizationDecision,
  MultiAuthorizationDecision,
  MultiAuthorizationSubscription,
} from '../types';
import { SAPL_BINARY_MIME_TYPE, SaplBinaryCodec } from './codec/SaplBinaryCodec';
import { SAPL_PROTOBUF_MIME_TYPE, SaplProtoCodec } from './codec/SaplProtoCodec';
import type { PdpClient } from './PdpClient';
import { SubscriptionSealing, type SealingKey } from './sealing/SubscriptionSealing';
import type { TlsConfig } from './TlsConfig';
import { PDP_ROUTE } from '../sapl.constants';

const DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000;
const DEFAULT_KEEPALIVE_LIFETIME_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
// Consecutive reconnect attempts at or beyond this count are logged at ERROR so a
// sustained outage is alertable, while the client keeps retrying forever.
const RETRY_ESCALATION_THRESHOLD = 5;

export const ERROR_RSOCKET_FORMAT_UNKNOWN =
  "RsocketPdpClient does not know the payload format '%s'. Configure auto, binary or protobuf.";
const ERROR_RSOCKET_HOST_REQUIRED = 'RsocketPdpClient requires a non-empty host.';
const ERROR_RSOCKET_PORT_REQUIRED = 'RsocketPdpClient requires a positive port number.';
const ERROR_RSOCKET_AUTH_CONFLICT =
  'RSocket auth conflict: configure at most one of basic / apiKey / oauth2.';
export const ERROR_RSOCKET_WITHOUT_TLS =
  'The RSocket connection to the PDP at %s:%d has no TLS, which protects neither subscriptions nor decisions. Configure tls, or set allowInsecureConnections to accept the risk.';

export const WARN_FALLBACK_TO_PROTOBUF =
  'The PDP refused the SAPL binary format. This client speaks protobuf to it from now on.';
export const WARN_RSOCKET_WITHOUT_TLS =
  'The RSocket connection to the PDP at %s:%d has no TLS, as allowInsecureConnections permits. Everyone on the network path can read and change subscriptions and decisions. Configure tls in production.';

/** An encoding of the payloads of a connection, which the SETUP frame names as the data MIME type. */
type WireFormat = 'binary' | 'protobuf';

/**
 * The payload format of the RSocket transport. `auto` speaks the SAPL binary
 * format and falls back to protobuf, once and for the lifetime of the client,
 * if the node refuses the binary format. `binary` and `protobuf` speak that
 * format only.
 */
export type RsocketPayloadFormat = 'auto' | WireFormat;

const PAYLOAD_FORMATS: readonly RsocketPayloadFormat[] = ['auto', 'binary', 'protobuf'];

/** What the transport needs of a codec: subscriptions out, decisions in. */
interface WireCodec {
  encodeSubscription(subscription: AuthorizationSubscription): Buffer;
  encodeMultiSubscription(subscription: MultiAuthorizationSubscription): Buffer;
  decodeDecision(payload: Buffer): AuthorizationDecision;
  decodeIdentifiableDecision(payload: Buffer): IdentifiableAuthorizationDecision;
  decodeMultiDecision(payload: Buffer): MultiAuthorizationDecision;
}

const CODECS: Readonly<Record<WireFormat, WireCodec>> = {
  binary: new SaplBinaryCodec(),
  protobuf: new SaplProtoCodec(),
};

const MIME_TYPES: Readonly<Record<WireFormat, string>> = {
  binary: SAPL_BINARY_MIME_TYPE,
  protobuf: SAPL_PROTOBUF_MIME_TYPE,
};

/**
 * An open connection, the format its SETUP named, and what is known of the
 * node from it: whether it answered a request, which shows that it reads the
 * format, whether it refused the format, and whether the connection ended.
 */
interface Connection {
  readonly socket: RSocket;
  readonly format: WireFormat;
  /** Lets the client open a new connection for the next call. */
  readonly forget: () => void;
  answered: boolean;
  formatRefused: boolean;
  closed: boolean;
}

/** A request in the format of a connection. */
type Request = (format: WireFormat) => Buffer;

/** Reads an answer with the codec of the connection it arrived on. */
type Decoder<TOut> = (codec: WireCodec, raw: Buffer) => TOut;

/** The answer to a request, or the error the node refused it with. */
type Outcome<TOut> = { readonly answer: TOut } | { readonly error: Error };

type Cancellable = { cancel: () => void };

/** The payload of an answer without data. */
const NO_BYTES = Buffer.alloc(0);

export interface RsocketPdpClientOptions {
  readonly host: string;
  readonly port: number;
  readonly basic?: { readonly username: string; readonly password: string };
  readonly apiKey?: string;
  readonly oauth2Token?: () => Promise<string>;
  readonly keepAliveIntervalMs?: number;
  readonly keepAliveLifetimeMs?: number;
  /**
   * Per-request timeout in milliseconds. Bounds `requestResponse` calls
   * that would otherwise hang forever on a stalled server. Defaults to
   * 5000ms.
   */
  readonly timeoutMs?: number;
  /**
   * Optional TLS configuration. Without this the client is refused unless
   * `allowInsecureConnections` is set.
   */
  readonly tls?: TlsConfig;
  /** Base delay (ms) for the streaming reconnect backoff. */
  readonly streamingRetryBaseDelayMs?: number;
  /** Maximum delay (ms) the streaming reconnect backoff caps at. */
  readonly streamingRetryMaxDelayMs?: number;
  /**
   * The payload format. Defaults to `auto`: the SAPL binary format, and
   * protobuf for a node that refuses it. A SAPL Node before 5.0.0 reads
   * protobuf only.
   */
  readonly format?: RsocketPayloadFormat;
  /**
   * The public X25519 key of the PDP as a JWK with a key id. When set, the
   * secrets of each subscription are sealed to this key before they are sent,
   * so only the PDP can read them. Every value is taken as clear text and
   * sealed. Without the key a subscription that holds secrets fails the call
   * and is not sent.
   */
  readonly secretsSealingKey?: SealingKey;
  /**
   * Lets secrets leave as given if there is no `secretsSealingKey`. Named
   * after the setting `allow-unsealed-subscription-secrets` a node needs to
   * accept them. The client warns once when it is built. Off by default.
   */
  readonly allowUnsealedSubscriptionSecrets?: boolean;
  /**
   * Lets the client be built for a connection without TLS, on which everyone
   * on the network path can read and change subscriptions and decisions. The
   * client warns once when it is built. Off by default.
   */
  readonly allowInsecureConnections?: boolean;
}

/**
 * RSocket transport against a SAPL Node listening on its RSocket port. The
 * route of a request is its metadata. Credentials, when configured, travel in
 * the SETUP frame. The connection is opened lazily on the first call and kept
 * until it ends. The call after that opens a new one. Calls issued while a
 * connection is being opened wait for it.
 * <p>
 * The payloads are in the SAPL binary format or in protobuf, which the data
 * MIME type of the SETUP frame names. A client that may fall back decides
 * once whether the node reads the binary format. The node does not if it
 * refuses the SETUP as unsupported, or refuses a request as invalid before
 * the connection answered any, as a node does that reads protobuf whatever
 * the data MIME type. The refused request is sent again on a connection in
 * protobuf, and every later connection is opened in protobuf.
 */
export class RsocketPdpClient implements PdpClient {
  private readonly logger = new Logger(RsocketPdpClient.name);
  private readonly keepAliveInterval: number;
  private readonly keepAliveLifetime: number;
  private readonly timeoutMs: number;
  private readonly retryBaseDelay: number;
  private readonly retryMaxDelay: number;
  private readonly format: RsocketPayloadFormat;
  private readonly sealing: SubscriptionSealing;
  private binaryRefused = false;
  private connection: Promise<Connection> | null = null;

  constructor(private readonly options: RsocketPdpClientOptions) {
    if (!options.host || options.host.trim() === '') {
      throw new Error(ERROR_RSOCKET_HOST_REQUIRED);
    }
    if (!options.port || options.port <= 0) {
      throw new Error(ERROR_RSOCKET_PORT_REQUIRED);
    }
    const configuredAuthSources = [options.basic, options.apiKey, options.oauth2Token].filter(
      (value) => value !== undefined,
    ).length;
    if (configuredAuthSources > 1) {
      throw new Error(ERROR_RSOCKET_AUTH_CONFLICT);
    }
    const protectedByTls = options.tls !== undefined;
    if (!protectedByTls) {
      if (!options.allowInsecureConnections) {
        throw new Error(format(ERROR_RSOCKET_WITHOUT_TLS, options.host, options.port));
      }
      this.logger.warn(format(WARN_RSOCKET_WITHOUT_TLS, options.host, options.port));
    }
    this.format = options.format ?? 'auto';
    if (!PAYLOAD_FORMATS.includes(this.format)) {
      throw new Error(format(ERROR_RSOCKET_FORMAT_UNKNOWN, this.format));
    }
    this.sealing = SubscriptionSealing.to(
      options.secretsSealingKey,
      options.allowUnsealedSubscriptionSecrets,
    );
    const unsealedSecretsWarning = this.sealing.unsealedSecretsWarning(protectedByTls);
    if (unsealedSecretsWarning !== undefined) {
      this.logger.warn(unsealedSecretsWarning);
    }
    this.keepAliveInterval = options.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.keepAliveLifetime = options.keepAliveLifetimeMs ?? DEFAULT_KEEPALIVE_LIFETIME_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryBaseDelay = options.streamingRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelay = options.streamingRetryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  }

  async decideOnce(subscription: AuthorizationSubscription): Promise<AuthorizationDecision> {
    return this.requestResponseOnce(
      PDP_ROUTE.DECIDE_ONCE,
      this.requestOfSubscription(subscription),
      (codec, data) => codec.decodeDecision(data),
      { decision: 'INDETERMINATE' },
      'decideOnce',
    );
  }

  decide(subscription: AuthorizationSubscription): Observable<AuthorizationDecision> {
    return this.requestStreamObs<AuthorizationDecision>(
      PDP_ROUTE.DECIDE,
      this.requestOfSubscription(subscription),
      (codec, data) => codec.decodeDecision(data),
      () => [{ decision: 'INDETERMINATE' }],
      'decide',
    );
  }

  async multiDecideAllOnce(
    subscription: MultiAuthorizationSubscription,
  ): Promise<MultiAuthorizationDecision> {
    return this.requestResponseOnce(
      PDP_ROUTE.MULTI_DECIDE_ALL_ONCE,
      this.requestOfSubscriptions(subscription),
      (codec, data) => codec.decodeMultiDecision(data),
      { decisions: {} },
      'multiDecideAllOnce',
    );
  }

  multiDecide(subscription: MultiAuthorizationSubscription): Observable<IdentifiableAuthorizationDecision> {
    return this.requestStreamObs<IdentifiableAuthorizationDecision>(
      PDP_ROUTE.MULTI_DECIDE,
      this.requestOfSubscriptions(subscription),
      (codec, data) => codec.decodeIdentifiableDecision(data),
      () =>
        Object.keys(subscription.subscriptions).map((id) => ({
          subscriptionId: id,
          decision: { decision: 'INDETERMINATE' },
        })),
      'multiDecide',
    );
  }

  multiDecideAll(subscription: MultiAuthorizationSubscription): Observable<MultiAuthorizationDecision> {
    return this.requestStreamObs<MultiAuthorizationDecision>(
      PDP_ROUTE.MULTI_DECIDE_ALL,
      this.requestOfSubscriptions(subscription),
      (codec, data) => codec.decodeMultiDecision(data),
      () => [
        {
          decisions: Object.fromEntries(
            Object.keys(subscription.subscriptions).map((id) => [id, { decision: 'INDETERMINATE' }]),
          ),
        },
      ],
      'multiDecideAll',
    );
  }

  /** The request of a subscription, with its secrets sealed if the client seals. */
  private requestOfSubscription(subscription: AuthorizationSubscription): Request {
    const sealed = this.sealing.seal(subscription);
    return this.requestOf((codec) => codec.encodeSubscription(sealed));
  }

  /** The request of a multi-subscription, with the secrets of each subscription sealed if the client seals. */
  private requestOfSubscriptions(subscriptions: MultiAuthorizationSubscription): Request {
    const sealed = this.sealing.sealAll(subscriptions);
    return this.requestOf((codec) => codec.encodeMultiSubscription(sealed));
  }

  /**
   * A request that is encoded once for each format it is sent in. Encoding it
   * here, in the format the next connection speaks, refuses a subscription
   * that has no wire form before anything is sent.
   */
  private requestOf(encode: (codec: WireCodec) => Buffer): Request {
    const encoded = new Map<WireFormat, Buffer>();
    const inFormat = (wireFormat: WireFormat): Buffer => {
      let data = encoded.get(wireFormat);
      if (data === undefined) {
        data = encode(CODECS[wireFormat]);
        encoded.set(wireFormat, data);
      }
      return data;
    };
    inFormat(this.nextFormat());
    return inFormat;
  }

  /** The format the next connection is opened in. */
  private nextFormat(): WireFormat {
    return this.format === 'protobuf' || this.binaryRefused ? 'protobuf' : 'binary';
  }

  /**
   * Whether a failure on the connection can still show that the node does not
   * read the binary format: the client may fall back, and the node has not
   * answered a request of the connection.
   */
  private mayRefuseBinary(connection: Connection): boolean {
    return this.format === 'auto' && connection.format === 'binary' && !connection.answered;
  }

  /**
   * Whether a failed request shows that the node does not read the binary
   * format of its connection: the node refused the SETUP as unsupported, or
   * the request as invalid before it answered any. A refused SETUP ends the
   * connection. Its requests fail first and without the reason, which the
   * connection is told right after, so this is asked a microtask later.
   */
  private refusesBinary(connection: Connection, error: Error): boolean {
    return (
      this.mayRefuseBinary(connection) &&
      (connection.formatRefused || (error instanceof RSocketError && error.code === ErrorCodes.INVALID))
    );
  }

  /**
   * Speaks protobuf from now on and ends the connection on which the node
   * refused the binary format, so that the next one is opened in protobuf.
   */
  private fallBack(refused: Connection): void {
    if (!this.binaryRefused) {
      this.binaryRefused = true;
      this.logger.warn(WARN_FALLBACK_TO_PROTOBUF);
    }
    refused.formatRefused = true;
    refused.forget();
    if (!refused.closed) {
      refused.socket.close();
    }
  }

  /**
   * Shared requestResponse path used by decideOnce + multiDecideAllOnce.
   * Connects, sends, awaits exactly one payload (or timeout), decodes,
   * fail-closes to the supplied fallback on any failure. A request on which
   * the node refused the binary format is sent again in protobuf.
   */
  private async requestResponseOnce<TOut>(
    route: string,
    request: Request,
    decoder: Decoder<TOut>,
    fallback: TOut,
    label: string,
  ): Promise<TOut> {
    try {
      const connection = await this.connect();
      const outcome = await this.exchange(connection, route, request, decoder, fallback, label);
      if (!('error' in outcome)) {
        return outcome.answer;
      }
      if (this.refusesBinary(connection, outcome.error)) {
        this.fallBack(connection);
        return await this.requestResponseOnce(route, request, decoder, fallback, label);
      }
      this.logger.error(`RSocket ${label} error: ${outcome.error.message}`);
      return fallback;
    } catch (error) {
      this.logger.error(`RSocket ${label} transport failure: ${String(error)}`);
      return fallback;
    }
  }

  /**
   * One request and its answer on a connection, bounded by the timeout. An
   * answer that cannot be read and a timeout are the fallback. A refusal by
   * the node is handed back as the error it is.
   */
  private async exchange<TOut>(
    connection: Connection,
    route: string,
    request: Request,
    decoder: Decoder<TOut>,
    fallback: TOut,
    label: string,
  ): Promise<Outcome<TOut>> {
    const metadata = await this.buildMetadata(route);
    let cancellable: Cancellable | null = null;
    const operation = new Promise<Outcome<TOut>>((resolve) => {
      cancellable = connection.socket.requestResponse(
        { data: request(connection.format), metadata },
        {
          onNext: (payload, _isComplete) => {
            connection.answered = true;
            try {
              resolve({ answer: decoder(CODECS[connection.format], payload.data ?? NO_BYTES) });
            } catch (error) {
              this.logger.error(`RSocket ${label} decode failure: ${String(error)}`);
              resolve({ answer: fallback });
            }
          },
          onError: (error) => resolve({ error }),
          onComplete: () => undefined,
          onExtension: () => undefined,
        },
      );
    });
    return this.withTimeout(operation, () => cancellable?.cancel(), label, { answer: fallback });
  }

  /**
   * Shared requestStream path used by decide + multiDecide + multiDecideAll.
   * Cold Observable that connects + subscribes on each subscription;
   * unsubscribing the consumer cancels the underlying RSocket stream.
   * `fallbackOnError` (when defined) is emitted before the error to
   * keep fail-closed callers from seeing a missing terminal value.
   */
  private requestStreamObs<TOut>(
    route: string,
    request: Request,
    decoder: Decoder<TOut>,
    fallback: () => TOut[],
    label: string,
  ): Observable<TOut> {
    // Subscription. Never terminates on a transport error or a server-side stream
    // completion: emits INDETERMINATE and reconnects with bounded exponential
    // backoff, forever. Ends only when the consumer unsubscribes. One INDETERMINATE
    // per outage (distinctUntilChanged).
    const singleAttempt$ = new Observable<TOut>((subscriber) => {
      let cancellable: Cancellable | null = null;
      let cancelled = false;
      let firstDecisionSeen = false;
      let firstDecisionTimer: NodeJS.Timeout | undefined;
      const clearFirstDecisionTimer = (): void => {
        if (firstDecisionTimer !== undefined) {
          clearTimeout(firstDecisionTimer);
          firstDecisionTimer = undefined;
        }
      };
      const fail = (cause: unknown): void => {
        clearFirstDecisionTimer();
        for (const value of fallback()) subscriber.next(value);
        subscriber.error(new Error(`RSocket ${label} stream interrupted`, { cause }));
      };
      // First-decision timeout (CR-11): a server whose RSocket layer is healthy
      // (keepalive acked) but that never produces the first decision frame must
      // fail closed and reconnect rather than hang the consumer forever. Only the
      // first decision is bounded; later decisions stream without a per-item bound.
      firstDecisionTimer = setTimeout(() => {
        if (!firstDecisionSeen) {
          fail(new Error(`RSocket ${label} no decision within ${this.timeoutMs}ms`));
        }
      }, this.timeoutMs);
      const openStream = (): void => {
        this.connect()
          .then(async (connection) => {
            if (cancelled) return;
            const metadata = await this.buildMetadata(route);
            // A stream on which the node refused the binary format is opened again
            // in protobuf at once. The consumer sees no decision in between.
            const failOrFallBack = (error: Error): void => {
              if (cancelled) return;
              if (this.refusesBinary(connection, error)) {
                this.fallBack(connection);
                openStream();
              } else {
                fail(error);
              }
            };
            cancellable = connection.socket.requestStream(
              { data: request(connection.format), metadata },
              0x7fffffff,
              {
                onNext: (payload, isComplete) => {
                  connection.answered = true;
                  firstDecisionSeen = true;
                  clearFirstDecisionTimer();
                  try {
                    // A decision without bytes is a decision: indeterminate in both formats.
                    subscriber.next(decoder(CODECS[connection.format], payload.data ?? NO_BYTES));
                  } catch (error) {
                    // Decode-failure substitution (CR-14): emit INDETERMINATE for the
                    // single undecodable frame and keep the same stream alive instead
                    // of tearing it down and reconnecting.
                    this.logger.error(`RSocket ${label} decode failure: ${String(error)}`);
                    for (const value of fallback()) subscriber.next(value);
                  }
                  if (isComplete) fail(new Error(`RSocket ${label} stream ended`));
                },
                onError: (error) => {
                  if (this.mayRefuseBinary(connection)) {
                    queueMicrotask(() => failOrFallBack(error));
                  } else {
                    fail(error);
                  }
                },
                onComplete: () => fail(new Error(`RSocket ${label} stream ended`)),
                onExtension: () => undefined,
              },
            );
          })
          .catch((error: unknown) => fail(error));
      };
      openStream();
      return () => {
        cancelled = true;
        clearFirstDecisionTimer();
        cancellable?.cancel();
      };
    });
    return singleAttempt$.pipe(
      retry({
        count: Infinity,
        delay: (_error, retryCount) => {
          const baseDelay = Math.min(this.retryBaseDelay * Math.pow(2, retryCount - 1), this.retryMaxDelay);
          const delay = Math.round(baseDelay * (0.5 + Math.random() * 0.5));
          const message = `RSocket ${label} connection lost, reconnecting in ${delay}ms (attempt ${retryCount}).`;
          // Escalate WARN -> ERROR once a sustained outage crosses the threshold (CR-10).
          if (retryCount >= RETRY_ESCALATION_THRESHOLD) {
            this.logger.error(message);
          } else {
            this.logger.warn(message);
          }
          return timer(delay);
        },
      }),
      distinctUntilChanged<TOut>(isDeepStrictEqual),
    );
  }

  async close(): Promise<void> {
    if (this.connection === null) return;
    const pending = this.connection;
    this.connection = null;
    try {
      const connection = await pending;
      if (!connection.closed) {
        connection.socket.close();
      }
    } catch {
      /* socket never opened; nothing to release */
    }
  }

  /**
   * The open connection, or a new one if there is none. A connection that
   * could not be opened or that ended is forgotten, so that the next call
   * opens a new one instead of failing on the old one for ever.
   */
  private connect(): Promise<Connection> {
    if (this.connection !== null) {
      return this.connection;
    }
    const forget = (): void => {
      if (this.connection === fresh) {
        this.connection = null;
      }
    };
    const fresh: Promise<Connection> = this.open(forget).catch((error: unknown) => {
      forget();
      throw error;
    });
    this.connection = fresh;
    return fresh;
  }

  private async open(forget: () => void): Promise<Connection> {
    const wireFormat = this.nextFormat();
    const setupMetadata = await this.buildSetupAuthMetadata();
    // Match the auth MIME only when auth is configured. Otherwise advertise
    // a neutral MIME so a future drift in conditional builds cannot
    // accidentally send a stray byte buffer under the auth MIME.
    const setup =
      setupMetadata !== null
        ? {
            dataMimeType: MIME_TYPES[wireFormat],
            metadataMimeType: WellKnownMimeType.MESSAGE_RSOCKET_AUTHENTICATION.string,
            keepAlive: this.keepAliveInterval,
            lifetime: this.keepAliveLifetime,
            payload: { data: Buffer.alloc(0), metadata: setupMetadata },
          }
        : {
            dataMimeType: MIME_TYPES[wireFormat],
            metadataMimeType: WellKnownMimeType.APPLICATION_PROTOBUF.string,
            keepAlive: this.keepAliveInterval,
            lifetime: this.keepAliveLifetime,
          };
    const connector = new RSocketConnector({
      transport: this.buildTransport(),
      setup,
    });
    const connection: Connection = {
      socket: await connector.connect(),
      format: wireFormat,
      forget,
      answered: false,
      formatRefused: false,
      closed: false,
    };
    connection.socket.onClose((error) => {
      connection.closed = true;
      if (error instanceof RSocketError && error.code === ErrorCodes.UNSUPPORTED_SETUP) {
        connection.formatRefused = true;
      }
      forget();
    });
    return connection;
  }

  private buildTransport(): TcpClientTransport {
    const connectionOptions: net.NetConnectOpts = {
      host: this.options.host,
      port: this.options.port,
    };
    if (!this.options.tls) {
      return new TcpClientTransport({ connectionOptions });
    }
    const tlsConfig = this.options.tls;
    return new TcpClientTransport({
      connectionOptions,
      socketCreator: () =>
        tls.connect({
          host: this.options.host,
          port: this.options.port,
          ca: tlsConfig.ca,
          cert: tlsConfig.cert,
          key: tlsConfig.key,
          servername: this.options.host,
          rejectUnauthorized: tlsConfig.rejectUnauthorized ?? true,
        }),
    });
  }

  private buildMetadata(route: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from(route, 'utf8'));
  }

  /**
   * Bound a requestResponse with a timeout. The connection may stay alive
   * via keepAlive while the server never produces a response frame; without
   * this guard the caller hangs. On timeout the stream is cancelled and the
   * fail-closed fallback resolves.
   */
  private async withTimeout<T>(
    operation: Promise<T>,
    cancel: () => void,
    label: string,
    fallback?: T,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        cancel();
        this.logger.error(`RSocket ${label} timed out after ${this.timeoutMs}ms`);
        if (fallback !== undefined) {
          resolve(fallback);
        } else {
          resolve({ decision: 'INDETERMINATE' } as T);
        }
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async buildSetupAuthMetadata(): Promise<Buffer | null> {
    if (this.options.basic) {
      return encodeSimpleAuthMetadata(this.options.basic.username, this.options.basic.password);
    }
    if (this.options.apiKey) {
      return encodeBearerAuthMetadata(Buffer.from(this.options.apiKey, 'utf8'));
    }
    if (this.options.oauth2Token) {
      const token = await this.options.oauth2Token();
      return encodeBearerAuthMetadata(Buffer.from(token, 'utf8'));
    }
    return null;
  }
}
