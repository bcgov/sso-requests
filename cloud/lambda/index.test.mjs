import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from './index.mjs';

const environment = {
  APP_URL: 'https://example.gov.bc.ca',
  API_AUTH_SECRET: 'secret',
  RC_SSO_OPS_WEBHOOK: 'https://chat.example.gov.bc.ca/hooks/secret',
  S3_BUCKET: 'contact-bucket',
  OBJECT_PREFIX: 'client-contacts/',
  RETENTION_FILE_COUNT: '7',
  RETENTION_DAYS: '7',
};

const response = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
  text: async () => JSON.stringify(payload),
});

test('exports the authenticated API response and retains only the newest seven files', async () => {
  const now = new Date('2026-12-08T03:00:00.000Z');
  const existingObjects = Array.from({ length: 7 }, (_, index) => ({
    Key: `client-contacts/file-${index}.json`,
    LastModified: new Date(now.getTime() - (index + 1) * 60_000),
  }));
  existingObjects.push({
    Key: 'client-contacts/old.json',
    LastModified: new Date('2026-11-30T03:00:00.000Z'),
  });

  const calls = [];
  const s3 = {
    putObject: async (...args) => calls.push(['put', ...args]),
    listObjects: async () => [
      ...existingObjects,
      {
        Key: 'client-contacts/client-contact-list-2026-12-08T03-00-00Z.json',
        LastModified: now,
      },
    ],
    deleteObjects: async (...args) => calls.push(['delete', ...args]),
  };
  const fetchImpl = async (url, options) => {
    calls.push(['fetch', url, options]);
    return response({ success: true, data: ['admin@example.gov.bc.ca'] });
  };

  const result = await run({
    env: environment,
    now,
    fetchImpl,
    s3,
    logger: { info: () => undefined },
  });

  assert.deepEqual(result, {
    bucket: 'contact-bucket',
    key: 'client-contacts/client-contact-list-2026-12-08T03-00-00Z.json',
    contactCount: 1,
  });
  assert.equal(calls[0][1], 'https://example.gov.bc.ca/api/client-contact-list');
  assert.equal(calls[0][2].headers.Authorization, 'secret');
  assert.equal(calls[2][0], 'delete');
  assert.equal(calls[2][1], 'contact-bucket');
  assert.deepEqual([...calls[2][2]].sort(), ['client-contacts/old.json', 'client-contacts/file-6.json'].sort());
});

test('alerts operations and rethrows when the API request fails', async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.includes('/api/client-contact-list')) return response({ success: false }, 503);
    return response({ ok: true });
  };
  const s3 = {
    putObject: async () => assert.fail('S3 write should not run'),
    listObjects: async () => assert.fail('S3 listing should not run'),
    deleteObjects: async () => assert.fail('S3 deletion should not run'),
  };

  await assert.rejects(() => run({ env: environment, fetchImpl, s3, logger: { info: () => undefined } }), /HTTP 503/);
  assert.deepEqual(requests, [
    'https://example.gov.bc.ca/api/client-contact-list',
    'https://chat.example.gov.bc.ca/hooks/secret',
  ]);
});
