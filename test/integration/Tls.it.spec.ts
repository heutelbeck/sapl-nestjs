import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { format } from 'node:util';
import { ERROR_HTTP_WITHOUT_TLS, HttpPdpClient } from '../../lib/transport/HttpPdpClient';
import { ERROR_RSOCKET_WITHOUT_TLS, RsocketPdpClient } from '../../lib/transport/RsocketPdpClient';
import { startSaplNode, type StartedSaplNode } from './sapl-node-container';

describe('TLS transport (integration, requires docker + local sapl-node image + test fixture certs)', () => {
  let node: StartedSaplNode;
  let caPem: string;

  beforeAll(async () => {
    node = await startSaplNode({ allowNoAuth: true, tls: true });
    if (node.caPemPath === null) {
      throw new Error('TLS container did not expose caPemPath');
    }
    caPem = readFileSync(node.caPemPath, 'utf8');
  }, 240_000);

  afterAll(async () => {
    await node.stop();
  }, 60_000);

  describe('HttpPdpClient over HTTPS', () => {
    test('whenDecideOnceCalledOverHttpsWithCaBundleThenPermitReturned', async () => {
      const client = new HttpPdpClient({ baseUrl: node.httpUrl, tls: { ca: caPem } });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('PERMIT');
      } finally {
        await client.close();
      }
    });

    test('whenDecideOnceCalledOverHttpsWithRejectUnauthorizedFalseThenPermitReturned', async () => {
      const client = new HttpPdpClient({
        baseUrl: node.httpUrl,
        tls: { rejectUnauthorized: false },
      });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('PERMIT');
      } finally {
        await client.close();
      }
    });
  });

  describe('RsocketPdpClient over TLS', () => {
    test('whenDecideOnceCalledOverRsocketTlsWithCaBundleThenPermitReturned', async () => {
      const client = new RsocketPdpClient({
        host: node.rsocketHost,
        port: node.rsocketPort,
        tls: { ca: caPem },
      });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('PERMIT');
      } finally {
        await client.close();
      }
    });
  });

  describe('TLS negative paths', () => {
    test('whenHttpClientWithoutCaBundleAgainstSelfSignedCertThenFailClosedToIndeterminate', async () => {
      // No `tls` config -> Node's default trust store rejects the
      // self-signed cert. The client surfaces this as INDETERMINATE
      // (fail-closed) rather than throwing to the caller.
      const client = new HttpPdpClient({ baseUrl: node.httpUrl });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('INDETERMINATE');
      } finally {
        await client.close();
      }
    });

    test('whenHttpClientWithWrongCaBundleThenFailClosedToIndeterminate', async () => {
      // Wrong CA: pass an empty PEM "CA" that cannot validate the
      // server cert chain. Fail-closed to INDETERMINATE.
      const client = new HttpPdpClient({
        baseUrl: node.httpUrl,
        tls: {
          ca: '-----BEGIN CERTIFICATE-----\nMIIBwTCCAUOgAwIBAgIBADANBgkqhkiG9w0BAQsFADAaMRgwFgYDVQQDDA93cm9u\nZy1mYWtlLWNlcnQwHhcNMjUwMTAxMDAwMDAwWhcNMzUwMTAxMDAwMDAwWjAaMRgw\nFgYDVQQDDA93cm9uZy1mYWtlLWNlcnQwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJ\nAoGBAMQNa2WhKAFGqv7r3Bj/JE9CIaJjJxQ7l1lZTLrTQTKxYVH6Q4ttmYO3qJ0e\nUKnK7r/lTpiE5q+/lEpqGl8mUM5RhXKvhMqxQ5x+0sRZ3FCx0pVoQUv8AGSlS8xS\nB1ZeyMxKQVl0PV7sFCQp1gN+kvCNo4SQfaJ3v9MYwTLPAgMBAAGjEDAOMAwGA1Ud\nEwQFMAMBAf8wDQYJKoZIhvcNAQELBQADgYEAr+aiOJZ3rNlhuFhVnj7GKvFhDFiQ\nyhV3sMUKlpQwUaH0H7c5fDjVjvCwdHfTuP9aSdQ7yJlPpHjN5qkpVrtPDxhWXgQK\n7g3rGKqLpHNNcfhCJ/M/QnpHfqj/eNGOKvJsPjT7G2zVvKxvNcGSh3+QQhe8FY+y\nLQRJqOQXxe4qH98=\n-----END CERTIFICATE-----',
        },
      });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('INDETERMINATE');
      } finally {
        await client.close();
      }
    });

    test('whenRsocketClientWithoutCaBundleAgainstSelfSignedCertThenIndeterminate', async () => {
      // RSocket TLS with no CA also fail-closes.
      const client = new RsocketPdpClient({
        host: node.rsocketHost,
        port: node.rsocketPort,
        tls: {},
      });
      try {
        const decision = await client.decideOnce({ subject: 'alice', action: 'read', resource: 'doc-1' });
        expect(decision.decision).toBe('INDETERMINATE');
      } finally {
        await client.close();
      }
    });
  });
});

describe('TLS construction guards (no container needed)', () => {
  const HOSTS = ['pdp.example.com', 'localhost', '127.0.0.1'];

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(HOSTS)('whenHttpClientPlainHttpTo%sThenConstructionThrows', (host) => {
    const baseUrl = `http://${host}:8443`;

    expect(() => new HttpPdpClient({ baseUrl })).toThrow(format(ERROR_HTTP_WITHOUT_TLS, baseUrl));
  });

  test.each(HOSTS)('whenRsocketClientPlainTcpTo%sThenConstructionThrows', (host) => {
    expect(() => new RsocketPdpClient({ host, port: 7000 })).toThrow(
      format(ERROR_RSOCKET_WITHOUT_TLS, host, 7000),
    );
  });

  test.each(HOSTS)('whenHttpClientPlainHttpTo%sAndInsecureConnectionsAllowedThenAllowed', (host) => {
    const client = new HttpPdpClient({ baseUrl: `http://${host}:8443`, allowInsecureConnections: true });
    expect(client).toBeInstanceOf(HttpPdpClient);
  });

  test.each(HOSTS)('whenRsocketClientPlainTcpTo%sAndInsecureConnectionsAllowedThenAllowed', (host) => {
    const client = new RsocketPdpClient({ host, port: 7000, allowInsecureConnections: true });
    expect(client).toBeInstanceOf(RsocketPdpClient);
  });
});
