# Integration tests for `@sapl/nestjs`

These tests round-trip through a real SAPL Node container and a real
RSocket / HTTP transport. They are kept out of the default `npm test`
because they need docker, a locally built (or pulled) SAPL Node image,
and many seconds per spec.

## Prerequisites

1. Docker daemon running.
2. The SAPL Node image accessible to the local docker engine. The IT
   picks `ghcr.io/heutelbeck/sapl-node:5.0.0-SNAPSHOT` up by default.
   Until SAPL 5.0.0 is released that image is built locally from the
   `sapl-policy-engine` repository and is not in the registry.
   Override with `SAPL_NODE_IMAGE=...` to test against another tag.

## Running

```
npm run test:it
```

If the image cannot be pulled, the IT fails at container start.
The error message names the missing image tag.

## What the IT covers

- `HttpPdpClient.it.spec.ts` — round-trips against the real PDP over
  HTTP. Covers `decideOnce`, `decide` streaming, `multiDecideAllOnce`,
  no-auth + Basic Auth transports, and a fail-closed assertion when the
  client omits credentials a Basic-auth-only Node requires.
- `RsocketPdpClient.it.spec.ts` — the same round-trip surface against
  the RSocket transport. Lands alongside the RSocket client.
- `WireFormats.it.spec.ts`: the RSocket transport in the SAPL binary
  format and in protobuf on every route, with values of every kind
  compared to the HTTP transport, and the refusal of subscription
  secrets in clear text.
- `SubscriptionSealing.it.spec.ts`: a node that holds the private test
  key of `test/fixtures/sealing/` in its keyring and does not accept
  secrets in clear text. On every route of both transports it decides
  subscriptions whose secrets the client sealed and refuses the same
  secrets in clear text, partly sealed and sealed to another key. An
  HTTP attribute of the node sends a sealed API key on to a WireMock
  container (`wiremock/wiremock:3.12.0`), which shows that the node read
  the value the client sealed. A secret that looks sealed reaches the
  attribute as the text it is.

The nodes of these tests listen without TLS, except in `Tls.it.spec.ts`
and `SaplModule.it.spec.ts`. Every client of such a node sets
`allowInsecureTransport: true`. Clients that send secrets in clear
text on purpose set `usePlaintextSubscriptionSecrets: true` without a
sealing key. A node with `io.sapl.node.usePlaintextSubscriptionSecrets=true`
passes every value to policy information points unchanged.

## CI integration

The npm script is wired into the GitHub Actions workflow only on the
`integration-tests` job which runs on-demand (manual dispatch + nightly
schedule). Pull-request workflows run `npm test` only.
