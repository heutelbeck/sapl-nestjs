# @sapl/nestjs

Policy-based authorization for NestJS. Write access control rules as external SAPL policy files and enforce them at runtime through decorators like `@PreEnforce` and `@PostEnforce`. Policies can be updated without code changes or redeployment.

## How It Works

![Architecture](https://raw.githubusercontent.com/heutelbeck/sapl-nestjs/main/docs/architecture.svg)

Your application decorates methods with enforcement decorators. SAPL intercepts the call, sends an authorization subscription to the Policy Decision Point (PDP), and enforces the decision, including any obligations or advice the policy attaches.

```typescript
@PreEnforce({ action: 'read', resource: 'patient' })
@Get('patient')
getPatient() {
  return { name: 'Jane Doe', ssn: '123-45-6789' };
}
```

```
policy "permit doctors to read patient data"
permit
  action == "read";
  "DOCTOR" in subject.roles
```

If the PDP permits, the method runs. If not, a `ForbiddenException` is thrown. If the decision carries obligations (like access logging or field redaction), they are enforced automatically through registered constraint handlers.

## What You Get

SAPL goes beyond simple permit/deny. Decisions can carry obligations that must be fulfilled, advice that should be attempted, and resource transformations that modify return values before they reach the caller. The library handles all of this transparently.

For SSE endpoints returning `Observable<T>`, the single `@StreamEnforce` decorator (introduced in 2.0; replaces the legacy `@EnforceTillDenied` / `@EnforceDropWhileDenied` / `@EnforceRecoverableIfDenied` trio) maintains a live connection to the PDP, so access rights update in real time as policies, attributes, or the environment change. The two flags `signalTransitions` and `pauseRapDuringSuspend` plus the subscriber-side `TransitionSignals` operators express the suspend / drop / pause variants that the three legacy decorators encoded separately. Transaction integration via `@nestjs-cls/transactional` ensures that obligation failures after a database write trigger a rollback. Built-in constraint handlers cover JSON field redaction and collection filtering. Writing custom handlers follows standard NestJS patterns with `@Injectable()` and `@SaplConstraintHandler()`. Connection to the SAPL Node is HTTP by default; set `transport: 'rsocket'` in `SaplModule.forRoot(...)` to opt into the high-throughput binary path. Over RSocket the client speaks the SAPL binary format and falls back to protobuf for a node that does not read it. `rsocketFormat: 'binary'` or `'protobuf'` pins one of the two. See `CHANGELOG.md` for the full migration table.

Data-layer query rewriting narrows results at the database rather than in memory. A policy attaches a `mongo:queryRewriting` or `sql:queryRewriting` obligation, and the matching shim transparently rewrites the queries an enforced method issues, fail-closed and narrowing-only. `@sapl/nestjs/mongoose` provides the Mongoose (MongoDB) integration and `@sapl/nestjs/prisma` the Prisma (SQL) integration; `mongoose` and `@prisma/client` are optional peer dependencies, so you install only the one you use. The obligation is portable: the same `mongo:queryRewriting` policy works unchanged across the Spring, Python, and NestJS MongoDB integrations. See [Query Rewriting](https://sapl.io/docs/latest/6_11_QueryRewriting/) for the obligation format and setup.

## Getting Started

Requires Node 22+ and NestJS 11+, and a SAPL PDP of version 5.0.0 or higher.

```bash
npm install @sapl/nestjs @toss/nestjs-aop nestjs-cls @nestjs-cls/transactional
```

For setup instructions, configuration options, the constraint handler reference, and the full API, see the [NestJS documentation](https://sapl.io/docs/latest/6_4_NestJS/).

## Transport Security

The connection to the PDP carries subscriptions and decisions, so it must be protected by TLS. A client for a connection without TLS is not built: a `baseUrl` with `http://` on the HTTP transport, or no `tls` block on the RSocket transport, fails the start of the application. This holds for every host, `localhost` included, and whether or not credentials are configured.

`allowInsecureTransport: true` accepts the risk, for example for a PDP on the same machine during development. The client then logs a warning when it is built.

## Sealing the Secrets of Subscriptions

By default SAPL Node 5.0.0 requires the `secrets` of a subscription to be sealed for one of its keys. It refuses secrets in clear text unless `io.sapl.node.usePlaintextSubscriptionSecrets` is enabled on the node, and the decision is `INDETERMINATE`.

Give the client the public X25519 key of the PDP with `secretsSealingKey`. It then seals the secrets of every subscription before it sends them, over HTTP and over RSocket, for single and for multi-subscriptions:

```typescript
import { readFileSync } from 'node:fs';

SaplModule.forRoot({
  baseUrl: 'https://pdp.example.com:8443',
  secretsSealingKey: JSON.parse(readFileSync('pdp.pub.jwk', 'utf8')),
});
```

The key is a JWK with a key id, as `sapl bundle keygen-secrets -o pdp` writes it to `pdp.pub.jwk`. The node holds the private key `pdp.jwk` in `io.sapl.pdp.embedded.secrets.private-key-paths`. `HttpPdpClient` and `RsocketPdpClient` take the same options.

- The names and the nesting of the secrets stay readable. Every value becomes an `ENC[...]` token that only the PDP can open, and the PDP restores a number, a boolean or `null` to its type.
- The client takes every value as clear text and does not look into it. A text that already looks like `ENC[...]` is sealed like any other text, and the PDP reads it as that text. Hand the client clear secrets, not sealed ones.
- Subscriptions without secrets and with empty secrets are sent as given.
- A key that is no X25519 JWK or names no key id fails the start of the application.
- Secrets that cannot be sealed fail the call, and nothing is sent. This is the case for a value that is `undefined`, a function, a symbol, an error or a number that is not finite, and for secrets that are not an object.

Without a key or plaintext mode, the client refuses the entire request if any subscription holds secrets. `decideOnce` and `multiDecideAllOnce` reject, the streaming methods throw. With `@PreEnforce` and `@StreamEnforce` the protected method does not run, and with `@PostEnforce` its result is not returned.

`usePlaintextSubscriptionSecrets: true` sends every value unchanged, including literal `ENC[...]` tokens. The client rejects this option together with `secretsSealingKey` at construction. Set `io.sapl.node.usePlaintextSubscriptionSecrets=true` on SAPL Node to pass the values to policy information points unchanged.

The client logs one warning when built in plaintext mode. Without TLS everyone on the network path can read the secrets. A proxy or load balancer that terminates TLS can also read and log them.

Sealing keeps the secrets from being read on the way to the PDP, also behind a proxy that ends TLS. It does not keep decisions from being forged. That needs TLS up to the PDP.

## Links

- [Full Documentation](https://sapl.io/docs/latest/)
- [NestJS Integration](https://sapl.io/docs/latest/6_4_NestJS/)
- [Query Rewriting (Mongoose / Prisma shims)](https://sapl.io/docs/latest/6_11_QueryRewriting/)
- [Demo Application](https://github.com/heutelbeck/sapl-nestjs-demo)
- [Report an Issue](https://github.com/heutelbeck/sapl-nestjs/issues)

## License

Apache-2.0
