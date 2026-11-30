import assert from 'node:assert/strict';
import test from 'node:test';
import { getColorExtractionPoints } from './pricing';

test('standard and Pro precharge use their respective per-image prices', () => {
  assert.equal(getColorExtractionPoints(), 15);
  assert.equal(getColorExtractionPoints('pro'), 30);
});

test('each extraction tier submits one global request with the existing portrait ratio', async () => {
  const { runRunningHubImageEditWithMetaFromUrl } = await import('./psydoImageEdits');
  const originalFetch = global.fetch;
  const previousKey = process.env.RUNNINGHUB_API_KEY;
  process.env.RUNNINGHUB_API_KEY = 'local-test';
  const calls: Array<{ url: string; payload: Record<string, unknown> }> = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), payload: JSON.parse(String(init?.body)) });
    return Response.json({ errorCode: 'invalid_input', errorMessage: 'test rejection' });
  };
  try {
    for (const tier of ['standard', 'pro'] as const) {
      await assert.rejects(runRunningHubImageEditWithMetaFromUrl({
        imageUrl: 'https://example.com/sample.png',
        prompt: 'extract',
        size: '1024x1792',
        resolution: tier === 'pro' ? '2k' : '1k',
        runningHubRoute: tier === 'pro' ? 'color-extraction-pro' : 'color-extraction-fidelity',
      }), /test rejection/);
    }
    assert.deepEqual(calls.map(call => [call.url, call.payload.aspectRatio, call.payload.resolution]), [
      ['https://www.runninghub.ai/openapi/v2/rhart-image-g-2.5-official-token/sunburst/edit', '9:16', '1k'],
      ['https://www.runninghub.ai/openapi/v2/rhart-image-n-pro-official/edit', '9:16', '2k'],
    ]);
  } finally {
    global.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.RUNNINGHUB_API_KEY;
    else process.env.RUNNINGHUB_API_KEY = previousKey;
  }
});
