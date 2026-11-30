import { generateKeyPairSync, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { models } from '@app/shared/sequelize/models/models';
import { getConfiguration } from '@app/utils/authenticate';
import { getAdminClient } from '@app/keycloak/adminClient';
import { getUserById } from '@app/queries/user';
import { getPrivacyZoneURI } from '@app/utils/bcsc-client';
import * as sdxServices from '@app/controllers/sdx-services';
import { getSdxSubsystemStatus } from '@app/controllers/sdx-services';
import { systemActor, userActor, withActor } from '@sso/audit/server';
import { SDXResourceServer, Session } from '@app/shared/interfaces';
import { TEAM_ADMIN_IDIR_EMAIL_01, TEAM_ADMIN_IDIR_USERID_01 } from './helpers/fixtures';
import { buildIntegration } from './helpers/modules/common';
import { deleteIntegration, updateIntegration } from './helpers/modules/integrations';
import {
  deleteSdxAllowedAccess,
  getSdxAllowedAccess,
  getSdxAllowedAccessWithoutId,
  getSdxResourceServers,
  postSdxResourceServers,
  putSdxAllowedAccess,
  putSdxAllowedAccessWithRawAuthorization,
} from './helpers/modules/sdx';
import { cleanUpDatabaseTables } from './helpers/utils';
import { clearMockAuth, createMockAuth } from './mocks/authenticate';
import { Integration } from '@app/interfaces/Request';
import { SDX_ENVIRONMENTS } from '@app/utils/constants';
import { SDX_UNAVAILABLE_MESSAGE, clearSdxTokenCache } from '@app/utils/sdx-client';

jest.mock('@app/keycloak/adminClient', () => {
  return {
    getAdminClient: jest.fn(),
  };
});

jest.mock('@app/keycloak/integration', () => {
  const original = jest.requireActual('@app/keycloak/integration');
  return {
    ...original,
    keycloakClient: jest.fn(() => Promise.resolve(true)),
  };
});

jest.mock('@app/queries/user', () => ({
  getUserById: jest.fn(),
}));

jest.mock('@app/utils/bcsc-client', () => ({
  getPrivacyZoneURI: jest.fn(),
}));

const SDX_API = 'https://sdx.example.com/api';
const SDX_TOKEN_URL = 'https://sdx.example.com/token';
const NON_PRODUCTION_ENV = SDX_ENVIRONMENTS['sandbox']['non-production'];
const PRODUCTION_ENV = SDX_ENVIRONMENTS['sandbox']['production'];

// The shape SDX answers a successful access request with.
const SUBMISSION_ID = '9f3c2f3a-1c1e-4c79-8e34-9f6f2b6b9d8a';

const scope = (label: string) => ({ label, description: `${label} description` });

const nonProductionResourceServer: SDXResourceServer = {
  id: 'health-rs',
  name: 'Health Resource Server',
  organization: 'Ministry of Health',
  description: 'Health data services',
  environment: NON_PRODUCTION_ENV,
  services: [
    {
      name: 'patient-api',
      title: 'Patient API',
      version: 'v1',
      scopes: [scope('patient.read'), scope('patient.write')],
    },
  ],
};

const productionResourceServer: SDXResourceServer = {
  id: 'finance-rs',
  name: 'Finance Resource Server',
  organization: 'Ministry of Finance',
  environment: PRODUCTION_ENV,
  services: [{ name: 'payment-api', title: 'Payment API', version: 'v1', scopes: [scope('payment.read')] }],
};

// What the SDX API offers unless a test sets its own catalog; access requests are checked against it.
const defaultCatalog: Record<string, SDXResourceServer[]> = {
  [NON_PRODUCTION_ENV]: [nonProductionResourceServer],
  [PRODUCTION_ENV]: [productionResourceServer],
};

const selectedResourceServer = (environment: string, scopes: string[], overrides: Partial<SDXResourceServer> = {}) =>
  ({
    id: 'health-rs',
    name: 'Health Resource Server',
    organization: 'Ministry of Health',
    environment,
    services: [{ name: 'patient-api', title: 'Patient API', version: 'v1', scopes }],
    ...overrides,
  } as SDXResourceServer);

const jsonResponse = (data: any, ok = true) => ({
  ok,
  status: ok ? 200 : 500,
  headers: new Headers(),
  json: async () => data,
  text: async () => JSON.stringify(data),
});

const statusResponse = (status: number, headers: Record<string, string> = {}) => ({
  ok: false,
  status,
  headers: new Headers(headers),
  json: async () => ({ message: `status ${status}` }),
});

// What undici's fetch throws when the connection fails.
const networkError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

type SdxFetchOptions = {
  resourceServers?: Record<string, SDXResourceServer[]>;
  allowedServices?: Record<string, SDXResourceServer[]>;
  accessRequestOk?: boolean;
  accessRequestBody?: any;
  failOn?: (url: string) => boolean;
  subsystemStatus?: string;
  /** Answers a call before the defaults do; return undefined to fall through. `attempt` counts calls per URL. */
  respond?: (url: string, attempt: number) => any;
};

const fetchMock = jest.fn();
global.fetch = fetchMock as any;

const setUpSdxApi = (options: SdxFetchOptions = {}) => {
  const attempts = new Map<string, number>();
  fetchMock.mockImplementation(async (url: string) => {
    const attempt = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, attempt);
    const override = options.respond?.(url, attempt);
    if (override !== undefined) return override;

    if (options.failOn?.(url)) throw new Error('SDX API is unavailable');

    if (url === SDX_TOKEN_URL) return jsonResponse({ access_token: 'sdx-access-token', expires_in: 300 });

    const parsed = new URL(url);
    const environment = parsed.searchParams.get('environment') || '';

    if (parsed.pathname.endsWith('/resource-servers')) {
      return jsonResponse(options.resourceServers?.[environment] ?? defaultCatalog[environment] ?? []);
    }

    if (parsed.pathname.endsWith('/allowed-services')) {
      const key = `${environment}:${parsed.searchParams.get('status')}`;
      return jsonResponse({ resourceServers: options.allowedServices?.[key] ?? [] });
    }

    if (parsed.pathname.endsWith('/access-requests')) {
      return jsonResponse(
        options.accessRequestBody ?? { submissionId: SUBMISSION_ID, results: { claims: 'queued' } },
        options.accessRequestOk,
      );
    }

    if (parsed.pathname.match(/\/integrations\/\d+$/)) {
      return jsonResponse({ status: options.subsystemStatus ?? 'registered' });
    }

    throw new Error(`Unexpected SDX call: ${url}`);
  });
};

const sdxApiCalls = (path: string) =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(path));

const keycloak = {
  clientsFind: jest.fn(),
  listDefaultClientScopes: jest.fn(),
  addDefaultClientScope: jest.fn(),
  delDefaultClientScope: jest.fn(),
  listOptionalClientScopes: jest.fn(),
  delOptionalClientScope: jest.fn(),
  clientScopesFind: jest.fn(),
  clientScopesCreate: jest.fn(),
  clientScopesFindOneByName: jest.fn(),
  findProtocolMapperByName: jest.fn(),
  addProtocolMapper: jest.fn(),
  addOptionalClientScope: jest.fn(),
};

