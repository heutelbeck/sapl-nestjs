# Changelog

## 3.0.0

Moves the client to SAPL 5.0.0.

### Breaking changes

- **A client is no longer built for a connection without TLS**, on any
  host, `localhost` included, and with or without credentials:
  `http://` on the HTTP transport, no `tls` block on the RSocket
  transport. Before, a connection without TLS to `localhost` was
  accepted without an option, so an application that reaches a local
  PDP over plain HTTP or RSocket now fails at the start. The new option
  `allowInsecureConnections` accepts the risk and makes the client warn
  once when it is built.
- **The option `servername` of `TlsConfig` is gone.** The RSocket
  transport expects the certificate of the PDP to name the host it
  connects to, as the HTTP transport does.
- **Requires a SAPL PDP of version 5.0.0.** The integration tests run
  against `ghcr.io/heutelbeck/sapl-node:5.0.0-SNAPSHOT`.
- **The RSocket transport speaks the SAPL binary format.** The data
  MIME type of the connection names the format:
  `application/vnd.sapl.binary` for the binary format and
  `application/binary` for protobuf. A SAPL Node 5.0.0 refuses the MIME
  type `application/protobuf` that version 2.0.0 of this library sent,
  so 2.0.0 cannot reach a 5.0.0 node over RSocket.
- **Protobuf follows `sapl_types.proto` of SAPL 5.0.0.** Numbers travel
  in plain notation. A payload with an object key twice, a field twice
  or a value with two fields is refused, and so are numbers beyond
  1000 digits and arrays and objects nested deeper than 500. A decision
  the client cannot read is `INDETERMINATE`.
- `protobufjs` is no longer a dependency and the `.proto` files are no
  longer part of the package.

### Changed

- **The secrets of a subscription must be sealed for the node.** A SAPL
  Node 5.0.0 refuses secrets in clear text unless
  `io.sapl.node.allow-unsealed-subscription-secrets` is enabled. The
  decision is then `INDETERMINATE` on both transports. Set
  `secretsSealingKey` to let the client seal them.

### Added

- `SaplModuleOptions.secretsSealingKey`, also on `HttpPdpClientOptions`
  and `RsocketPdpClientOptions`: the public X25519 key of the PDP as a
  JWK with a key id, as `sapl bundle keygen-secrets` writes it. The
  client seals the secrets of every subscription to this key before it
  sends them, over HTTP and RSocket, for single and multi-subscriptions.
  Names and nesting stay readable and every value becomes an `ENC[...]`
  token only the PDP can open. The client takes every value as clear
  text and seals it, also a text that looks like `ENC[...]`. A key that
  cannot seal fails the start of the application. Secrets that cannot
  be sealed fail the call before anything is sent.
- Without `secretsSealingKey` a subscription that holds secrets fails
  the call and is not sent. `decideOnce` and `multiDecideAllOnce`
  reject, the streaming methods throw. The new option
  `allowUnsealedSubscriptionSecrets` lets such secrets leave as given,
  for a node with `allow-unsealed-subscription-secrets`. The client
  then warns once when it is built, and the warning says who can read
  the secrets with TLS and without it.
- `SaplModuleOptions.rsocketFormat` and `RsocketPdpClientOptions.format`
  with the values `'auto'`, `'binary'` and `'protobuf'`. The default
  `'auto'` speaks the binary format and falls back to protobuf, once
  and for the lifetime of the client, if the node refuses the binary
  format, as a SAPL Node 4.1 does. The fallback is logged as a warning.

### Fixed

- The RSocket client opens a new connection after its connection
  ended. Before, every decision after an outage of the node stayed
  `INDETERMINATE` until the application restarted.
- A streamed decision without payload bytes is read as the
  `INDETERMINATE` decision it stands for. A SAPL Node 5.0.0 sends
  `INDETERMINATE` this way, and the client skipped it before.

## 2.0.0 — 2026-05-25

Replaces the 1.x enforcement model with the SAPL 4.1 planner and a single
`@StreamEnforce` decorator. Adds the RSocket transport, the `SUSPEND`
decision verb, and data-layer query rewriting for Mongoose and Prisma.

### Breaking changes

