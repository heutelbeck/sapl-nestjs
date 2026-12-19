import { Logger } from '@nestjs/common';
import { firstValueFrom, take, toArray } from 'rxjs';
import { HttpPdpClient } from '../../lib/transport/HttpPdpClient';
import {
  RsocketPdpClient,
  WARN_FALLBACK_TO_PROTOBUF,
  type RsocketPayloadFormat,
} from '../../lib/transport/RsocketPdpClient';
import type { AuthorizationDecision } from '../../lib/types';
import { startSaplNode, type StartedSaplNode } from './sapl-node-container';

const POLICIES: Readonly<Record<string, string>> = {
  'echo.sapl': `policy "echo"
permit
  action == "echo";
transform
  subject`,
  'constrained.sapl': `policy "constrained"
deny
  action == "audit";
obligation
  { "type": "logAccess", "attempts": 3 }
advice
  "notify"
advice
  [ 2.5, null, true ]`,
};

// ABSTAIN yields NOT_APPLICABLE when no policy matches, a decision that is its verdict alone.
const PDP_CONFIG = {
  algorithm: { votingMode: 'PRIORITY_PERMIT', defaultDecision: 'ABSTAIN', errorHandling: 'ABSTAIN' },
  variables: {},
};

/** Values of every kind JSON has, and numbers at the borders of their wire forms. */
const VALUES = {
  text: 'Grüße 😀 "quoted" \\ /',
  empty: '',
  '': 'empty key',
  integers: [0, -1, 127, 128, -128, 9007199254740991, -9007199254740991],
  decimals: [2.5, -0.5, 0.1, 1e-7, 1.5e-9, 1e21, 1.25e22, 1.7976931348623157e308, 5e-324],
  flags: [true, false, null],
  nested: { array: [[], [[1]], {}], object: { a: { b: { c: 'deep' } } } },
  long: 'x'.repeat(100),
  many: Array.from({ length: 40 }, (_unused, index) => index),
};

const FORMATS: RsocketPayloadFormat[] = ['auto', 'binary', 'protobuf'];

