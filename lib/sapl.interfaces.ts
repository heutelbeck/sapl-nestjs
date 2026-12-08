import { ModuleMetadata } from '@nestjs/common';
import { ClsModuleOptions } from 'nestjs-cls';
import type { RsocketPayloadFormat } from './transport/RsocketPdpClient';
import type { SealingKey } from './transport/sealing/SubscriptionSealing';
import type { TlsConfig } from './transport/TlsConfig';
import type { OAuth2TokenProviderOptions } from './transport/auth/OAuth2TokenProvider';

export interface SaplModuleOptions {
  /**
   * Which transport the PDP client uses. Defaults to `'http'` for backward
   * compatibility with 1.x. Set to `'rsocket'` to opt into the high-throughput
   * binary protocol against a SAPL Node listening on its RSocket port.
   */
  transport?: 'http' | 'rsocket';
  /** Base URL of the SAPL PDP server (e.g., 'https://localhost:8443') for the HTTP transport. */
  baseUrl: string;
  /** RSocket host. Defaults to the hostname extracted from `baseUrl`. Only used when `transport: 'rsocket'`. */
  rsocketHost?: string;
  /** RSocket TCP port. Defaults to 7000. Only used when `transport: 'rsocket'`. */
  rsocketPort?: number;
  /**
   * Payload format of the RSocket transport. Defaults to `'auto'`: the SAPL
   * binary format, and protobuf for a node that refuses it. `'binary'` and
   * `'protobuf'` speak that format only. Only used when `transport: 'rsocket'`.
   */
  rsocketFormat?: RsocketPayloadFormat;
  /** Bearer token (API key or JWT) for PDP authentication. Mutually exclusive with username/secret. */
  token?: string;
  /** Username for HTTP Basic Auth. Must be used together with `secret`. Mutually exclusive with `token`. */
  username?: string;
  /** Password for HTTP Basic Auth. Must be used together with `username`. Mutually exclusive with `token`. */
  secret?: string;
  /**
   * OAuth2 client_credentials configuration. When set, the client obtains
   * bearer tokens from the configured OIDC issuer with automatic refresh,
   * instead of a static `token` or `username`/`secret`. Mutually exclusive
   * with `token` and `username`/`secret`. Applies to both transports.
   */
  oauth2?: OAuth2TokenProviderOptions;
  /** Timeout in milliseconds for PDP HTTP requests (default: 5000) */
  timeout?: number;
  /** Initial delay in ms before first streaming reconnection (default: 1000) */
  streamingRetryBaseDelay?: number;
  /** Maximum backoff delay in ms for streaming reconnection (default: 30000) */
  streamingRetryMaxDelay?: number;
  /**
   * Optional TLS configuration for the connection to the PDP. Without this
   * the HTTP transport uses Node's default trust store. A connection without
   * TLS, which is plain HTTP or RSocket without this block, is refused at
   * client construction unless `allowInsecureConnections` is set.
   */
  tls?: TlsConfig;
  /**
   * The public X25519 key of the PDP as a JWK with a key id, as
   * `sapl bundle keygen-secrets` writes it to `<prefix>.pub.jwk`. When set,
   * the secrets of each subscription are sealed to this key before they are
   * sent, on both transports, so only the PDP can read them. Every value is
   * taken as clear text and sealed. A key that is no X25519 JWK or names no
   * key id fails the start. Without the key a subscription that holds secrets
   * fails the call and is not sent.
   */
  secretsSealingKey?: SealingKey;
  /**
   * Lets secrets leave as given if there is no `secretsSealingKey`. Named
   * after the setting `allow-unsealed-subscription-secrets` a node needs to
   * accept them. A warning is logged once at the start. Default: false.
   */
  allowUnsealedSubscriptionSecrets?: boolean;
  /**
   * Lets the client connect to the PDP without TLS, so everyone on the
   * network path can read and change subscriptions and decisions. A warning
   * is logged once at the start. Default: false.
   */
  allowInsecureConnections?: boolean;
  /** Options merged into ClsModule.forRoot(). Default: { global: true, middleware: { mount: true } } */
  cls?: Partial<ClsModuleOptions>;
  /**
   * When true, `@PreEnforce` and `@PostEnforce` wrap method execution and
   * constraint handling in a single database transaction via
   * `@nestjs-cls/transactional`'s `TransactionHost.withTransaction()`.
   * Any constraint failure or DENY decision triggers a rollback.
   *
   * Requires `@nestjs-cls/transactional` and `ClsPluginTransactional` to be
   * installed and registered in your `ClsModule` configuration.
   */
  transactional?: boolean;
}

export interface SaplModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  useFactory: (...args: any[]) => Promise<SaplModuleOptions> | SaplModuleOptions;
  inject?: any[];
}