- **Enforcement now uses a planner and signal model.** The
  `ConstraintEnforcementService` / `ConstraintHandlerBundle` model is
  replaced by an `EnforcementPlanner` that binds constraint handlers to
  lifecycle signals (`decision` / `input` / `output` / `error`, and the
  streaming signals). The `ConstraintHandlerProvider` interface changed:
  a provider returns scoped handlers
  (`getHandlers(constraint): ScopedHandler[]`) targeting a signal,
  rather than the 1.x bundle API. Custom 1.x constraint handlers must
  be rewritten against the new interface.

- **Streaming decorators collapsed to one.** `@EnforceTillDenied`,
  `@EnforceDropWhileDenied`, and `@EnforceRecoverableIfDenied` are
  removed. Replace with `@StreamEnforce` plus the flags
  `signalTransitions` / `pauseRapDuringSuspend` and the subscriber-
  side `TransitionSignals` operators. Strict fail-closed makes any
  `DENY` unconditionally terminal; policies that want
  pause-instead-of-terminate emit the new `SUSPEND` decision verb.

  | Legacy 1.x decorator | 2.0 equivalent |
  |---|---|
  | `@EnforceTillDenied` | `@StreamEnforce()` |
  | `@EnforceDropWhileDenied` | Policy emits `SUSPEND` while paused; `@StreamEnforce()` drops items silently while suspended |
  | `@EnforceRecoverableIfDenied` | Policy emits `SUSPEND`; `@StreamEnforce({ signalTransitions: true })` + `TransitionSignals.onSuspend` / `onGranted` |

- **`Decision` union widened with `'SUSPEND'`.** Exhaustive switches
  on `decision.decision` need a new branch (typically routed like
  `DENY` for one-shot callers) or a `default:` arm.

- **`SaplModuleOptions.transport`.** Defaults to `'http'`; set
  `'rsocket'` plus `rsocketHost` / `rsocketPort` to opt into the
  binary transport. `baseUrl` stays required (used as the RSocket
  host fallback).

- **`multiDecide*` wire format fixed.** v1.x posted
  `{ "subscriptions": {...} }`; the SAPL Node expects the flat
  `{ id: {...} }` form. Fixed in `HttpPdpClient`; no client-side API
  change.

### Added

- `@StreamEnforce` decorator with `signalTransitions` and
  `pauseRapDuringSuspend` flags.
- `TransitionSignals` operators (`onSuspend`, `onGranted`,
  `onTransitions`) for subscriber-side boundary handling.
- Four-state Mealy FSM (`Pending` / `Permitting` / `Suspended` /
  `Terminated`) backing the streaming pipeline.
- RSocket transport (`@rsocket/core`) with protobuf-encoded
  subscriptions / decisions and connection-level auth (basic /
  API-key / OAuth2 bearer).
- `OAuth2TokenProvider` wrapping `openid-client` for
  `client_credentials` + automatic refresh.
- Boundary signal types: `AccessSuspendedSignal` / `AccessGrantedSignal`
  on the `next` channel; terminal `AccessDeniedError` (extends
  NestJS `ForbiddenException`) on the `error` channel.
- Integration test suite (`npm run test:it`) against a real SAPL
  Node container, covering HTTP and RSocket with each auth mode.
- Data-layer query rewriting: a `mongo:queryRewriting` /
  `sql:queryRewriting` obligation narrows the queries an
  enforced method issues, fail-closed and narrowing-only. `@sapl/nestjs/mongoose`
  (Mongoose plugin + `MongoDbQueryRewritingProvider`) and `@sapl/nestjs/prisma`
  (Prisma client extension + `SqlQueryRewritingProvider`) ship as subpath
  exports with `mongoose` / `@prisma/client` as optional peer dependencies.
- Shim-signal registry (`registerShimSignal` / `shimSignals`) and a
  request-scoped active plan (`activePlan`) so a data-layer shim can
  discharge its obligation at query time within the `@PreEnforce` scope.

### Removed

- `@EnforceTillDenied`, `@EnforceDropWhileDenied`,
  `@EnforceRecoverableIfDenied` and their option / handler types.
- `StreamingEnforcementCore` and its 3-state ad-hoc state machine.
- Legacy enforcement core: `ConstraintEnforcementService`,
  `ConstraintHandlerBundle`, `StreamingConstraintHandlerBundle`.

### Notes

- **Minimum Node version bumped to `>= 22.0.0`.** `undici@8` (the
  underlying HTTP/2 client) dropped Node 20 support. CI matrix
  now runs Node 22 + 24.
