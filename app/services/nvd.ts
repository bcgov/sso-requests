import createHttpError from 'http-errors';
import type {
  NvdAffectedProduct,
  NvdCvssMetric,
  NvdReference,
  NvdSsvcAssessment,
  NvdVulnerability,
  NvdVulnerabilityReport,
} from '@app/types/nvd';

const NVD_KEYCLOAK_CVE_ENDPOINT = 'https://nvd.nist.gov/public/service/rest/json/nvd/cve/search/results';
const PUBLISH_DATE_RANGE_DAYS = 5;
const REQUEST_TIMEOUT_MS = 30_000;

type JsonRecord = Record<string, unknown>;
type NvdDateRange = { rangeStart: string; rangeEnd: string };

const formatUtcDate = (date: Date) => date.toISOString().slice(0, 10);

export const getKeycloakVulnerabilityDateRange = (now = new Date()): NvdDateRange => {
  const rangeEnd = new Date(now);
  rangeEnd.setUTCHours(0, 0, 0, 0);
  const rangeStart = new Date(rangeEnd);
  rangeStart.setUTCDate(rangeStart.getUTCDate() - PUBLISH_DATE_RANGE_DAYS);

  return {
    rangeStart: formatUtcDate(rangeStart),
    rangeEnd: formatUtcDate(rangeEnd),
  };
};

export const getNvdKeycloakCveUrl = ({ rangeStart, rangeEnd }: NvdDateRange) => {
  const url = new URL(NVD_KEYCLOAK_CVE_ENDPOINT);
  url.searchParams.set('publishDateRangeStart', rangeStart);
  url.searchParams.set('publishDateRangeEnd', rangeEnd);
  url.searchParams.set('sortOrder', '3');
  url.searchParams.set('sortDirection', '2');
  url.searchParams.set('keyword', 'keycloak');
  url.searchParams.set('resultType', 'records');
  return url.toString();
};

const asRecord = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

const safeWebUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const uniqueStrings = (values: string[]) => Array.from(new Set(values.filter(Boolean)));

const badGateway = (message: string, cause?: unknown) => {
  const error = new createHttpError.BadGateway(message);
  if (cause !== undefined) Object.defineProperty(error, 'cause', { value: cause, enumerable: true });
  return error;
};

const normalizeMetrics = (cve: JsonRecord): NvdCvssMetric[] => {
  const metrics = asRecord(cve.metrics);
  const metricGroups = [
    ['cvssMetricV40', '4.0'],
    ['cvssMetricV31', '3.1'],
    ['cvssMetricV30', '3.0'],
    ['cvssMetricV2', '2.0'],
  ] as const;

  return metricGroups.flatMap(([groupName, fallbackVersion]) =>
    asArray(metrics[groupName]).map((rawMetric) => {
      const metric = asRecord(rawMetric);
      const cvssData = asRecord(metric.cvssData);
      const score = cvssData.baseScore ?? metric.baseScore;
      return {
        version: asString(cvssData.version) || fallbackVersion,
        source: asString(metric.source) || 'Unknown source',
        type: asString(metric.type),
        score: typeof score === 'number' ? score.toFixed(1) : null,
        severity: asString(cvssData.baseSeverity) || asString(metric.baseSeverity) || 'Not provided',
        vector: asString(cvssData.vectorString) || asString(metric.vectorString),
      };
    }),
  );
};

const normalizeWeaknesses = (cve: JsonRecord) =>
  uniqueStrings(
    asArray(cve.weaknesses).flatMap((rawWeakness) =>
      asArray(asRecord(rawWeakness).description).map((rawDescription) => asString(asRecord(rawDescription).value)),
    ),
  );

const normalizeAffectedProducts = (cve: JsonRecord): NvdAffectedProduct[] =>
  asArray(cve.affected).flatMap((rawAffected) => {
    const affected = asRecord(rawAffected);
    return asArray(affected.affectedData).map((rawProduct) => {
      const product = asRecord(rawProduct);
      return {
        vendor: asString(product.vendor),
        product: asString(product.product),
        packageName: asString(product.packageName),
        defaultStatus: asString(product.defaultStatus),
        cpes: asArray(product.cpes).map(asString).filter(Boolean),
      };
    });
  });