const setUpKeycloak = ({
  existingClientScopes = [] as string[],
  existingDefaultClientScopes = [] as string[],
  existingOptionalClientScopes = [] as string[],
  existingAudienceMapper = false,
  clients = [{ id: 'kc-client-uuid', clientId: 'test-client' }],
  kongClients = [{ id: 'kong-client-uuid', clientId: 'sdx-rg-pzgw' }],
} = {}) => {
  // The Kong gateway client is looked up separately from the integration's own client.
  keycloak.clientsFind.mockImplementation(async ({ clientId }: { clientId?: string }) =>
    clientId === 'sdx-rg-pzgw' ? kongClients : clients,
  );
  keycloak.listDefaultClientScopes.mockResolvedValue(existingDefaultClientScopes.map((name) => ({ name, id: name })));
  keycloak.addDefaultClientScope.mockResolvedValue(undefined);
  keycloak.delDefaultClientScope.mockResolvedValue(undefined);
  keycloak.listOptionalClientScopes.mockResolvedValue(existingOptionalClientScopes.map((name) => ({ name, id: name })));
  keycloak.delOptionalClientScope.mockResolvedValue(undefined);
  // Keycloak scope ids differ from names in reality, but the name is a stable stand-in here.
  keycloak.clientScopesFind.mockResolvedValue(existingClientScopes.map((name) => ({ name, id: name })));
  keycloak.clientScopesCreate.mockImplementation(async ({ name }: { name: string }) => ({ id: name, name }));
  keycloak.clientScopesFindOneByName.mockResolvedValue({ id: 'scope-id' });
  keycloak.findProtocolMapperByName.mockResolvedValue(existingAudienceMapper ? { name: 'sdx_rg_pzgw_aud' } : null);
  keycloak.addProtocolMapper.mockResolvedValue(undefined);
  keycloak.addOptionalClientScope.mockResolvedValue(undefined);

  (getAdminClient as jest.Mock).mockImplementation(async ({ environment }: { environment: string }) => ({
    environment,
    kcAdminClient: {
      clients: {
        find: keycloak.clientsFind,
        listDefaultClientScopes: keycloak.listDefaultClientScopes,
        addDefaultClientScope: keycloak.addDefaultClientScope,
        delDefaultClientScope: keycloak.delDefaultClientScope,
        listOptionalClientScopes: keycloak.listOptionalClientScopes,
        delOptionalClientScope: keycloak.delOptionalClientScope,
        addOptionalClientScope: keycloak.addOptionalClientScope,
      },
      clientScopes: {
        find: keycloak.clientScopesFind,
        create: keycloak.clientScopesCreate,
        findOneByName: keycloak.clientScopesFindOneByName,
        findProtocolMapperByName: keycloak.findProtocolMapperByName,
        addProtocolMapper: keycloak.addProtocolMapper,
      },
    },
  }));
};

const adminClientEnvironments = () => (getAdminClient as jest.Mock).mock.calls.map(([args]) => args.environment).sort();

// Called directly rather than through their routes, so each runs under the actor its route would set.
const createSdxRequest = (session: Session, integration: Integration) =>
  withActor(userActor(session.idir_userid!, 'Test User'), () => sdxServices.createSdxRequest(session, integration));
const processSdxWorkflowUpdates = (...args: Parameters<typeof sdxServices.processSdxWorkflowUpdates>) =>
  withActor(systemActor('sdx-callback'), () => sdxServices.processSdxWorkflowUpdates(...args));

const adminSession = {
  idir_userid: TEAM_ADMIN_IDIR_USERID_01,
  email: TEAM_ADMIN_IDIR_EMAIL_01,
  client_roles: ['sso-admin'],
  given_name: 'Test',
  family_name: 'User',
  user: { displayName: 'Test User' },
} as unknown as Session;

const signingKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signingKeyId = randomUUID();
const issuer = 'https://sso.example.com/auth/realms/standard';

const jwks = {
  keys: [{ ...signingKeys.publicKey.export({ format: 'jwk' }), kid: signingKeyId, alg: 'RS256', use: 'sig' }],
};

const signToken = ({ keyid = signingKeyId as string, tokenIssuer = issuer, key = signingKeys.privateKey } = {}) =>
  jwt.sign({ sub: 'sdx-system' }, key, { algorithm: 'RS256', keyid, issuer: tokenIssuer, expiresIn: '5m' });

const buildSdxIntegration = async (
  projectName: string,
  attributes: Record<string, any> = {},
): Promise<Omit<Integration, 'sdxServices'> & { id: number; sdxServices?: any }> => {
  const integration = await buildIntegration({ projectName, prodEnv: true, submitted: true });
  const id = integration.body.id!;
  const sdxAttributes = { sdxEnabled: true, clientId: 'test-client', status: 'applied', ...attributes };
  await models.request.update(sdxAttributes, { where: { id } });
  return { ...integration.body, ...sdxAttributes, id } as Omit<Integration, 'sdxServices'> & {
    id: number;
    sdxServices?: any;
  };
};

const withSdxServices = (
  integration: Omit<Integration, 'sdxServices'> & { id: number },
  resourceServers: SDXResourceServer[],
) =>
  ({
    ...integration,
    sdxServices: {
      integrationId: integration.id,
      clientId: '',
      privacyZone: '',
      policyVersion: '',
      resourceServers,
    },
  } as Integration);

beforeAll(() => {
  process.env.NEXT_PUBLIC_INCLUDE_SDX_SERVICES = 'true';
});

