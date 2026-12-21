import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import { FeatureFlagConfig, isFeatureEnabled, parseFeatureFlags } from './feature-flags.js';
import { Currency, PricingEngine, PricingItem } from './pricing-engine.js';
import { createPromoPool, PromoRepository } from './promo-repository.js';

export interface HealthQueryPool {
  query(sql: string): Promise<unknown>;
}

export interface ServerDependencies {
  pool: HealthQueryPool;
  promoRepo: Pick<PromoRepository, 'findActiveByCode'>;
  pricingEngine?: PricingEngine;
  isShuttingDown?: () => boolean;
  appVersion?: string;
  featureFlags?: FeatureFlagConfig;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request payload too large'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw.length > 0 ? JSON.parse(raw) : {};
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(new Error('Request body must be a JSON object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });

    req.on('error', reject);
  });
}

/**
 * Builds the HTTP server with separate Liveness/Readiness probes, graceful drain awareness,
 * version headers, and runtime feature-flagged pricing.
 */
export function createAppServer(deps: ServerDependencies): Server {
  const engine = deps.pricingEngine ?? new PricingEngine('USD');
  const isShuttingDown = deps.isShuttingDown ?? (() => false);
  const version = deps.appVersion ?? process.env.APP_VERSION ?? '1.0.0';
  const flagConfig = deps.featureFlags ?? parseFeatureFlags();

  return createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0];
    const baseHeaders = { 'X-App-Version': version };

    if (method === 'GET' && urlPath === '/health/live') {
      sendJson(
        res,
        200,
        {
          status: 'alive',
          service: 'pricing-service',
          version,
        },
        baseHeaders,
      );
      return;
    }

    if (method === 'GET' && (urlPath === '/health/ready' || urlPath === '/health')) {
      if (isShuttingDown()) {
        sendJson(
          res,
          503,
          {
            status: 'draining',
            service: 'pricing-service',
            version,
            database: 'draining',
          },
          baseHeaders,
        );
        return;
      }

      try {
        await deps.pool.query('SELECT 1');
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: 'pricing-service',
            version,
            database: 'connected',
          },
          baseHeaders,
        );
      } catch {
        sendJson(
          res,
          503,
          {
            status: 'error',
            service: 'pricing-service',
            version,
            database: 'disconnected',
          },
          baseHeaders,
        );
      }
      return;
    }

    if (method === 'POST' && urlPath === '/quote') {
      try {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.items) || typeof body.taxRate !== 'number') {
          sendJson(
            res,
            400,
            { error: 'items (array) and taxRate (number) are required' },
            baseHeaders,
          );
          return;
        }

        const items = body.items as PricingItem[];
        let promoRate = 0;
        if (typeof body.promoCode === 'string' && body.promoCode.trim().length > 0) {
          const promo = await deps.promoRepo.findActiveByCode(body.promoCode);
          if (!promo) {
            sendJson(
              res,
              404,
              { error: `Active promo code not found: ${body.promoCode}` },
              baseHeaders,
            );
            return;
          }
          promoRate = promo.discountRate;
        }

        const loyaltyFlagOn = isFeatureEnabled('loyaltyTierBonus', flagConfig, {
          previewHeader: req.headers['x-feature-preview'],
        });
        const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
        const loyaltyBonus = loyaltyFlagOn && totalQuantity >= 10 ? 0.05 : 0;

        const currency = typeof body.currency === 'string' ? (body.currency as Currency) : undefined;
        const quote = engine.generateQuoteWithPromo(
          items,
          body.taxRate,
          Math.min(1, promoRate + loyaltyBonus),
          currency,
        );
        sendJson(res, 200, quote, {
          ...baseHeaders,
          'X-Feature-Loyalty-Bonus': loyaltyFlagOn ? 'on' : 'off',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Bad request';
        sendJson(res, 400, { error: message }, baseHeaders);
      }
      return;
    }

    sendJson(res, 404, { error: 'Not Found' }, baseHeaders);
  });
}

/**
 * Boots the pricing-service container process and ensures PostgreSQL schema readiness.
 */
export async function startServer(): Promise<{ server: Server; pool: Pool }> {
  const port = Number(process.env.PORT ?? 3000);
  const drainDelayMs = Number(process.env.DRAIN_DELAY_MS ?? 0);
  const pool = createPromoPool();
  const promoRepo = new PromoRepository(pool);
  let shuttingDown = false;

  await promoRepo.ensureSchema();

  const server = createAppServer({
    pool,
    promoRepo,
    isShuttingDown: () => shuttingDown,
  });
  await new Promise<void>((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      console.log(`pricing-service (${process.env.APP_VERSION ?? '1.0.0'}) listening on http://0.0.0.0:${port}`);
      resolve();
    });
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, marking /health/ready=503 and draining connections...`);
    if (drainDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, drainDelayMs));
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Drop idle keep-alive sockets so Docker/orchestrators do not hit SIGKILL waiting on idle clients
      server.closeIdleConnections?.();
    });
    await pool.end();
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  return { server, pool };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start pricing-service:', err);
    process.exit(1);
  });
}