const normalizeReferences = (cve: JsonRecord): NvdReference[] =>
  asArray(cve.references).flatMap((rawReference) => {
    const reference = asRecord(rawReference);
    const url = safeWebUrl(reference.url);
    return url ? [{ url, source: asString(reference.source) }] : [];
  });

const normalizeSsvcAssessments = (cve: JsonRecord): NvdSsvcAssessment[] =>
  asArray(asRecord(cve.metrics).ssvcV203).map((rawAssessment) => {
    const assessment = asRecord(rawAssessment);
    const data = asRecord(assessment.ssvcData);
    return {
      role: asString(data.role),
      version: asString(data.version),
      options: asArray(data.options).flatMap((rawOption) => {
        const [entry] = Object.entries(asRecord(rawOption));
        return entry && typeof entry[1] === 'string' ? [{ name: entry[0], value: entry[1] }] : [];
      }),
    };
  });

const normalizeVulnerability = (rawVulnerability: unknown): NvdVulnerability => {
  const cve = asRecord(asRecord(rawVulnerability).cve);
  const id = asString(cve.id);
  if (!id) throw badGateway('NVD returned a vulnerability without a CVE identifier');

  const englishDescription = asArray(cve.descriptions).find(
    (rawDescription) => asString(asRecord(rawDescription).lang) === 'en',
  );

  return {
    id,
    source: asString(cve.sourceIdentifier) || 'Not provided',
    published: asString(cve.published),
    lastModified: asString(cve.lastModified),
    status: asString(cve.vulnStatus) || 'Not provided',
    description: asString(asRecord(englishDescription).value) || 'No English description was provided.',
    metrics: normalizeMetrics(cve),
    weaknesses: normalizeWeaknesses(cve),
    affectedProducts: normalizeAffectedProducts(cve),
    references: normalizeReferences(cve),
    ssvcAssessments: normalizeSsvcAssessments(cve),
  };
};

const extractGrids = (payload: JsonRecord): JsonRecord[] => {
  if (Array.isArray(payload.response)) {
    const grids = payload.response.map((entry) => asRecord(asRecord(entry).grid));
    if (grids.some((grid) => !Array.isArray(grid.vulnerabilities))) {
      throw badGateway('NVD returned a response grid without vulnerabilities');
    }
    return grids;
  }
  if (Array.isArray(payload.vulnerabilities)) return [payload];
  if (payload.grid && typeof payload.grid === 'object') {
    const grid = asRecord(payload.grid);
    if (!Array.isArray(grid.vulnerabilities)) {
      throw badGateway('NVD returned a response grid without vulnerabilities');
    }
    return [grid];
  }
  throw badGateway('NVD returned an unrecognized response format');
};

export const parseKeycloakVulnerabilityResponse = (
  payload: unknown,
  { rangeStart, rangeEnd }: NvdDateRange,
): NvdVulnerabilityReport => {
  const grids = extractGrids(asRecord(payload));
  const allVulnerabilities = grids.flatMap((grid) => asArray(grid.vulnerabilities).map(normalizeVulnerability));
  const vulnerabilities = Array.from(
    new Map(allVulnerabilities.map((vulnerability) => [vulnerability.id, vulnerability])).values(),
  );
  const reportedTotal = grids.reduce((total, grid) => {
    const gridTotal = grid.totalResults;
    return total + (typeof gridTotal === 'number' ? gridTotal : 0);
  }, 0);

  return {
    rangeStart,
    rangeEnd,
    generatedAt: asString(grids[0]?.timestamp) || new Date().toISOString(),
    totalResults: Math.max(reportedTotal, vulnerabilities.length),
    vulnerabilities,
    countLabel: vulnerabilities.length === 1 ? 'vulnerability' : 'vulnerabilities',
  };
};

export const fetchKeycloakVulnerabilityReport = async (): Promise<NvdVulnerabilityReport> => {
  const dateRange = getKeycloakVulnerabilityDateRange();
  let response: Response;
  try {
    response = await fetch(getNvdKeycloakCveUrl(dateRange), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'bcgov-sso-requests',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw badGateway('Unable to retrieve Keycloak vulnerabilities from NVD', error);
  }

  if (!response.ok) {
    throw badGateway(`NVD returned HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw badGateway('NVD returned invalid JSON', error);
  }

  return parseKeycloakVulnerabilityResponse(payload, dateRange);
};