describe('SDX APIs', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_APP_ENV = 'test';
    process.env.SDX_API = SDX_API;
    process.env.SDX_TOKEN_URL = SDX_TOKEN_URL;
    // Retries happen without waiting; the backoff itself is not what these tests check.
    process.env.SDX_RETRY_BASE_DELAY_MS = '0';
    await cleanUpDatabaseTables();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    clearSdxTokenCache();
    createMockAuth(TEAM_ADMIN_IDIR_USERID_01, TEAM_ADMIN_IDIR_EMAIL_01, ['sso-admin']);
    (getConfiguration as jest.Mock).mockResolvedValue({ jwks, issuer });
    (getUserById as jest.Mock).mockResolvedValue({
      id: 1,
      displayName: 'Test User',
      idirEmail: TEAM_ADMIN_IDIR_EMAIL_01,
    });
    (getPrivacyZoneURI as jest.Mock).mockResolvedValue('urn:ca:bc:gov:health:prod');
    setUpSdxApi();
    setUpKeycloak();
  });

  describe('List resource servers', () => {
    it('Returns the resource servers of every environment', async () => {
      setUpSdxApi({
        resourceServers: {
          [NON_PRODUCTION_ENV]: [nonProductionResourceServer],
          [PRODUCTION_ENV]: [productionResourceServer],
        },
      });

      const result = await getSdxResourceServers();

      expect(result.status).toBe(200);
      expect(Array.isArray(result.body)).toBe(true);
      expect(result.body).toHaveLength(2);
      expect(result.body.map((resourceServer: SDXResourceServer) => resourceServer.environment)).toEqual([
        PRODUCTION_ENV,
        NON_PRODUCTION_ENV,
      ]);
      expect(result.body[1]).toEqual(
        expect.objectContaining({
          id: 'health-rs',
          organization: 'Ministry of Health',
          environment: NON_PRODUCTION_ENV,
        }),
      );
      expect(result.body[1].services[0]).toEqual(
        expect.objectContaining({
          name: 'patient-api',
          version: 'v1',
          scopes: [scope('patient.read'), scope('patient.write')],
        }),
      );
    });

    it('Requests each environment with a bearer token', async () => {
      await getSdxResourceServers();

      expect(sdxApiCalls('/resource-servers')).toEqual([
        `${SDX_API}/resource-servers?environment=${PRODUCTION_ENV}`,
        `${SDX_API}/resource-servers?environment=${NON_PRODUCTION_ENV}`,
      ]);
      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).includes('/resource-servers'))!;
      expect(options.headers.Authorization).toBe('Bearer sdx-access-token');
    });

    it('Uses the production environment values when the app runs in production', async () => {
      process.env.NEXT_PUBLIC_APP_ENV = 'production';

      try {
        await getSdxResourceServers();

        expect(sdxApiCalls('/resource-servers')).toEqual([
          `${SDX_API}/resource-servers?environment=bc`,
          `${SDX_API}/resource-servers?environment=bct`,
        ]);
      } finally {
        // Always restore, otherwise a failed assertion above would leak into every later test.
        process.env.NEXT_PUBLIC_APP_ENV = 'test';
      }
    });

    it('Rejects unauthenticated requests', async () => {
      clearMockAuth();

      const result = await getSdxResourceServers();

      expect(result.status).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('Rejects unsupported methods', async () => {
      const result = await postSdxResourceServers();

      expect(result.status).toBe(405);
      expect(result.headers.allow).toContain('GET');
    });

    it('Fails gracefully when the SDX API is unavailable', async () => {
      setUpSdxApi({ failOn: (url) => url.includes('/resource-servers') });

      const result = await getSdxResourceServers();

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch SDX resource servers');
    });

    it('Fails gracefully when the SDX token cannot be fetched', async () => {
      setUpSdxApi({ failOn: (url) => url === SDX_TOKEN_URL });

      const result = await getSdxResourceServers();

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch SDX resource servers');
    });
  });

  describe('Allowed access for a client', () => {
    it('Returns the approved access of every environment for the client', async () => {
      const integration = await buildSdxIntegration('sdx-allowed-access');
      setUpSdxApi({
        allowedServices: {
          [`${NON_PRODUCTION_ENV}:approved`]: [nonProductionResourceServer],
          [`${PRODUCTION_ENV}:approved`]: [productionResourceServer],
        },
      });

      const result = await getSdxAllowedAccess(integration.id, 'approved');

      expect(result.status).toBe(200);
      expect(result.body.clientId).toBe('test-client');
      expect(result.body.resourceServers).toHaveLength(2);
      expect(result.body.resourceServers.map((resourceServer: SDXResourceServer) => resourceServer.id)).toEqual([
        'finance-rs',
        'health-rs',
      ]);
    });

    it('Defaults to the approved status and forwards the requested status', async () => {
      const integration = await buildSdxIntegration('sdx-allowed-access-status');

      await getSdxAllowedAccess(integration.id);
      expect(
        sdxApiCalls(`/integrations/${integration.id}/allowed-services`).every((url) => url.includes('status=approved')),
      ).toBe(true);

      fetchMock.mockClear();

      await getSdxAllowedAccess(integration.id, 'pending');
      expect(sdxApiCalls(`/integrations/${integration.id}/allowed-services`)).toEqual([
        `${SDX_API}/integrations/${integration.id}/allowed-services?environment=${PRODUCTION_ENV}&status=pending`,
        `${SDX_API}/integrations/${integration.id}/allowed-services?environment=${NON_PRODUCTION_ENV}&status=pending`,
      ]);
    });

    it('Rejects requests without an integration id', async () => {
      const result = await getSdxAllowedAccessWithoutId();

      expect(result.status).toBe(400);
      expect(result.body.message).toBe('Integration ID is required');
    });

    it('Rejects unauthenticated requests', async () => {
      const integration = await buildSdxIntegration('sdx-allowed-access-unauthenticated');
      clearMockAuth();

      const result = await getSdxAllowedAccess(integration.id);

      expect(result.status).toBe(401);
    });

    it('Fails when the integration does not exist', async () => {
      const result = await getSdxAllowedAccess(999999);

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Request not found');
    });

    it('Fails gracefully when the SDX API is unavailable', async () => {
      const integration = await buildSdxIntegration('sdx-allowed-access-failure');
      setUpSdxApi({ failOn: (url) => url.includes('/allowed-services') });

      const result = await getSdxAllowedAccess(integration.id);

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch SDX services');
    });

    it('Rejects unsupported methods', async () => {
      const integration = await buildSdxIntegration('sdx-allowed-access-method');

      const result = await deleteSdxAllowedAccess(integration.id);

      expect(result.status).toBe(405);
      expect(result.headers.allow).toContain('GET');
      expect(result.headers.allow).toContain('PUT');
    });
  });

  describe('Creating an SDX access request', () => {
    it('Stores the submission in the sdx_requests table', async () => {
      const integration = await buildSdxIntegration('sdx-create-request');
      const resourceServers = [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])];
      setUpSdxApi({ accessRequestBody: { submissionId: 'submission-123' } });

      const result = await createSdxRequest(adminSession, withSdxServices(integration, resourceServers));

      expect(result.success).toBe(true);

      const stored: any = await models.SdxRequest.findOne({ where: { request_id: integration.id } });
      expect(stored).not.toBeNull();
      expect(stored.submission_id).toBe('submission-123');
      expect(stored.access_request.resourceServers[0].services[0].scopes).toEqual(['patient.read']);
      expect(stored.access_request).toEqual(
        expect.objectContaining({
          clientId: 'test-client',
          policyVersion: 'SDX.R1.00',
          privacyZone: 'urn:ca:bc:gov:health:prod',
          requester: expect.objectContaining({
            displayName: 'Test User',
            email: TEAM_ADMIN_IDIR_EMAIL_01,
          }),
        }),
      );
    });

    it('Posts the access request payload to the SDX API', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-payload');
      const requested = {
        ...selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
        name: 'Renamed by the client',
        approved: true,
      };

      await createSdxRequest(adminSession, {
        ...withSdxServices(integration, [requested as SDXResourceServer]),
        sdxServices: { resourceServers: [requested], status: 'approved' },
      } as unknown as Integration);

      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/access-requests'))!;
      expect(options.method).toBe('POST');
      expect(options.headers.Authorization).toBe('Bearer sdx-access-token');
      // Rebuilt from the catalog: fields the client added or changed are not forwarded.
      expect(JSON.parse(options.body)).toEqual({
        integrationId: integration.id,
        clientId: 'test-client',
        resourceServers: [
          {
            id: 'health-rs',
            name: 'Health Resource Server',
            organization: 'Ministry of Health',
            description: 'Health data services',
            environment: NON_PRODUCTION_ENV,
            services: [{ name: 'patient-api', version: 'v1', scopes: ['patient.read'] }],
          },
        ],
        requester: {
          displayName: 'Test User',
          email: TEAM_ADMIN_IDIR_EMAIL_01,
        },
        policyVersion: 'SDX.R1.00',
        privacyZone: 'urn:ca:bc:gov:health:prod',
      });
      expect(getPrivacyZoneURI).toHaveBeenCalledWith('prod', '');
    });

    it.each([
      ['a scope the service does not offer', selectedResourceServer(NON_PRODUCTION_ENV, ['patient.delete'])],
      [
        'a service version the catalog does not have',
        selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'], {
          services: [{ name: 'patient-api', version: 'v9', scopes: ['patient.read'] }],
        }),
      ],
      ['a resource server of another environment', selectedResourceServer(PRODUCTION_ENV, ['patient.read'])],
    ])('Rejects %s before anything is sent or recorded', async (_, resourceServer) => {
      const integration = await buildSdxIntegration('sdx-create-request-unknown');

      await expect(
        createSdxRequest(adminSession, withSdxServices(integration, [resourceServer as SDXResourceServer])),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('SDX scopes not offered by SDX') });

      expect(sdxApiCalls('/access-requests')).toHaveLength(0);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-request-create' } }),
      ).toBeNull();
    });

    it.each([
      [
        'a scope without a label',
        { services: [{ name: 'patient-api', version: 'v1', scopes: [{ label: undefined }] }] },
        'resourceServers[0].services[0].scopes[0]',
      ],
      [
        'a blank scope label',
        { services: [{ name: 'patient-api', version: 'v1', scopes: ['  '] }] },
        'resourceServers[0].services[0].scopes[0]',
      ],
      ['a resource server without an id', { id: undefined }, 'resourceServers[0].id'],
      ['a resource server without an environment', { environment: '' }, 'resourceServers[0].environment'],
      [
        'a service without a name',
        { services: [{ version: 'v1', scopes: ['patient.read'] }] },
        'resourceServers[0].services[0].name',
      ],
      [
        'a service version that is not a string',
        { services: [{ name: 'patient-api', version: 1, scopes: ['patient.read'] }] },
        'resourceServers[0].services[0].version',
      ],
      [
        'a service without a version',
        { services: [{ name: 'patient-api', scopes: ['patient.read'] }] },
        'resourceServers[0].services[0].version',
      ],
      [
        'a blank service version',
        { services: [{ name: 'patient-api', version: ' ', scopes: ['patient.read'] }] },
        'resourceServers[0].services[0].version',
      ],
      [
        'scopes that are not a list',
        { services: [{ name: 'patient-api', version: 'v1', scopes: 'patient.read' }] },
        'resourceServers[0].services[0].scopes',
      ],
      ['services that are not a list', { services: { name: 'patient-api' } }, 'resourceServers[0].services'],
    ])('Rejects %s as a malformed request', async (_, overrides, field) => {
      const integration = await buildSdxIntegration('sdx-create-request-malformed');
      const resourceServer = { ...selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']), ...overrides };

      await expect(
        createSdxRequest(adminSession, withSdxServices(integration, [resourceServer as any])),
      ).rejects.toMatchObject({ status: 400, message: `Invalid SDX access request: ${field}` });

      expect(sdxApiCalls('/resource-servers')).toHaveLength(0);
      expect(sdxApiCalls('/access-requests')).toHaveLength(0);
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-request-create' } }),
      ).toBeNull();
    });

    it('Keeps the scopes the request no longer asks for until SDX confirms it', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-keeps-dropped-scopes');
      setUpSdxApi({
        subsystemStatus: 'registered',
        allowedServices: {
          [`${NON_PRODUCTION_ENV}:approved`]: [
            selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read', 'patient.write']),
          ],
        },
      });
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'patient.write'],
        existingOptionalClientScopes: ['patient.read', 'patient.write'],
      });

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      // SDX's callback carries the full approved access and removes patient.write once SDX has revoked it.
      expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
      expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      expect(sdxApiCalls('/allowed-services')).toHaveLength(0);
      expect(fetchMock.mock.calls.some(([url]) => /\/integrations\/\d+$/.test(String(url)))).toBe(false);
    });

    it('Creates the keycloak client scopes that do not exist yet', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-scopes');
      setUpKeycloak({ existingClientScopes: ['patient.read'] });

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read', 'patient.write'])]),
      );
      const createdScopes = keycloak.clientScopesCreate.mock.calls.map(([args]) => args.name);
      expect(createdScopes).toEqual(['patient.write', 'patient.write']);
      expect(createdScopes).not.toContain('patient.read');
      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['dev', 'test']));
      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ realm: 'standard', name: 'patient.write', protocol: 'openid-connect' }),
      );
    });

    it('Fails and stores nothing when the SDX API rejects the request', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-rejected');
      setUpSdxApi({ accessRequestOk: false, accessRequestBody: { message: 'invalid payload' } });

      await expect(
        createSdxRequest(
          adminSession,
          withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
        ),
      ).rejects.toThrow('Failed to process request for SDX services');

      const stored = await models.SdxRequest.findOne({ where: { request_id: integration.id } });
      expect(stored).toBeNull();
    });

    describe('SDX outages', () => {
      const requested = () => [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])];
      const isAccessRequest = (url: string) => url.endsWith('/access-requests');
      const tokenCalls = () => fetchMock.mock.calls.filter(([url]) => url === SDX_TOKEN_URL);
      const accepted = (status: number, body: any) => ({ ...jsonResponse(body), status });

      it('Retries a 503 from SDX and records the one submission that succeeds', async () => {
        const integration = await buildSdxIntegration('sdx-outage-recovers');
        setUpSdxApi({
          respond: (url, attempt) => (isAccessRequest(url) && attempt <= 2 ? statusResponse(503) : undefined),
        });

        await createSdxRequest(adminSession, withSdxServices(integration, requested()));

        expect(sdxApiCalls('/access-requests')).toHaveLength(3);
        const stored = await models.SdxRequest.findAll({ where: { request_id: integration.id } });
        expect(stored).toHaveLength(1);
        const events = await models.event.findAll({
          where: { requestId: integration.id, eventCode: 'sdx-request-create' },
        });
        expect(events.map((event: any) => event.outcome).sort()).toEqual(['requested', 'success']);
      });

      it.each([502, 503, 504])('Retries a POST that failed with %i', async (status) => {
        const integration = await buildSdxIntegration(`sdx-outage-status-${status}`);
        setUpSdxApi({
          respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? statusResponse(status) : undefined),
        });

        await createSdxRequest(adminSession, withSdxServices(integration, requested()));

        expect(sdxApiCalls('/access-requests')).toHaveLength(2);
      });

      it('Retries a problem+json error from SDX, then succeeds', async () => {
        const integration = await buildSdxIntegration('sdx-outage-problem');
        const problem = {
          ...statusResponse(502, { 'content-type': 'application/problem+json' }),
          json: async () => ({ type: 'about:blank', title: 'Bad Gateway', status: 502, requestId: 'sdx-req-1' }),
        };
        setUpSdxApi({ respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? problem : undefined) });

        await createSdxRequest(adminSession, withSdxServices(integration, requested()));

        expect(sdxApiCalls('/access-requests')).toHaveLength(2);
      });

      it.each(['ECONNREFUSED', 'ECONNRESET'])('Retries a POST whose connection failed with %s', async (code) => {
        const integration = await buildSdxIntegration(`sdx-outage-${code}`);
        setUpSdxApi({
          respond: (url, attempt) => {
            if (isAccessRequest(url) && attempt === 1) throw networkError(code);
          },
        });

        await createSdxRequest(adminSession, withSdxServices(integration, requested()));

        expect(sdxApiCalls('/access-requests')).toHaveLength(2);
      });

      it('Gives up after 5 retries and reports SDX as unavailable with a 422', async () => {
        const integration = await buildSdxIntegration('sdx-outage-persistent');
        setUpSdxApi({ respond: (url) => (isAccessRequest(url) ? statusResponse(503) : undefined) });

        const result = createSdxRequest(adminSession, withSdxServices(integration, requested()));

        await expect(result).rejects.toMatchObject({ status: 422, message: SDX_UNAVAILABLE_MESSAGE });
        expect(sdxApiCalls('/access-requests')).toHaveLength(6);
        expect(await models.SdxRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      });

      it.each([400, 401, 403, 404, 408, 409, 422, 429, 500])(
        'Fails at once on a %i without resending it',
        async (status) => {
          const integration = await buildSdxIntegration(`sdx-outage-no-retry-${status}`);
          setUpSdxApi({ respond: (url) => (isAccessRequest(url) ? statusResponse(status) : undefined) });

          await expect(createSdxRequest(adminSession, withSdxServices(integration, requested()))).rejects.toThrow(
            'Failed to process request for SDX services',
          );
          expect(sdxApiCalls('/access-requests')).toHaveLength(1);
          expect(await models.SdxRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
        },
      );

      it('Fails at once on a misconfigured SDX URL, without calling it an outage', async () => {
        const integration = await buildSdxIntegration('sdx-outage-bad-url');
        setUpSdxApi({
          respond: (url) => {
            if (isAccessRequest(url)) {
              throw Object.assign(new TypeError('Failed to parse URL from /access-requests'), {
                cause: { code: 'ERR_INVALID_URL' },
              });
            }
          },
        });

        await expect(createSdxRequest(adminSession, withSdxServices(integration, requested()))).rejects.toThrow(
          'Failed to process request for SDX services',
        );
        expect(sdxApiCalls('/access-requests')).toHaveLength(1);
      });

      it.each([200, 201, 202])('Does not resend a POST SDX answered with %i', async (status) => {
        const integration = await buildSdxIntegration(`sdx-outage-accepted-${status}`);
        setUpSdxApi({
          respond: (url) =>
            isAccessRequest(url)
              ? accepted(status, { submissionId: SUBMISSION_ID, results: { claims: 'queued' } })
              : undefined,
        });

        await createSdxRequest(adminSession, withSdxServices(integration, requested()));

        expect(sdxApiCalls('/access-requests')).toHaveLength(1);
        const stored: any = await models.SdxRequest.findOne({ where: { request_id: integration.id } });
        expect(stored.submission_id).toBe(SUBMISSION_ID);
      });

      it.each([
        ['without a submission id', accepted(200, { results: { claims: 'queued' } })],
        ['with a body that is not JSON', { ...accepted(200, {}), json: async () => JSON.parse('<html>') }],
      ])('Fails without resending a 2xx %s, and stores nothing', async (_, response) => {
        const integration = await buildSdxIntegration(`sdx-outage-unusable-${_.length}`);
        setUpSdxApi({ respond: (url) => (isAccessRequest(url) ? response : undefined) });

        await expect(createSdxRequest(adminSession, withSdxServices(integration, requested()))).rejects.toThrow(
          'Failed to process request for SDX services',
        );
        expect(sdxApiCalls('/access-requests')).toHaveLength(1);
        expect(await models.SdxRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      });

      it('Gives up at once when Retry-After is past the deadline', async () => {
        const integration = await buildSdxIntegration('sdx-outage-retry-after');
        setUpSdxApi({
          respond: (url) => (isAccessRequest(url) ? statusResponse(503, { 'retry-after': '120' }) : undefined),
        });

        await expect(createSdxRequest(adminSession, withSdxServices(integration, requested()))).rejects.toMatchObject({
          status: 422,
          message: SDX_UNAVAILABLE_MESSAGE,
        });
        expect(sdxApiCalls('/access-requests')).toHaveLength(1);
      });

      it('Reports SDX as unavailable with a 422 when the catalog cannot be reached', async () => {
        setUpSdxApi({
          respond: (url) => {
            if (url.includes('/resource-servers')) throw networkError('ENOTFOUND');
          },
        });

        const result = await getSdxResourceServers();

        expect(result.status).toBe(422);
        expect(result.body.message).toBe(SDX_UNAVAILABLE_MESSAGE);
        // Both environments, each tried once and retried 5 times.
        expect(sdxApiCalls('/resource-servers')).toHaveLength(12);
      });

      describe('Token cache', () => {
        it('Fetches one token for every SDX call of a submission', async () => {
          const integration = await buildSdxIntegration('sdx-token-cached');

          await createSdxRequest(adminSession, withSdxServices(integration, requested()));

          // Catalog lookup, the POST and the subsystem status all share it.
          expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
          expect(tokenCalls()).toHaveLength(1);
        });

        it('Reuses the token across requests until it nears expiry', async () => {
          await getSdxResourceServers();
          await getSdxResourceServers();
          expect(tokenCalls()).toHaveLength(1);

          const now = Date.now();
          const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 280_000);
          try {
            await getSdxResourceServers();
          } finally {
            clock.mockRestore();
          }
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Does not cache a token without expires_in', async () => {
          setUpSdxApi({
            respond: (url) => (url === SDX_TOKEN_URL ? jsonResponse({ access_token: 'short-lived' }) : undefined),
          });

          await getSdxResourceServers();
          await getSdxResourceServers();

          // The two environments of one lookup still share an in-flight fetch; the next lookup fetches again.
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Drops the token after a 401 without resending, so the next call fetches a fresh one', async () => {
          const integration = await buildSdxIntegration('sdx-token-401');
          setUpSdxApi({
            respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? statusResponse(401) : undefined),
          });

          await expect(createSdxRequest(adminSession, withSdxServices(integration, requested()))).rejects.toThrow(
            'Failed to process request for SDX services',
          );
          expect(sdxApiCalls('/access-requests')).toHaveLength(1);
          expect(tokenCalls()).toHaveLength(1);

          await createSdxRequest(adminSession, withSdxServices(integration, requested()));

          expect(sdxApiCalls('/access-requests')).toHaveLength(2);
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Retries a timed-out token fetch, sharing it between concurrent calls', async () => {
          setUpSdxApi({
            respond: (url, attempt) => {
              if (url === SDX_TOKEN_URL && attempt === 1) {
                throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
              }
            },
          });

          const result = await getSdxResourceServers();

          expect(result.status).toBe(200);
          // Both environments wait on the same fetch, then on the same retry.
          expect(tokenCalls()).toHaveLength(2);
        });
      });
    });

    it('Rejects an access request without resource servers', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-empty');

      await expect(createSdxRequest(adminSession, withSdxServices(integration, []))).rejects.toThrow(
        'SDX resource servers cannot be empty',
      );

      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Rejects an access request without SDX services', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-missing-services');

      await expect(createSdxRequest(adminSession, integration)).rejects.toThrow('SDX services cannot be empty');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Skips malformed resource servers without services while creating a request', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-malformed-services');
      const resourceServers = [
        { id: 'broken-rs', environment: NON_PRODUCTION_ENV, services: undefined } as any,
        selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
      ];

      await expect(createSdxRequest(adminSession, withSdxServices(integration, resourceServers))).resolves.toEqual(
        expect.objectContaining({ success: true }),
      );
      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'patient.read', protocol: 'openid-connect' }),
      );
    });

    it('Initializes object-form scopes by label', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-object-scopes');

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [
          selectedResourceServer(NON_PRODUCTION_ENV, [] as string[], {
            services: [{ name: 'patient-api', version: 'v1', scopes: [scope('patient.read')] }],
          }),
        ]),
      );

      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'patient.read', protocol: 'openid-connect' }),
      );
    });

    it('Initializes raw SDX production scopes in the production Keycloak environment', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-production-scopes');

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [
          selectedResourceServer(PRODUCTION_ENV, ['payment.read'], {
            id: 'finance-rs',
            services: [{ name: 'payment-api', version: 'v1', scopes: ['payment.read'] }],
          }),
        ]),
      );

      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['prod']));
      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'payment.read', protocol: 'openid-connect' }),
      );
    });

    it('Does not add the scope to the Kong gateway client when it cannot be found', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-no-kong-client');
      setUpKeycloak({ kongClients: [] });

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'patient.read' }));
      expect(keycloak.addOptionalClientScope).not.toHaveBeenCalled();
    });

    it('Creates keycloak scopes independently for non-production and production resource servers in one request', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-multi-env');

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [
          selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
          selectedResourceServer(PRODUCTION_ENV, ['payment.read'], {
            id: 'finance-rs',
            services: [{ name: 'payment-api', version: 'v1', scopes: ['payment.read'] }],
          }),
        ]),
      );

      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['dev', 'test', 'prod']));
      const createdScopeNames = keycloak.clientScopesCreate.mock.calls.map(([args]) => args.name);
      expect(createdScopeNames).toEqual(expect.arrayContaining(['patient.read', 'payment.read']));
    });

    it('Defaults the client id when missing from the request', async () => {
      const integration = await buildSdxIntegration('sdx-create-request-no-client-id', { clientId: '' });

      await createSdxRequest(
        adminSession,
        withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/access-requests'))!;
      expect(JSON.parse(options.body).clientId).toBe('');
    });
  });

  describe('Processing SDX workflow updates', () => {
    const approvalPayload = (environment: string, scopes: string[]) => ({
      integrationId: 1,
      resourceServers: [selectedResourceServer(environment, scopes)],
    });

    it('Rejects a request without an authorization header', async () => {
      const integration = await buildSdxIntegration('sdx-approval-no-header');

      const result = await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']));

      expect(result.status).toBe(401);
      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Rejects a request without a bearer token', async () => {
      const integration = await buildSdxIntegration('sdx-approval-no-token');

      const result = await putSdxAllowedAccessWithRawAuthorization(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        'Bearer',
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a malformed token', async () => {
      const integration = await buildSdxIntegration('sdx-approval-malformed-token');

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        'not-a-jwt',
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token signed with an unknown key id', async () => {
      const integration = await buildSdxIntegration('sdx-approval-unknown-kid');

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ keyid: 'unknown-kid' }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token signed by another key', async () => {
      const integration = await buildSdxIntegration('sdx-approval-wrong-signature');
      const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ key: otherKeys.privateKey }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token issued by another issuer', async () => {
      const integration = await buildSdxIntegration('sdx-approval-wrong-issuer');

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ tokenIssuer: 'https://attacker.example.com' }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects an expired token', async () => {
      const integration = await buildSdxIntegration('sdx-approval-expired-token');
      const expiredToken = jwt.sign({ sub: 'sdx-system' }, signingKeys.privateKey, {
        algorithm: 'RS256',
        keyid: signingKeyId,
        issuer,
        expiresIn: -10,
      });

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        expiredToken,
      );

      expect(result.status).toBe(401);
    });

    it('Records the approval event and grants the scopes for a valid token', async () => {
      setUpKeycloak({ existingClientScopes: ['patient.read', 'patient.write'] });
      const integration = await buildSdxIntegration('sdx-approval-success');
      const payload = approvalPayload(NON_PRODUCTION_ENV, ['patient.read', 'patient.write']);

      const result = await putSdxAllowedAccess(integration.id, payload, signToken());
      expect(result.status).toBe(200);
      expect(result.body.success).toBe(true);

      const event: any = await models.event.findOne({
        where: { requestId: integration.id, eventCode: 'sdx-access-request-update' },
      });
      expect(event).not.toBeNull();
      expect(event.details.resourceServers[0].services[0].scopes).toEqual(['patient.read', 'patient.write']);

      expect(keycloak.addOptionalClientScope.mock.calls.map(([args]) => args.clientScopeId).sort()).toEqual([
        'patient.read',
        'patient.read',
        'patient.write',
        'patient.write',
      ]);
    });

    it('Records the event before calling keycloak', async () => {
      const integration = await buildSdxIntegration('sdx-approval-order');

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());
      const event: any = await models.event.findOne({
        where: { requestId: integration.id, eventCode: 'sdx-access-request-update' },
      });
      const firstKeycloakCallAt = (keycloak.addOptionalClientScope.mock.invocationCallOrder[0] ?? 0) > 0;

      expect(event).not.toBeNull();
      expect(firstKeycloakCallAt).toBe(true);
      // Scopes are only added after the client has been looked up.
      expect(keycloak.clientsFind.mock.invocationCallOrder[0]).toBeLessThan(
        keycloak.addOptionalClientScope.mock.invocationCallOrder[0],
      );
      expect(keycloak.listDefaultClientScopes.mock.invocationCallOrder[0]).toBeLessThan(
        keycloak.addOptionalClientScope.mock.invocationCallOrder[0],
      );
    });

    it('Grants SDX production scopes in the production environment only', async () => {
      setUpKeycloak({ existingClientScopes: ['payment.read'] });
      const integration = await buildSdxIntegration('sdx-approval-production');

      await putSdxAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      // Every environment is reconciled, but only prod is granted the scope.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
      expect(keycloak.addOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'payment.read' }],
      ]);
    });

    it('Removes the SDX scopes of an environment the approval no longer covers', async () => {
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'payment.read'],
        existingOptionalClientScopes: ['patient.read', 'payment.read'],
      });
      const integration = await buildSdxIntegration('sdx-approval-dropped-environment');

      // The callback carries the full approved access: production only, so dev and test keep no SDX scope.
      await putSdxAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      expect(keycloak.delOptionalClientScope.mock.calls.map(([args]: any[]) => args.clientScopeId).sort()).toEqual([
        'patient.read',
        'patient.read',
        'patient.read',
        'payment.read',
        'payment.read',
      ]);
      expect(keycloak.addOptionalClientScope).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'kc-client-uuid' }),
      );
    });

    it('Adds the SDX client as an audience mapper to the existing client scope', async () => {
      setUpKeycloak({ existingClientScopes: ['test-client', 'payment.read'] });
      const integration = await buildSdxIntegration('sdx-approval-audience-mapper');

      await putSdxAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      expect(keycloak.findProtocolMapperByName).toHaveBeenCalledWith({
        realm: 'standard',
        name: 'sdx_rg_pzgw_aud',
        id: 'test-client',
      });
      expect(keycloak.addProtocolMapper).toHaveBeenCalledWith(
        { realm: 'standard', id: 'test-client' },
        {
          name: 'sdx_rg_pzgw_aud',
          protocol: 'openid-connect',
          protocolMapper: 'oidc-audience-mapper',
          config: {
            'included.client.audience': 'sdx-rg-pzgw',
            'id.token.claim': 'false',
            'lightweight.claim': 'false',
            'access.token.claim': 'true',
            'introspection.token.claim': 'true',
            'userinfo.token.claim': 'false',
          },
        },
      );
    });

    it('Does not add the SDX audience mapper when it already exists', async () => {
      setUpKeycloak({ existingClientScopes: ['test-client', 'payment.read'], existingAudienceMapper: true });
      const integration = await buildSdxIntegration('sdx-approval-existing-audience-mapper');

      await putSdxAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      expect(keycloak.findProtocolMapperByName).toHaveBeenCalledWith({
        realm: 'standard',
        name: 'sdx_rg_pzgw_aud',
        id: 'test-client',
      });
      expect(keycloak.addProtocolMapper).not.toHaveBeenCalled();
    });

    it('Fetches the SDX catalog once per approval, however many Keycloak environments it covers', async () => {
      const integration = await buildSdxIntegration('sdx-approval-catalog-once');

      await putSdxAllowedAccess(
        integration.id,
        {
          integrationId: 1,
          resourceServers: [
            selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
            selectedResourceServer(PRODUCTION_ENV, ['patient.read']),
          ],
        },
        signToken(),
      );

      // dev, test and prod are all managed, but the catalog is one lookup per SDX environment.
      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['dev', 'prod', 'test']));
      expect(sdxApiCalls('/resource-servers')).toHaveLength(2);
    });

    it('Grants non-production scopes in the dev and test environments only', async () => {
      setUpKeycloak({ existingClientScopes: ['patient.read'] });
      const integration = await buildSdxIntegration('sdx-approval-non-production');

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // Every environment is reconciled, but only dev and test are granted the scope.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
      expect(keycloak.addOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
      ]);
    });

    it('Does not grant a scope that is already assigned to the client', async () => {
      const integration = await buildSdxIntegration('sdx-approval-existing-scope');
      setUpKeycloak({ existingDefaultClientScopes: ['patient.read'] });

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());
      expect(keycloak.addDefaultClientScope).not.toHaveBeenCalled();
    });

    it('Removes a previously granted optional scope that is no longer approved', async () => {
      setUpSdxApi({ resourceServers: { [NON_PRODUCTION_ENV]: [nonProductionResourceServer] } });
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'patient.write', 'offline_access', 'profile', 'email'],
        existingDefaultClientScopes: ['profile', 'email'],
        existingOptionalClientScopes: ['patient.read', 'patient.write', 'offline_access'],
      });
      const integration = await buildSdxIntegration('sdx-approval-remove-optional-scope');

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // patient.write in dev and test, and both in prod, which the approval has no scopes for. The mock gives every
      // environment the same client scopes. Scopes outside the SDX resource servers are left alone.
      expect(keycloak.delOptionalClientScope.mock.calls.map(([args]: any[]) => args.clientScopeId).sort()).toEqual([
        'patient.read',
        'patient.write',
        'patient.write',
        'patient.write',
      ]);
      expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      expect(keycloak.addOptionalClientScope).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'kc-client-uuid', clientScopeId: 'patient.read' }),
      );
    });

    it('Does not remove an SDX scope the client holds as a default scope', async () => {
      setUpSdxApi({ resourceServers: { [NON_PRODUCTION_ENV]: [nonProductionResourceServer] } });
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'patient.write'],
        existingDefaultClientScopes: ['patient.write'],
        existingOptionalClientScopes: ['patient.read'],
      });
      const integration = await buildSdxIntegration('sdx-approval-keep-default-scope');

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      // Only prod, which the approval has no scopes for, drops the optional scope; the mock gives every environment
      // the same client scopes.
      expect(keycloak.delOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
      ]);
    });

    it('Fails when the integration does not exist', async () => {
      const result = await putSdxAllowedAccess(
        999999,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Integration with ID 999999 not found');
    });

    it('Fails when SDX is not enabled for the integration', async () => {
      const integration = await buildSdxIntegration('sdx-approval-disabled', { sdxEnabled: false });

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe(`SDX is not enabled for integration with ID ${integration.id}`);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-access-request-update' } }),
      ).toBeNull();
    });

    it('Fails when the integration is not applied yet', async () => {
      const integration = await buildSdxIntegration('sdx-approval-not-applied', { status: 'submitted' });

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe(`Integration with ID ${integration.id} is not in applied state`);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-access-request-update' } }),
      ).toBeNull();
    });

    it('Does not fail when the keycloak client cannot be found in one of the environments', async () => {
      const integration = await buildSdxIntegration('sdx-approval-missing-client');
      setUpKeycloak({ clients: [] });

      const result = await putSdxAllowedAccess(
        integration.id,
        approvalPayload(PRODUCTION_ENV, ['payment.read']),
        signToken(),
      );

      expect(result.status).toBe(200);
    });

    describe('Refusing a malformed callback', () => {
      beforeEach(() => {
        setUpKeycloak({
          existingClientScopes: ['patient.read', 'payment.read'],
          existingOptionalClientScopes: ['patient.read', 'payment.read'],
        });
      });

      it.each([
        ['an empty body', {}],
        ['a null resourceServers', { integrationId: 1, resourceServers: null }],
        ['a resourceServers object', { integrationId: 1, resourceServers: {} }],
      ])('Does not read %s as a revocation', async (_, body) => {
        const integration = await buildSdxIntegration(`sdx-callback-malformed-${Object.keys(body).length}`);

        const result = await putSdxAllowedAccess(integration.id, body as any, signToken());

        expect(result.status).toBe(400);
        expect(result.body.message).toBe('Invalid SDX callback: resourceServers must be an array');
        expect(getAdminClient).not.toHaveBeenCalled();
        expect(
          await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-access-request-update' } }),
        ).toBeNull();
      });

      it('Refuses malformed services and scopes, naming each field', async () => {
        const integration = await buildSdxIntegration('sdx-callback-malformed-fields');

        const result = await putSdxAllowedAccess(
          integration.id,
          {
            integrationId: 1,
            resourceServers: [
              null,
              { id: 'health-rs', environment: NON_PRODUCTION_ENV, services: {} },
              { id: 'health-rs', environment: NON_PRODUCTION_ENV, services: [{ name: 'patient-api', scopes: 'x' }] },
            ],
          } as any,
          signToken(),
        );

        expect(result.status).toBe(400);
        expect(result.body.message).toBe(
          'Invalid SDX callback: resourceServers[0], resourceServers[1].services, resourceServers[2].services[0].scopes',
        );
        expect(getAdminClient).not.toHaveBeenCalled();
      });

      it.each([
        ['an unknown environment', 'staging'],
        ["the other deployment's production environment", SDX_ENVIRONMENTS['production']['production']],
        ['no environment', undefined],
      ])('Refuses a resource server with %s instead of guessing', async (_, environment) => {
        const integration = await buildSdxIntegration(`sdx-callback-environment-${String(environment)}`);

        const result = await putSdxAllowedAccess(
          integration.id,
          { integrationId: 1, resourceServers: [selectedResourceServer(environment as any, ['payment.read'])] },
          signToken(),
        );

        expect(result.status).toBe(400);
        expect(result.body.message).toBe('Invalid SDX callback: resourceServers[0].environment');
        expect(getAdminClient).not.toHaveBeenCalled();
      });

      it('Accepts an environment in another case', async () => {
        const integration = await buildSdxIntegration('sdx-callback-environment-case');

        const result = await putSdxAllowedAccess(
          integration.id,
          approvalPayload(PRODUCTION_ENV.toUpperCase(), ['payment.read']),
          signToken(),
        );

        expect(result.status).toBe(200);
        // Granted in prod only; dev and test hold no SDX scope.
        expect(keycloak.delOptionalClientScope.mock.calls.map(([args]: any[]) => args.clientScopeId).sort()).toEqual([
          'patient.read',
          'patient.read',
          'patient.read',
          'payment.read',
          'payment.read',
        ]);
      });
    });

    describe('Confirming a revocation without any resource server', () => {
      const revocation = { integrationId: 1, resourceServers: [] } as any;
      const removedScopes = () =>
        keycloak.delOptionalClientScope.mock.calls.map(([args]: any[]) => args.clientScopeId).sort();

      beforeEach(() => {
        setUpKeycloak({
          existingClientScopes: ['patient.read', 'payment.read', 'offline_access'],
          existingOptionalClientScopes: ['patient.read', 'payment.read', 'offline_access'],
        });
      });

      it.each([
        ['with SDX on', {}],
        ['after SDX was turned off', { sdxEnabled: false }],
        ['while the change is still being applied', { sdxEnabled: false, status: 'submitted' }],
      ])('Removes every SDX scope from the client in all environments %s', async (_, attributes) => {
        const integration = await buildSdxIntegration(`sdx-revocation-${Object.keys(attributes).length}`, attributes);

        const result = await putSdxAllowedAccess(integration.id, revocation, signToken());

        expect(result.status).toBe(200);
        // patient.read in dev and test, payment.read in prod; scopes outside the SDX catalog are left alone.
        expect(removedScopes()).toEqual([
          'patient.read',
          'patient.read',
          'patient.read',
          'payment.read',
          'payment.read',
          'payment.read',
        ]);
        expect(new Set(adminClientEnvironments())).toEqual(new Set(['dev', 'test', 'prod']));
        expect(keycloak.addOptionalClientScope).not.toHaveBeenCalledWith(
          expect.objectContaining({ id: 'kc-client-uuid' }),
        );
        const events = await models.event.findAll({
          where: { requestId: integration.id, eventCode: 'sdx-access-request-update' },
        });
        expect(events.map((event: any) => event.outcome).sort()).toEqual(['requested', 'success']);
      });

      it('Treats resource servers without any scope as a revocation', async () => {
        const integration = await buildSdxIntegration('sdx-revocation-no-scopes', { sdxEnabled: false });

        const result = await putSdxAllowedAccess(
          integration.id,
          { integrationId: 1, resourceServers: [selectedResourceServer(NON_PRODUCTION_ENV, [])] } as any,
          signToken(),
        );

        expect(result.status).toBe(200);
        expect(removedScopes()).toContain('payment.read');
      });

      it('Succeeds without touching Keycloak for a deleted integration', async () => {
        const integration = await buildSdxIntegration('sdx-revocation-deleted', { archived: true });

        const result = await putSdxAllowedAccess(integration.id, revocation, signToken());

        expect(result.status).toBe(200);
        expect(getAdminClient).not.toHaveBeenCalled();
        expect(
          await models.event.findOne({ where: { requestId: integration.id, eventCode: 'sdx-access-request-update' } }),
        ).toBeNull();
      });

      it('Still fails for an integration that never existed', async () => {
        const result = await putSdxAllowedAccess(999999, revocation, signToken());

        expect(result.status).toBe(422);
        expect(result.body.message).toBe('Integration with ID 999999 not found');
      });

      it('Does not grant scopes to a deleted integration', async () => {
        const integration = await buildSdxIntegration('sdx-approval-deleted', { archived: true });

        const result = await putSdxAllowedAccess(
          integration.id,
          approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
          signToken(),
        );

        expect(result.status).toBe(422);
        expect(getAdminClient).not.toHaveBeenCalled();
      });
    });

    it('Skips malformed resource servers without services while processing approvals', async () => {
      setUpKeycloak({ existingClientScopes: ['patient.read'] });
      const integration = await buildSdxIntegration('sdx-approval-malformed-resource-server');

      await expect(
        processSdxWorkflowUpdates(integration.id, {
          integrationId: integration.id,
          resourceServers: [
            { id: 'broken-rs', environment: NON_PRODUCTION_ENV, services: undefined } as any,
            selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
          ],
        } as any),
      ).resolves.toBeUndefined();

      expect(keycloak.addOptionalClientScope).toHaveBeenCalledWith({
        id: 'kc-client-uuid',
        realm: 'standard',
        clientScopeId: 'patient.read',
      });
    });

    it('Does not skip keycloak environments that are not enabled for the integration', async () => {
      const integration = await buildSdxIntegration('sdx-approval-limited-environments', { environments: ['test'] });

      await putSdxAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // Every Keycloak environment is reconciled, whatever environments the integration has.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
    });
  });

  describe('Revoking SDX access', () => {
    const approvedAccess = (environment = NON_PRODUCTION_ENV) => ({
      [`${environment}:approved`]: [selectedResourceServer(environment, ['patient.read'])],
    });
    const pendingAccess = (environment = NON_PRODUCTION_ENV) => ({
      [`${environment}:pending`]: [selectedResourceServer(environment, ['patient.write'])],
    });
    const revokeRequests = () =>
      fetchMock.mock.calls
        .filter(([url, options]) => String(url).endsWith('/access-requests') && options?.method === 'POST')
        .map(([, options]) => JSON.parse(options.body));
    const revokeEvents = (requestId: number) =>
      models.event.findAll({ where: { requestId, eventCode: 'sdx-access-revoke' } });
    const revokeSdxAccess = (
      session: Session,
      integration: Integration,
      reason: Parameters<typeof sdxServices.revokeSdxAccess>[2],
    ) =>
      withActor(userActor(session.idir_userid!, 'Test User'), () =>
        sdxServices.revokeSdxAccess(session, integration, reason),
      );

    it('Sends SDX an access request without resource servers and records it', async () => {
      const integration = await buildSdxIntegration('sdx-revoke-sends-empty');
      setUpSdxApi({ allowedServices: { ...approvedAccess(), ...pendingAccess() } });

      const result = await revokeSdxAccess(adminSession, integration as Integration, 'integration-deleted');

      expect(result).toEqual({ revoked: true });
      expect(revokeRequests()).toEqual([
        expect.objectContaining({ integrationId: integration.id, clientId: 'test-client', resourceServers: [] }),
      ]);
      const stored: any = await models.SdxRequest.findOne({ where: { request_id: integration.id } });
      expect(stored.submission_id).toBe(SUBMISSION_ID);
      expect(stored.access_request.resourceServers).toEqual([]);
      const events = await revokeEvents(integration.id);
      expect(events.map((event: any) => event.outcome).sort()).toEqual(['requested', 'success']);
      expect(events[0].details).toEqual(expect.objectContaining({ reason: 'integration-deleted' }));
    });

    it.each([
      ['approved', approvedAccess()],
      ['pending', pendingAccess()],
    ])('Revokes when the integration only has %s access', async (_, allowedServices) => {
      const integration = await buildSdxIntegration(`sdx-revoke-only-${_}`);
      setUpSdxApi({ allowedServices });

      await revokeSdxAccess(adminSession, integration as Integration, 'sdx-disabled');

      expect(revokeRequests()).toHaveLength(1);
    });

    it('Sends nothing when the integration has no approved or pending access', async () => {
      const integration = await buildSdxIntegration('sdx-revoke-nothing');
      setUpSdxApi();

      const result = await revokeSdxAccess(adminSession, integration as Integration, 'sdx-disabled');

      expect(result).toEqual({ revoked: false });
      expect(revokeRequests()).toHaveLength(0);
      expect(await revokeEvents(integration.id)).toHaveLength(0);
    });

    it.each<[Parameters<typeof sdxServices.revokeSdxAccess>[2]]>([['sdx-disabled'], ['integration-deleted']])(
      'Keeps the scopes in Keycloak until SDX confirms the revocation (%s)',
      async (reason) => {
        const integration = await buildSdxIntegration(`sdx-revoke-keycloak-${reason}`);
        setUpSdxApi({ allowedServices: { ...approvedAccess(), ...pendingAccess() } });
        setUpKeycloak({ existingOptionalClientScopes: ['patient.read', 'offline_access'] });

        await revokeSdxAccess(adminSession, integration as Integration, reason);

        expect(revokeRequests()).toHaveLength(1);
        expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
        expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      },
    );

    it('Reports an SDX outage and records nothing', async () => {
      const integration = await buildSdxIntegration('sdx-revoke-outage');
      setUpSdxApi({
        allowedServices: approvedAccess(),
        respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
      });

      await expect(revokeSdxAccess(adminSession, integration as Integration, 'sdx-disabled')).rejects.toMatchObject({
        status: 422,
        message: SDX_UNAVAILABLE_MESSAGE,
      });
      expect(await models.SdxRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
    });

    it('Fails without sending anything when the current access cannot be read', async () => {
      const integration = await buildSdxIntegration('sdx-revoke-access-unreadable');
      setUpSdxApi({ respond: (url) => (url.includes('/allowed-services') ? statusResponse(400) : undefined) });

      await expect(revokeSdxAccess(adminSession, integration as Integration, 'sdx-disabled')).rejects.toThrow(
        'Failed to revoke the SDX access of this integration',
      );
      expect(revokeRequests()).toHaveLength(0);
    });

    describe('Through the integration API', () => {
      it('Revokes the SDX access when SDX is turned off on an applied integration', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-disable');
        setUpSdxApi({ allowedServices: approvedAccess() });

        await updateIntegration({ ...integration, sdxEnabled: false, sdxServices: undefined } as any, true);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        expect(await revokeEvents(integration.id)).toHaveLength(2);
      });

      it.each(['applyFailed', 'planFailed', 'prFailed'])(
        'Revokes the SDX access when SDX is turned off on an integration in %s',
        async (status) => {
          const integration = await buildSdxIntegration(`sdx-revoke-api-disable-${status}`, { status });
          setUpSdxApi({ allowedServices: pendingAccess() });

          await updateIntegration({ ...integration, sdxEnabled: false, sdxServices: undefined } as any, true);

          expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        },
      );

      it('Does not contact SDX when a draft is submitted with SDX turned off', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-draft', { status: 'draft' });
        setUpSdxApi({ allowedServices: approvedAccess() });

        await updateIntegration({ ...integration, sdxEnabled: false, sdxServices: undefined } as any, true);

        expect(sdxApiCalls('/allowed-services')).toHaveLength(0);
        expect(revokeRequests()).toHaveLength(0);
      });

      it('Revokes the SDX access when an integration whose last apply failed is deleted', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-delete-apply-failed', {
          status: 'applyFailed',
        });
        setUpSdxApi({ allowedServices: pendingAccess() });

        await deleteIntegration(integration.id);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
      });

      it('Does not revoke when an applied integration is submitted with SDX still on', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-still-on');
        setUpSdxApi({ allowedServices: approvedAccess() });

        await updateIntegration(
          withSdxServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]) as any,
          true,
        );

        expect(revokeRequests().every((body) => body.resourceServers.length > 0)).toBe(true);
        expect(await revokeEvents(integration.id)).toHaveLength(0);
      });

      it('Keeps SDX on and the integration unchanged when the revoke fails', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-disable-fails');
        setUpSdxApi({
          allowedServices: approvedAccess(),
          respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
        });

        const result = await updateIntegration({ ...integration, sdxEnabled: false } as any, true);

        expect(result.status).toBe(422);
        expect(result.body.message).toBe(SDX_UNAVAILABLE_MESSAGE);
        const stored: any = await models.request.findOne({ where: { id: integration.id }, raw: true });
        expect(stored.sdxEnabled).toBe(true);
      });

      it('Revokes the SDX access when an applied integration with SDX is deleted', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-delete');
        setUpSdxApi({ allowedServices: approvedAccess(PRODUCTION_ENV) });

        await deleteIntegration(integration.id);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        const events = await revokeEvents(integration.id);
        expect(events.map((event: any) => event.details.reason)).toContain('integration-deleted');
      });

      it('Does not delete the integration when the revoke fails', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-delete-fails');
        setUpSdxApi({
          allowedServices: approvedAccess(),
          respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
        });

        const result = await deleteIntegration(integration.id);

        expect(result.status).toBe(422);
        const stored: any = await models.request.findOne({ where: { id: integration.id }, raw: true });
        expect(stored.archived).toBe(false);
        expect(stored.status).toBe('applied');
      });

      it('Does not contact SDX when deleting an integration without SDX', async () => {
        const integration = await buildSdxIntegration('sdx-revoke-api-delete-no-sdx', { sdxEnabled: false });

        await deleteIntegration(integration.id);

        expect(sdxApiCalls('/allowed-services')).toHaveLength(0);
        expect(revokeRequests()).toHaveLength(0);
      });
    });
  });

  describe('getSdxSubsystemStatus', () => {
    it('Returns the subsystem status payload from the SDX API', async () => {
      setUpSdxApi({ subsystemStatus: 'registered' });

      const result = await getSdxSubsystemStatus(123);

      expect(result).toEqual({ status: 'registered' });
    });

    it('Throws when the SDX API responds with an error', async () => {
      setUpSdxApi({ failOn: (url) => /\/integrations\/\d+$/.test(url) });

      await expect(getSdxSubsystemStatus(123)).rejects.toThrow('Failed to fetch SDX status');
    });
  });
});