describe('wire formats of the RSocket transport (integration, requires docker + local sapl-node image)', () => {
  let node: StartedSaplNode;
  let http: HttpPdpClient;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    for (const level of ['log', 'debug', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    node = await startSaplNode({ allowNoAuth: true, policies: POLICIES, pdpConfig: PDP_CONFIG });
    http = new HttpPdpClient({
      baseUrl: node.httpUrl,
      allowInsecureTransport: true,
      usePlaintextSubscriptionSecrets: true,
    });
  }, 180_000);

  afterAll(async () => {
    await http.close();
    await node.stop();
    jest.restoreAllMocks();
  }, 60_000);

  describe.each(FORMATS)('a client in the format %s', (format) => {
    let client: RsocketPdpClient;

    beforeAll(() => {
      client = new RsocketPdpClient({
        host: node.rsocketHost,
        port: node.rsocketPort,
        allowInsecureTransport: true,
        usePlaintextSubscriptionSecrets: true,
        format,
      });
    });

    afterAll(async () => {
      await client.close();
    });

    test('whenSubjectHoldsValuesOfEveryKindThenTheyReturnAsOverHttp', async () => {
      const subscription = { subject: VALUES, action: 'echo', resource: 'doc-1' };

      const expected: AuthorizationDecision = { decision: 'PERMIT', resource: VALUES };

      const overRsocket = await client.decideOnce(subscription);
      const overHttp = await http.decideOnce(subscription);

      expect(overRsocket).toStrictEqual(expected);
      expect(overHttp).toEqual(expected);
    });

    test('whenPolicyStatesObligationAndAdviceThenTheyReturnAsOverHttp', async () => {
      const subscription = { subject: 'alice', action: 'audit', resource: 'doc-1' };
      const expected: AuthorizationDecision = {
        decision: 'DENY',
        obligations: [{ type: 'logAccess', attempts: 3 }],
        advice: ['notify', [2.5, null, true]],
      };

      const overRsocket = await client.decideOnce(subscription);
      const overHttp = await http.decideOnce(subscription);

      expect(overRsocket).toStrictEqual(expected);
      expect(overHttp).toEqual(expected);
    });

    test('whenNoPolicyMatchesThenNotApplicableReturned', async () => {
      const decision = await client.decideOnce({ subject: 'alice', action: 'write', resource: 'doc-1' });

      expect(decision).toStrictEqual({ decision: 'NOT_APPLICABLE' });
    });

    test('whenStreamSubscribedThenFirstDecisionCarriesTheResource', async () => {
      const decisions = await firstValueFrom(
        client.decide({ subject: VALUES, action: 'echo', resource: 'doc-1' }).pipe(take(1), toArray()),
      );

      expect(decisions).toStrictEqual([{ decision: 'PERMIT', resource: VALUES }]);
    });

    test('whenMultiDecideAllOnceCalledThenEachIdHasItsDecision', async () => {
      const snapshot = await client.multiDecideAllOnce({
        subscriptions: {
          echoed: { subject: [1, 2.5], action: 'echo', resource: 'doc-1' },
          unmatched: { subject: 'alice', action: 'write', resource: 'doc-1' },
        },
      });

      expect(snapshot).toStrictEqual({
        decisions: {
          echoed: { decision: 'PERMIT', resource: [1, 2.5] },
          unmatched: { decision: 'NOT_APPLICABLE' },
        },
      });
    });

    test('whenMultiDecideSubscribedThenEachIdDecidesUnderItsId', async () => {
      const decisions = await firstValueFrom(
        client
          .multiDecide({
            subscriptions: {
              echoed: { subject: 'alice', action: 'echo', resource: 'doc-1' },
              unmatched: { subject: 'alice', action: 'write', resource: 'doc-1' },
            },
          })
          .pipe(take(2), toArray()),
      );

      expect(
        Object.fromEntries(decisions.map((entry) => [entry.subscriptionId, entry.decision])),
      ).toStrictEqual({
        echoed: { decision: 'PERMIT', resource: 'alice' },
        unmatched: { decision: 'NOT_APPLICABLE' },
      });
    });

    test('whenMultiDecideAllSubscribedThenSnapshotHoldsEveryId', async () => {
      const snapshots = await firstValueFrom(
        client
          .multiDecideAll({
            subscriptions: {
              echoed: { subject: 'alice', action: 'echo', resource: 'doc-1' },
              unmatched: { subject: 'alice', action: 'write', resource: 'doc-1' },
            },
          })
          .pipe(take(1), toArray()),
      );

      expect(snapshots).toStrictEqual([
        {
          decisions: {
            echoed: { decision: 'PERMIT', resource: 'alice' },
            unmatched: { decision: 'NOT_APPLICABLE' },
          },
        },
      ]);
    });

    test('whenSecretsTravelInClearTextThenNodeRefusesAndDecisionIsIndeterminate', async () => {
      const subscription = {
        subject: 'alice',
        action: 'echo',
        resource: 'doc-1',
        secrets: { token: 'clear' },
      };

      const decisions = [await client.decideOnce(subscription), await http.decideOnce(subscription)];

      expect(decisions).toStrictEqual([{ decision: 'INDETERMINATE' }, { decision: 'INDETERMINATE' }]);
    });

    test('whenRequestWasRefusedThenTheNextRequestIsAnswered', async () => {
      const refused = await client.decideOnce({
        subject: 'alice',
        action: 'echo',
        resource: 'doc-1',
        secrets: { token: 'clear' },
      });

      const answered = await client.decideOnce({ subject: 'alice', action: 'echo', resource: 'doc-1' });

      expect([refused, answered]).toStrictEqual([
        { decision: 'INDETERMINATE' },
        { decision: 'PERMIT', resource: 'alice' },
      ]);
    });
  });

  test('whenNodeReadsTheBinaryFormatThenClientNeverFallsBackToProtobuf', () => {
    expect(warn.mock.calls.filter(([message]) => message === WARN_FALLBACK_TO_PROTOBUF)).toStrictEqual([]);
  });
});

describe('subscription secrets in clear text (integration, requires docker + local sapl-node image)', () => {
  let node: StartedSaplNode;

  beforeAll(async () => {
    for (const level of ['log', 'debug', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    node = await startSaplNode({ allowNoAuth: true, usePlaintextSubscriptionSecrets: true });
  }, 180_000);

  afterAll(async () => {
    await node.stop();
    jest.restoreAllMocks();
  }, 60_000);

  test.each(FORMATS)(
    'whenNodeUsesPlaintextSubscriptionSecretsThenRsocketClientInFormat%sIsAnswered',
    async (format) => {
      const client = new RsocketPdpClient({
        host: node.rsocketHost,
        port: node.rsocketPort,
        allowInsecureTransport: true,
        usePlaintextSubscriptionSecrets: true,
        format,
      });
      try {
        const decision = await client.decideOnce({
          subject: 'alice',
          action: 'read',
          resource: 'doc-1',
          secrets: { token: 'clear', nested: { port: 5432 } },
        });

        expect(decision).toStrictEqual({ decision: 'PERMIT' });
      } finally {
        await client.close();
      }
    },
  );

  test('whenNodeUsesPlaintextSubscriptionSecretsThenHttpClientIsAnswered', async () => {
    const client = new HttpPdpClient({
      baseUrl: node.httpUrl,
      allowInsecureTransport: true,
      usePlaintextSubscriptionSecrets: true,
    });
    try {
      const decision = await client.decideOnce({
        subject: 'alice',
        action: 'read',
        resource: 'doc-1',
        secrets: { token: 'clear' },
      });

      expect(decision).toStrictEqual({ decision: 'PERMIT' });
    } finally {
      await client.close();
    }
  });
});
