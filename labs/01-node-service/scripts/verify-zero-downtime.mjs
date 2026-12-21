import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAB_DIR = path.resolve(__dirname, '..');
const COMPOSE_FILE = path.join(LAB_DIR, 'compose.zero-downtime.yml');
const SHIFT_SCRIPT = path.join(LAB_DIR, 'scripts', 'shift-traffic.sh');
const BASE_URL = process.env.SANDBOX_URL ?? 'http://127.0.0.1:18080';

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: LAB_DIR, stdio: 'pipe', encoding: 'utf8' });
}

async function sendQuote(previewFeature = false, closeConnection = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (previewFeature) {
    headers['X-Feature-Preview'] = 'loyalty_tier_bonus';
  }
  if (closeConnection) {
    headers['Connection'] = 'close';
  }
  const res = await fetch(`${BASE_URL}/quote`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: [{ id: '1', name: 'ZeroDowntimeItem', unitPrice: 100, quantity: 10 }],
      taxRate: 0.1,
    }),
  });
  const body = await res.json();
  return {
    status: res.status,
    version: res.headers.get('x-app-version') ?? 'unknown',
    feature: res.headers.get('x-feature-loyalty-bonus') ?? 'unknown',
    body,
  };
}

async function sampleTraffic(count) {
  // Allow asynchronous Nginx SIGHUP worker handoff to settle (~250ms)
  await new Promise((r) => setTimeout(r, 250));
  const counts = {};
  let failures = 0;
  for (let i = 0; i < count; i++) {
    try {
      const res = await sendQuote(false, true);
      if (res.status !== 200 || res.body.total !== 1045) {
        failures++;
      }
      counts[res.version] = (counts[res.version] ?? 0) + 1;
    } catch {
      failures++;
    }
  }
  return { counts, failures };
}

async function main() {
  let stopLoad = false;
  let loadTotal = 0;
  let loadFailures = 0;
  const loadVersions = {};

  const loadWorker = (async () => {
    while (!stopLoad) {
      loadTotal++;
      try {
        const res = await sendQuote(false);
        if (res.status !== 200 || res.body.total !== 1045) {
          loadFailures++;
        }
        loadVersions[res.version] = (loadVersions[res.version] ?? 0) + 1;
      } catch {
        loadFailures++;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  })();

  try {
    // 1. Baseline: 100% Blue
    run('bash', [SHIFT_SCRIPT, 'blue']);
    const baseline = await sampleTraffic(20);
    assert.equal(baseline.failures, 0);
    assert.equal(baseline.counts['1.0.0-blue'], 20);
    console.log('1. Baseline 100% Blue:', baseline);

    // 2. Dark Feature Flag preview (0% global exposure, QA/PM header ON)
    const preview = await sendQuote(true);
    assert.equal(preview.status, 200);
    assert.equal(preview.feature, 'on');
    assert.equal(preview.body.total, 990);
    console.log('2. Feature Flag Preview (X-Feature-Preview):', preview);

    // 3. Canary 50/50 split (deterministic observation across 40 requests)
    run('bash', [SHIFT_SCRIPT, 'canary-50']);
    const canary = await sampleTraffic(40);
    assert.equal(canary.failures, 0);
    assert.ok((canary.counts['1.0.0-blue'] ?? 0) > 0, 'Expected Blue traffic in Canary');
    assert.ok((canary.counts['1.1.0-green'] ?? 0) > 0, 'Expected Green traffic in Canary');
    console.log('3. Canary 50/50 Traffic Split:', canary);

    // 4. Full Cutover (B -> A) to 100% Green + (C) Drain Blue via SIGTERM
    run('bash', [SHIFT_SCRIPT, 'green', '--drain-old']);
    const greenOnly = await sampleTraffic(20);
    assert.equal(greenOnly.failures, 0);
    assert.equal(greenOnly.counts['1.1.0-green'], 20);
    console.log('4. Full Cutover 100% Green (Blue drained):', greenOnly);

    // 5. Instant Rollback: Bring Blue back up, verify (B) readiness, reload (A) -> 100% Blue
    run('docker', ['compose', '-f', COMPOSE_FILE, 'start', 'app-blue']);
    run('bash', [SHIFT_SCRIPT, 'rollback']);
    const rolledBack = await sampleTraffic(20);
    assert.equal(rolledBack.failures, 0);
    assert.equal(rolledBack.counts['1.0.0-blue'], 20);
    console.log('5. Instant Rollback to 100% Blue:', rolledBack);
  } finally {
    stopLoad = true;
    await loadWorker;
  }

  console.log('Continuous background load summary:', {
    loadTotal,
    loadFailures,
    loadVersions,
  });
  assert.equal(loadFailures, 0, `Expected 0 dropped requests during cutovers, got ${loadFailures}`);
  console.log('ALL ZERO-DOWNTIME CHECKS PASSED (0 DROPPED REQUESTS).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
