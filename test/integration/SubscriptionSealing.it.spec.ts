import { Logger } from '@nestjs/common';
import { generateKeyPairSync } from 'node:crypto';
import { firstValueFrom, take, toArray } from 'rxjs';
import { GenericContainer, Network, Wait, type StartedNetwork } from 'testcontainers';
import { HttpPdpClient } from '../../lib/transport/HttpPdpClient';
import type { PdpClient } from '../../lib/transport/PdpClient';
import { RsocketPdpClient, type RsocketPayloadFormat } from '../../lib/transport/RsocketPdpClient';
import { SubscriptionSealing, type SealingKey } from '../../lib/transport/sealing/SubscriptionSealing';
import type { AuthorizationDecision, AuthorizationSubscription } from '../../lib/types';
import { RECIPIENT_PRIVATE_KEY_PATH, RECIPIENT_PUBLIC_KEY } from '../transport/SealedSecrets';
import { startSaplNode, type StartedSaplNode } from './sapl-node-container';

/** A secret no log line may repeat. */
const API_KEY = 'api-key-of-the-test';

/** The header in which the HTTP attribute of the PDP sends the secret. */
const API_KEY_HEADER = 'x-api-key';

/** The marker every sealed value begins with. */
const TOKEN_MARKER = 'ENC[';

const PERMIT: AuthorizationDecision = { decision: 'PERMIT' };
const DENY: AuthorizationDecision = { decision: 'DENY' };
const INDETERMINATE: AuthorizationDecision = { decision: 'INDETERMINATE' };

const SECRETS = { token: API_KEY, nested: { port: 5432, flags: [true, null] } };

const STUB_IMAGE = 'wiremock/wiremock:3.12.0';
const STUB_ALIAS = 'attribute-stub';
const STUB_PORT = 8080;

