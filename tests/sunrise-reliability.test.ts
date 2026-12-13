import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SunriseConnector } from '../src/providers/sunrise.js';

class MockSunrise extends SunriseConnector {
  calls = 0;
  reply: unknown = { ok: true, generatedAt: new Date().toISOString(), assets: [{ symbol: 'AAPL' }] };
  failure: Error | null = null;
  protected override async restGet<T>(): Promise<T> {
    this.calls++;
    if (this.failure) throw this.failure;
    return this.reply as T;
  }
}

test('Sunrise reuses a fresh cache and refreshes it after 45 seconds', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const client = new MockSunrise();
  await client.snapshot();
  await client.snapshot();
  assert.equal(client.calls, 1);
  now += 45_000;
  client.reply = { ok: true, generatedAt: new Date(now).toISOString(), assets: [{ symbol: 'NVDA' }] };
  assert.equal((await client.snapshot()).assets[0]?.symbol, 'NVDA');
  assert.equal(client.calls, 2);
});

test('Sunrise coalesces concurrent requests', async () => {
  const client = new MockSunrise();
  await Promise.all([client.snapshot(), client.snapshot(), client.snapshot(true)]);
  assert.equal(client.calls, 1);
});

test('Sunrise rejects unsuccessful or malformed upstream snapshots', async () => {
  const client = new MockSunrise();
  for (const reply of [
    { ok: false, generatedAt: new Date().toISOString(), assets: [] },
    { ok: true, generatedAt: 'not a timestamp', assets: [] },
    { ok: true, generatedAt: new Date(Date.now() + 60_000).toISOString(), assets: [] },
    { ok: true, generatedAt: new Date().toISOString(), assets: [null] },
    { ok: true, generatedAt: new Date().toISOString() },
  ]) {
    client.reply = reply;
    await assert.rejects(client.snapshot(true), /sunrise:/);
  }
});

test('Sunrise status probes the upstream and reports stale, empty or unavailable data', async () => {
  const client = new MockSunrise();
  await client.snapshot();
  client.reply = { ok: true, generatedAt: new Date(Date.now() - 180_000).toISOString(), assets: [{ symbol: 'AAPL' }] };
  assert.match((await client.status()).error ?? '', /stale snapshot/);
  assert.equal(client.calls, 2);
  client.reply = { ok: true, generatedAt: new Date().toISOString(), assets: [] };
  assert.match((await client.status()).error ?? '', /empty asset universe/);
  client.failure = new Error('upstream unavailable');
  assert.match((await client.status()).error ?? '', /upstream unavailable/);
  await assert.rejects(client.snapshot(), /upstream unavailable/);
});
