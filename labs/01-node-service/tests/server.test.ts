import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { createAppServer } from '../src/index.js';

describe('Pricing Service HTTP Server Unit Tests', () => {
  it('GET /health returns 200 when PostgreSQL query succeeds', async () => {
    const server = createAppServer({
      pool: { query: async () => ({ rows: [{ '?column?': 1 }] }) },
      promoRepo: { findActiveByCode: async () => null },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await response.json()) as { status: string; database: string };

    assert.equal(response.status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.database, 'connected');
  });

  it('GET /health returns 503 when PostgreSQL query fails', async () => {
    const server = createAppServer({
      pool: {
        query: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
      promoRepo: { findActiveByCode: async () => null },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await response.json()) as { status: string; database: string };

    assert.equal(response.status, 503);
    assert.equal(body.status, 'error');
    assert.equal(body.database, 'disconnected');
  });

  it('POST /quote computes deterministic quote JSON', async () => {
    const server = createAppServer({
      pool: { query: async () => ({ rows: [] }) },
      promoRepo: { findActiveByCode: async () => null },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ id: '1', name: 'Widget', unitPrice: 100, quantity: 10 }],
        taxRate: 0.1,
        currency: 'USD',
      }),
    });
    const quote = (await response.json()) as { total: number; discountAmount: number };

    assert.equal(response.status, 200);
    assert.equal(quote.discountAmount, 50);
    assert.equal(quote.total, 1045);
    assert.equal(response.headers.get('x-app-version'), '1.0.0');
    assert.equal(response.headers.get('x-feature-loyalty-bonus'), 'off');
  });

  it('GET /health/live stays 200 even when DB fails or server is draining', async () => {
    const server = createAppServer({
      pool: {
        query: async () => {
          throw new Error('DB down');
        },
      },
      promoRepo: { findActiveByCode: async () => null },
      isShuttingDown: () => true,
      appVersion: '1.1.0-green',
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;
    const liveRes = await fetch(`http://127.0.0.1:${port}/health/live`);
    const liveBody = (await liveRes.json()) as { status: string; version: string };
    assert.equal(liveRes.status, 200);
    assert.equal(liveBody.status, 'alive');
    assert.equal(liveBody.version, '1.1.0-green');

    const readyRes = await fetch(`http://127.0.0.1:${port}/health/ready`);
    const readyBody = (await readyRes.json()) as { status: string; database: string };
    assert.equal(readyRes.status, 503);
    assert.equal(readyBody.status, 'draining');
    assert.equal(readyBody.database, 'draining');
  });

  it('POST /quote supports runtime feature flag and X-Feature-Preview header', async () => {
    const server = createAppServer({
      pool: { query: async () => ({ rows: [] }) },
      promoRepo: { findActiveByCode: async () => null },
      featureFlags: { loyaltyTierBonus: false },
      appVersion: '1.1.0-green',
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;

    const previewRes = await fetch(`http://127.0.0.1:${port}/quote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Feature-Preview': 'loyalty_tier_bonus',
      },
      body: JSON.stringify({
        items: [{ id: '1', name: 'Widget', unitPrice: 100, quantity: 10 }],
        taxRate: 0.1,
      }),
    });
    const previewQuote = (await previewRes.json()) as { discountAmount: number; total: number };
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('x-feature-loyalty-bonus'), 'on');
    assert.equal(previewQuote.discountAmount, 100);
    assert.equal(previewQuote.total, 990);
  });
});