/** A server next to the PDP that its HTTP attribute asks. */
interface AttributeStub {
  /** The address of the stub as the PDP reaches it. */
  readonly url: string;
  /** The API keys of the requests the stub got since it last forgot them. */
  apiKeys(): Promise<unknown[]>;
  forget(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Starts a WireMock server in the network of the PDP. It accepts the request
 * that carries the secret, refuses every other, and keeps what it was sent.
 */
async function startAttributeStub(network: StartedNetwork): Promise<AttributeStub> {
  const container = await new GenericContainer(STUB_IMAGE)
    .withNetwork(network)
    .withNetworkAliases(STUB_ALIAS)
    .withExposedPorts(STUB_PORT)
    .withWaitStrategy(Wait.forHttp('/__admin/health', STUB_PORT).forStatusCode(200))
    .start();
  const admin = `http://${container.getHost()}:${container.getMappedPort(STUB_PORT)}/__admin`;
  const answer = (accepted: boolean, priority: number, headers?: object): Promise<Response> =>
    fetch(`${admin}/mappings`, {
      method: 'POST',
      body: JSON.stringify({
        priority,
        request: { method: 'GET', headers },
        response: { status: 200, jsonBody: { accepted }, headers: { 'Content-Type': 'application/json' } },
      }),
    });
  await answer(true, 1, { [API_KEY_HEADER]: { equalTo: API_KEY } });
  await answer(false, 2);
  return {
    url: `http://${STUB_ALIAS}:${STUB_PORT}`,
    async apiKeys() {
      const journal = (await (await fetch(`${admin}/requests`)).json()) as {
        requests: { request: { headers: Record<string, unknown> } }[];
      };
      return journal.requests.map(({ request }) =>
        Object.entries(request.headers)
          .filter(([name]) => name.toLowerCase() === API_KEY_HEADER)
          .map(([, value]) => value)
          .at(0),
      );
    },
    async forget() {
      await fetch(`${admin}/requests`, { method: 'DELETE' });
    },
    async stop() {
      await container.stop();
    },
  };
}

function subscription(action: string, secrets: unknown, resource = 'doc-1'): AuthorizationSubscription {
  return { subject: 'alice', action, resource, secrets };
}

/** The token of a text that was sealed for the PDP before it became a secret of a subscription. */
function sealedBefore(text: string): string {
  const sealed = SubscriptionSealing.to(RECIPIENT_PUBLIC_KEY).seal(subscription('read', { text }));
  return (sealed.secrets as { text: string }).text;
}

const both = (secrets: unknown) => ({
  subscriptions: { a: subscription('read', secrets), b: subscription('read', secrets) },
});

/** A request of the client and what it gives if the PDP decides it and if the PDP refuses it. */
interface Route {
  readonly name: string;
  readonly decided: unknown;
  readonly refused: unknown;
  outcome(client: PdpClient, secrets: unknown): Promise<unknown>;
}

const ROUTES: Route[] = [
  {
    name: 'decideOnce',
    decided: PERMIT,
    refused: INDETERMINATE,
    outcome: (client, secrets) => client.decideOnce(subscription('read', secrets)),
  },
  {
    name: 'decide',
    decided: PERMIT,
    refused: INDETERMINATE,
    outcome: (client, secrets) => firstValueFrom(client.decide(subscription('read', secrets))),
  },
  {
    name: 'multiDecideAllOnce',
    decided: { decisions: { a: PERMIT, b: PERMIT } },
    refused: { decisions: {} },
    outcome: (client, secrets) => client.multiDecideAllOnce(both(secrets)),
  },
  {
    name: 'multiDecide',
    decided: { a: PERMIT, b: PERMIT },
    refused: { a: INDETERMINATE, b: INDETERMINATE },
    outcome: async (client, secrets) => {
      const decisions = await firstValueFrom(client.multiDecide(both(secrets)).pipe(take(2), toArray()));
      return Object.fromEntries(decisions.map((each) => [each.subscriptionId, each.decision]));
    },
  },
  {
    name: 'multiDecideAll',
    decided: { decisions: { a: PERMIT, b: PERMIT } },
    refused: { decisions: { a: INDETERMINATE, b: INDETERMINATE } },
    outcome: (client, secrets) => firstValueFrom(client.multiDecideAll(both(secrets))),
  },
];

const FORMATS: RsocketPayloadFormat[] = ['auto', 'binary', 'protobuf'];

describe('sealed secrets of subscriptions (integration, requires docker + local sapl-node image)', () => {
  let network: StartedNetwork;
  let node: StartedSaplNode;
  let stub: AttributeStub;
  let logged: jest.SpyInstance[];

  /**
   * The transports by name. Each has a word of its own for the resources it
   * asks about, and a client that is built when the node runs.
   */
  const TRANSPORTS: [string, string, (key?: SealingKey) => PdpClient][] = [
    [
      'HTTP',
      'http',
      (key) =>
        new HttpPdpClient({
          baseUrl: node.httpUrl,
          allowInsecureConnections: true,
          secretsSealingKey: key,
          allowUnsealedSubscriptionSecrets: key === undefined,
        }),
    ],
    ...FORMATS.map((format): [string, string, (key?: SealingKey) => PdpClient] => [
      `RSocket in the format ${format}`,
      `rsocket-${format}`,
      (key) =>
        new RsocketPdpClient({
          host: node.rsocketHost,
          port: node.rsocketPort,
          format,
          allowInsecureConnections: true,
          secretsSealingKey: key,
          allowUnsealedSubscriptionSecrets: key === undefined,
        }),
    ]),
  ];

  beforeAll(async () => {
    logged = (['log', 'debug', 'verbose', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
    network = await new Network().start();
    stub = await startAttributeStub(network);
    node = await startSaplNode({
      allowNoAuth: true,
      secretsPrivateKeyPath: RECIPIENT_PRIVATE_KEY_PATH,
      network,
      policies: {
        'read.sapl': `policy "read"
permit
  action == "read";`,
        'fetch.sapl': `policy "fetch"
permit
  action == "fetch";
  <http.get({ "baseUrl": "${stub.url}", "path": "/" + resource, "secretsKey": "stub" })>.accepted == true;`,
      },
    });
  }, 180_000);

  afterAll(async () => {
    await node?.stop();
    await stub?.stop();
    await network?.stop();
    jest.restoreAllMocks();
  }, 60_000);

  describe.each(TRANSPORTS)('over %s', (_transport, word, open) => {
    let sealing: PdpClient;
    let sendingAsGiven: PdpClient;

    /**
     * Secrets that let the HTTP attribute of the PDP send an API key to the
     * stub. The PDP asks the stub once for each resource and keeps the answer,
     * so every request of these tests names a resource of its own.
     */
    const forTheStub = (apiKey: string) => ({
      http: { stub: { allowedBaseUrls: [stub.url], headers: { [API_KEY_HEADER]: apiKey } } },
    });

    beforeAll(() => {
      sealing = open(RECIPIENT_PUBLIC_KEY);
      sendingAsGiven = open();
    });

    afterAll(async () => {
      await sealing.close();
      await sendingAsGiven.close();
    });

    it.each(ROUTES.map((route): [string, Route] => [route.name, route]))(
      '%s is decided with secrets the client sealed and refused with the same secrets in clear text',
      async (_route, route) => {
        const sealed = await route.outcome(sealing, SECRETS);
        const clear = await route.outcome(sendingAsGiven, SECRETS);

        expect([sealed, clear]).toStrictEqual([route.decided, route.refused]);
      },
    );

    it.each([
      ['the stub accepts', API_KEY, PERMIT],
      ['the stub does not accept', 'another-api-key', DENY],
    ])(
      'the PDP reads a secret the client sealed and its HTTP attribute sends it on: a key %s',
      async (_description, apiKey, expected) => {
        await stub.forget();

        const decision = await sealing.decideOnce(
          subscription('fetch', forTheStub(apiKey), `${word}-${apiKey}`),
        );

        expect([decision, await stub.apiKeys()]).toStrictEqual([expected, [apiKey]]);
      },
    );

    it('a secret that looks sealed is sealed like any other and reaches the HTTP attribute as the text it is', async () => {
      const looksSealed = sealedBefore(API_KEY);
      await stub.forget();

      const decision = await sealing.decideOnce(
        subscription('fetch', forTheStub(looksSealed), `${word}-looks-sealed`),
      );

      expect([decision, await stub.apiKeys()]).toStrictEqual([DENY, [looksSealed]]);
    });

    it('partly sealed secrets that a client without the key sends as given are refused by the PDP', async () => {
      const decision = await sendingAsGiven.decideOnce(
        subscription('read', { token: sealedBefore(API_KEY), clear: 5432 }),
      );

      expect(decision).toStrictEqual(INDETERMINATE);
    });

    it('secrets sealed to a key the PDP does not hold are refused', async () => {
      const { x } = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' });
      const toAnotherKey = open({ kty: 'OKP', crv: 'X25519', x: x as string, kid: 'another-key' });
      try {
        expect(await toAnotherKey.decideOnce(subscription('read', SECRETS))).toStrictEqual(INDETERMINATE);
      } finally {
        await toAnotherKey.close();
      }
    });
  });

  it('no log line of the clients repeats a secret or a token', () => {
    const lines = logged.flatMap((level) => level.mock.calls.map((line) => line.map(String).join(' ')));

    expect([
      lines.length > 0,
      lines.filter((line) => line.includes(API_KEY) || line.includes(TOKEN_MARKER)),
    ]).toStrictEqual([true, []]);
  });
});
