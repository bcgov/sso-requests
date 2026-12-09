const DEFAULT_RETENTION_FILE_COUNT = 7;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

const requiredEnvironment = (name, env) => {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const contactsUrl = (appUrl) => new URL('/api/client-contact-list', `${appUrl.replace(/\/+$/, '')}/`).toString();

const fileTimestamp = (date) =>
  date
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replaceAll(':', '-');

const parsePositiveInteger = (value, fallback, name) => {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
};

const requestWithTimeout = async (fetchImpl, url, options, timeoutMs) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
};

const fetchClientContacts = async ({ appUrl, secret, fetchImpl, timeoutMs }) => {
  const response = await requestWithTimeout(
    fetchImpl,
    contactsUrl(appUrl),
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: secret,
      },
    },
    timeoutMs,
  );

  if (!response.ok) {
    throw new Error(`CSS Client Contact List API returned HTTP ${response.status}`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Contact API returned invalid JSON');
  }

  if (payload?.success !== true || !Array.isArray(payload.data)) {
    throw new Error('Contact API returned an invalid response');
  }

  return payload;
};

const notifyOps = async ({ webhook, fetchImpl, error, timeoutMs }) => {
  if (!webhook) return;

  try {
    const response = await requestWithTimeout(
      fetchImpl,
      webhook,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          projectName: 'client-contact-export',
          message: `Failed to retrieve the CSS client contact list: ${error.message}`,
          statusCode: 'ERROR',
        }),
      },
      timeoutMs,
    );

    if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
  } catch (notificationError) {
    console.error('Failed to publish client contact export alert', notificationError);
  }
};

const pruneExports = async ({ s3, bucket, prefix, now, retentionFileCount, retentionDays }) => {
  const objects = await s3.listObjects(bucket, prefix);
  const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const sorted = [...objects].sort(
    (left, right) => new Date(right.LastModified).getTime() - new Date(left.LastModified).getTime(),
  );
  const keysToDelete = new Set();

  for (const object of sorted) {
    if (object.Key && new Date(object.LastModified).getTime() < cutoff) keysToDelete.add(object.Key);
  }

  for (const object of sorted.slice(retentionFileCount)) {
    if (object.Key) keysToDelete.add(object.Key);
  }

  if (keysToDelete.size > 0) await s3.deleteObjects(bucket, [...keysToDelete]);
};

const loadS3 = async () => {
  const { DeleteObjectsCommand, PutObjectCommand, S3Client, paginateListObjectsV2 } = await import(
    '@aws-sdk/client-s3'
  );
  const client = new S3Client({});

  return {
    async putObject(bucket, key, body) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
        }),
      );
    },
    async listObjects(bucket, prefix) {
      const pages = await Array.fromAsync(paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: prefix }));
      return pages.flatMap((page) => page.Contents ?? []);
    },
    async deleteObjects(bucket, keys) {
      const chunks = Array.from({ length: Math.ceil(keys.length / 1000) }, (_, index) =>
        keys.slice(index * 1000, (index + 1) * 1000),
      );
      const responses = await Promise.all(
        chunks.map((chunk) =>
          client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: chunk.map((Key) => ({ Key })) },
            }),
          ),
        ),
      );
      const errors = responses.flatMap((response) => response.Errors ?? []);

      if (errors.length > 0) {
        throw new Error(
          `Failed to delete ${errors.length} S3 object${errors.length === 1 ? '' : 's'}: ${errors
            .map(({ Key, Code }) => `${Key ?? 'unknown'} (${Code ?? 'unknown error'})`)
            .join(', ')}`,
        );
      }
    },
  };
};

export const run = async ({
  env = process.env,
  event = {},
  fetchImpl = fetch,
  now = event.time ? new Date(event.time) : new Date(),
  s3 = undefined,
  logger = console,
} = {}) => {
  const appUrl = requiredEnvironment('APP_URL', env);
  const secret = requiredEnvironment('API_AUTH_SECRET', env);
  const bucket = requiredEnvironment('S3_BUCKET', env);
  const webhook = requiredEnvironment('RC_SSO_OPS_WEBHOOK', env);
  const prefix = env.OBJECT_PREFIX || 'client-contacts/';
  const retentionFileCount = parsePositiveInteger(
    env.RETENTION_FILE_COUNT,
    DEFAULT_RETENTION_FILE_COUNT,
    'RETENTION_FILE_COUNT',
  );
  const retentionDays = parsePositiveInteger(env.RETENTION_DAYS, DEFAULT_RETENTION_DAYS, 'RETENTION_DAYS');
  const timeoutMs = parsePositiveInteger(env.REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, 'REQUEST_TIMEOUT_MS');

  let payload;
  try {
    payload = await fetchClientContacts({ appUrl, secret, fetchImpl, timeoutMs });
  } catch (error) {
    await notifyOps({ webhook, fetchImpl, error, timeoutMs });
    throw error;
  }

  const client = s3 ?? (await loadS3());
  const key = `${prefix.replace(/\/?$/, '/')}client-contact-list-${fileTimestamp(now)}.json`;
  await client.putObject(bucket, key, `${JSON.stringify(payload, null, 2)}\n`);
  await pruneExports({ s3: client, bucket, prefix, now, retentionFileCount, retentionDays });

  logger.info('Client contact list exported', { bucket, key });
  return { bucket, key, contactCount: payload.data.length };
};

export const handler = async (event) => run({ event });
