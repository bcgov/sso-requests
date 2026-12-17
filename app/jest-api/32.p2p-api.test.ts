import { generateKeyPairSync, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { models } from '@app/shared/sequelize/models/models';
import { getConfiguration } from '@app/utils/authenticate';
import { getAdminClient } from '@app/keycloak/adminClient';
import { getUserById } from '@app/queries/user';
import { getPrivacyZoneURI } from '@app/utils/bcsc-client';
import { validateIdirEmail } from '@app/utils/graph-api';
import * as p2pController from '@app/controllers/p2p-services';
import { getP2pSubsystemStatus } from '@app/controllers/p2p-services';
import { systemActor, userActor, withActor } from '@sso/audit/server';
import { P2PResourceServer, Session } from '@app/shared/interfaces';
import { TEAM_ADMIN_IDIR_EMAIL_01, TEAM_ADMIN_IDIR_USERID_01 } from './helpers/fixtures';
import { buildIntegration } from './helpers/modules/common';
import { deleteIntegration, restoreIntegration, updateIntegration } from './helpers/modules/integrations';
import {
  deleteP2pAllowedAccess,
  getP2pAllowedAccess,
  getP2pAllowedAccessWithoutId,
  getP2pResourceServers,
  postP2pResourceServers,
  putP2pAllowedAccess,
  putP2pAllowedAccessWithRawAuthorization,
} from './helpers/modules/p2p';
import { cleanUpDatabaseTables } from './helpers/utils';
import { clearMockAuth, createMockAuth } from './mocks/authenticate';
import { Integration } from '@app/interfaces/Request';
import { P2P_ENVIRONMENTS } from '@app/utils/constants';
import { P2P_UNAVAILABLE_MESSAGE, clearP2pTokenCache } from '@app/utils/p2p-client';

jest.mock('@app/keycloak/adminClient', () => {
  return {
    getAdminClient: jest.fn(),
  };
});

jest.mock('@app/utils/graph-api', () => {
  const original = jest.requireActual('@app/utils/graph-api');
  return {
    ...original,
    validateIdirEmail: jest.fn(),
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

const P2P_API = 'https://p2p.example.com/api';
const P2P_TOKEN_URL = 'https://p2p.example.com/token';
const NON_PRODUCTION_ENV = P2P_ENVIRONMENTS['sandbox']['non-production'];
const PRODUCTION_ENV = P2P_ENVIRONMENTS['sandbox']['production'];

// The shape P2P answers a successful access request with.
const SUBMISSION_ID = '9f3c2f3a-1c1e-4c79-8e34-9f6f2b6b9d8a';

const scope = (label: string) => ({ label, description: `${label} description` });

const nonProductionResourceServer: P2PResourceServer = {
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

const productionResourceServer: P2PResourceServer = {
  id: 'finance-rs',
  name: 'Finance Resource Server',
  organization: 'Ministry of Finance',
  environment: PRODUCTION_ENV,
  services: [{ name: 'payment-api', title: 'Payment API', version: 'v1', scopes: [scope('payment.read')] }],
};

// What the P2P API offers unless a test sets its own catalog; access requests are checked against it.
const defaultCatalog: Record<string, P2PResourceServer[]> = {
  [NON_PRODUCTION_ENV]: [nonProductionResourceServer],
  [PRODUCTION_ENV]: [productionResourceServer],
};

const selectedResourceServer = (environment: string, scopes: string[], overrides: Partial<P2PResourceServer> = {}) =>
  ({
    id: 'health-rs',
    name: 'Health Resource Server',
    organization: 'Ministry of Health',
    environment,
    services: [{ name: 'patient-api', title: 'Patient API', version: 'v1', scopes }],
    ...overrides,
  } as P2PResourceServer);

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

// What P2P sends as an `application/problem+json` error body.
const problemResponse = (status: number, problem: Record<string, unknown>) => ({
  ok: false,
  status,
  headers: new Headers({ 'content-type': 'application/problem+json' }),
  json: async () => problem,
});

// What undici's fetch throws when the connection fails.
const networkError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

type P2pFetchOptions = {
  resourceServers?: Record<string, P2PResourceServer[]>;
  allowedServices?: Record<string, P2PResourceServer[]>;
  accessRequestOk?: boolean;
  accessRequestBody?: any;
  failOn?: (url: string) => boolean;
  subsystemStatus?: string;
  /** Answers a call before the defaults do; return undefined to fall through. `attempt` counts calls per URL. */
  respond?: (url: string, attempt: number) => any;
};

const fetchMock = jest.fn();
global.fetch = fetchMock as any;

const setUpP2pApi = (options: P2pFetchOptions = {}) => {
  const attempts = new Map<string, number>();
  fetchMock.mockImplementation(async (url: string) => {
    const attempt = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, attempt);
    const override = options.respond?.(url, attempt);
    if (override !== undefined) return override;

    if (options.failOn?.(url)) throw new Error('P2P API is unavailable');

    if (url === P2P_TOKEN_URL) return jsonResponse({ access_token: 'p2p-access-token', expires_in: 300 });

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

    throw new Error(`Unexpected P2P call: ${url}`);
  });
};

const p2pApiCalls = (path: string) =>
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
  kongClients = [{ id: 'kong-client-uuid', clientId: 'p2p-rg-pzgw' }],
} = {}) => {
  // The Kong gateway client is looked up separately from the integration's own client.
  keycloak.clientsFind.mockImplementation(async ({ clientId }: { clientId?: string }) =>
    clientId === 'p2p-rg-pzgw' ? kongClients : clients,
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
const createP2pRequest = (session: Session, integration: Integration) =>
  withActor(userActor(session.idir_userid!, 'Test User'), () => p2pController.createP2pRequest(session, integration));
const processP2pWorkflowUpdates = (...args: Parameters<typeof p2pController.processP2pWorkflowUpdates>) =>
  withActor(systemActor('p2p-callback'), () => p2pController.processP2pWorkflowUpdates(...args));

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
  jwt.sign({ sub: 'p2p-system' }, key, { algorithm: 'RS256', keyid, issuer: tokenIssuer, expiresIn: '5m' });

const buildP2pIntegration = async (
  projectName: string,
  attributes: Record<string, any> = {},
): Promise<Omit<Integration, 'p2pServices'> & { id: number; p2pServices?: any }> => {
  const integration = await buildIntegration({ projectName, prodEnv: true, submitted: true });
  const id = integration.body.id!;
  const p2pAttributes = { p2pEnabled: true, clientId: 'test-client', status: 'applied', ...attributes };
  await models.request.update(p2pAttributes, { where: { id } });
  return { ...integration.body, ...p2pAttributes, id } as Omit<Integration, 'p2pServices'> & {
    id: number;
    p2pServices?: any;
  };
};

const withP2pServices = (
  integration: Omit<Integration, 'p2pServices'> & { id: number },
  resourceServers: P2PResourceServer[],
) =>
  ({
    ...integration,
    p2pServices: {
      integrationId: integration.id,
      clientId: '',
      privacyZone: '',
      policyVersion: '',
      resourceServers,
    },
  } as Integration);

beforeAll(() => {
  process.env.NEXT_PUBLIC_INCLUDE_P2P_SERVICES = 'true';
});

describe('P2P APIs', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_APP_ENV = 'test';
    process.env.P2P_API = P2P_API;
    process.env.P2P_TOKEN_URL = P2P_TOKEN_URL;
    // Retries happen without waiting; the backoff itself is not what these tests check.
    process.env.P2P_RETRY_BASE_DELAY_MS = '0';
    await cleanUpDatabaseTables();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    clearP2pTokenCache();
    createMockAuth(TEAM_ADMIN_IDIR_USERID_01, TEAM_ADMIN_IDIR_EMAIL_01, ['sso-admin']);
    (getConfiguration as jest.Mock).mockResolvedValue({ jwks, issuer });
    (getUserById as jest.Mock).mockResolvedValue({
      id: 1,
      displayName: 'Test User',
      idirEmail: TEAM_ADMIN_IDIR_EMAIL_01,
    });
    (getPrivacyZoneURI as jest.Mock).mockResolvedValue('urn:ca:bc:gov:health:prod');
    (validateIdirEmail as jest.Mock).mockResolvedValue({ given_name: 'Test', family_name: 'User' });
    setUpP2pApi();
    setUpKeycloak();
  });

  describe('List resource servers', () => {
    it('Returns the resource servers of every environment', async () => {
      setUpP2pApi({
        resourceServers: {
          [NON_PRODUCTION_ENV]: [nonProductionResourceServer],
          [PRODUCTION_ENV]: [productionResourceServer],
        },
      });

      const result = await getP2pResourceServers();

      expect(result.status).toBe(200);
      expect(Array.isArray(result.body)).toBe(true);
      expect(result.body).toHaveLength(2);
      expect(result.body.map((resourceServer: P2PResourceServer) => resourceServer.environment)).toEqual([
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
      await getP2pResourceServers();

      expect(p2pApiCalls('/resource-servers')).toEqual([
        `${P2P_API}/resource-servers?environment=${PRODUCTION_ENV}`,
        `${P2P_API}/resource-servers?environment=${NON_PRODUCTION_ENV}`,
      ]);
      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).includes('/resource-servers'))!;
      expect(options.headers.Authorization).toBe('Bearer p2p-access-token');
    });

    it('Uses the production environment values when the app runs in production', async () => {
      process.env.NEXT_PUBLIC_APP_ENV = 'production';

      try {
        await getP2pResourceServers();

        expect(p2pApiCalls('/resource-servers')).toEqual([
          `${P2P_API}/resource-servers?environment=bc`,
          `${P2P_API}/resource-servers?environment=bct`,
        ]);
      } finally {
        // Always restore, otherwise a failed assertion above would leak into every later test.
        process.env.NEXT_PUBLIC_APP_ENV = 'test';
      }
    });

    it('Rejects unauthenticated requests', async () => {
      clearMockAuth();

      const result = await getP2pResourceServers();

      expect(result.status).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('Rejects unsupported methods', async () => {
      const result = await postP2pResourceServers();

      expect(result.status).toBe(405);
      expect(result.headers.allow).toContain('GET');
    });

    it('Fails gracefully when the P2P API is unavailable', async () => {
      setUpP2pApi({ failOn: (url) => url.includes('/resource-servers') });

      const result = await getP2pResourceServers();

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch P2P resource servers');
    });

    it('Fails gracefully when the P2P token cannot be fetched', async () => {
      setUpP2pApi({ failOn: (url) => url === P2P_TOKEN_URL });

      const result = await getP2pResourceServers();

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch P2P resource servers');
    });
  });

  describe('Allowed access for a client', () => {
    it('Returns the approved access of every environment for the client', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access');
      setUpP2pApi({
        allowedServices: {
          [`${NON_PRODUCTION_ENV}:approved`]: [nonProductionResourceServer],
          [`${PRODUCTION_ENV}:approved`]: [productionResourceServer],
        },
      });

      const result = await getP2pAllowedAccess(integration.id, 'approved');

      expect(result.status).toBe(200);
      expect(result.body.clientId).toBe('test-client');
      expect(result.body.resourceServers).toHaveLength(2);
      expect(result.body.resourceServers.map((resourceServer: P2PResourceServer) => resourceServer.id)).toEqual([
        'finance-rs',
        'health-rs',
      ]);
    });

    it('Defaults to the approved status and forwards the requested status', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-status');

      await getP2pAllowedAccess(integration.id);
      expect(
        p2pApiCalls(`/integrations/${integration.id}/allowed-services`).every((url) => url.includes('status=approved')),
      ).toBe(true);

      fetchMock.mockClear();

      await getP2pAllowedAccess(integration.id, 'pending');
      expect(p2pApiCalls(`/integrations/${integration.id}/allowed-services`)).toEqual([
        `${P2P_API}/integrations/${integration.id}/allowed-services?environment=${PRODUCTION_ENV}&status=pending`,
        `${P2P_API}/integrations/${integration.id}/allowed-services?environment=${NON_PRODUCTION_ENV}&status=pending`,
      ]);
    });

    it('Rejects requests without an integration id', async () => {
      const result = await getP2pAllowedAccessWithoutId();

      expect(result.status).toBe(400);
      expect(result.body.message).toBe('Integration ID is required');
    });

    it('Rejects unauthenticated requests', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-unauthenticated');
      clearMockAuth();

      const result = await getP2pAllowedAccess(integration.id);

      expect(result.status).toBe(401);
    });

    it('Fails when the integration does not exist', async () => {
      const result = await getP2pAllowedAccess(999999);

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Request not found');
    });

    it('Fails gracefully when the P2P API is unavailable', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-failure');
      setUpP2pApi({ failOn: (url) => url.includes('/allowed-services') });

      const result = await getP2pAllowedAccess(integration.id);

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch P2P services');
    });

    it('Treats "subsystem not found" as no access, not a failure, for an unregistered integration', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-unregistered');
      setUpP2pApi({
        respond: (url) =>
          url.includes('/allowed-services')
            ? problemResponse(400, {
                type: 'https://example.com/bad-request',
                title: 'Bad request',
                status: 400,
                detail: `Subsystem with integration ${integration.id} not found`,
                code: 'BAD_REQUEST',
              })
            : undefined,
      });

      const result = await getP2pAllowedAccess(integration.id, 'approved');

      expect(result.status).toBe(200);
      expect(result.body.resourceServers).toEqual([]);
    });

    it('Still fails on an unrelated 400 from allowed-services', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-bad-request');
      setUpP2pApi({
        respond: (url) =>
          url.includes('/allowed-services')
            ? problemResponse(400, {
                type: 'https://example.com/bad-request',
                title: 'Bad request',
                status: 400,
                detail: 'environment is not a valid value',
                code: 'BAD_REQUEST',
              })
            : undefined,
      });

      const result = await getP2pAllowedAccess(integration.id, 'approved');

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Failed to fetch P2P services');
    });

    it('Rejects unsupported methods', async () => {
      const integration = await buildP2pIntegration('p2p-allowed-access-method');

      const result = await deleteP2pAllowedAccess(integration.id);

      expect(result.status).toBe(405);
      expect(result.headers.allow).toContain('GET');
      expect(result.headers.allow).toContain('PUT');
    });
  });

  describe('Creating an P2P access request', () => {
    it('Stores the submission in the p2p_requests table', async () => {
      const integration = await buildP2pIntegration('p2p-create-request');
      const resourceServers = [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])];
      setUpP2pApi({ accessRequestBody: { submissionId: 'submission-123' } });

      const result = await createP2pRequest(adminSession, withP2pServices(integration, resourceServers));

      expect(result.success).toBe(true);

      const stored: any = await models.P2pRequest.findOne({ where: { request_id: integration.id } });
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

    it('Posts the access request payload to the P2P API', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-payload');
      const requested = {
        ...selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
        name: 'Renamed by the client',
        approved: true,
      };

      await createP2pRequest(adminSession, {
        ...withP2pServices(integration, [requested as P2PResourceServer]),
        p2pServices: { resourceServers: [requested], status: 'approved' },
      } as unknown as Integration);

      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/access-requests'))!;
      expect(options.method).toBe('POST');
      expect(options.headers.Authorization).toBe('Bearer p2p-access-token');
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
      const integration = await buildP2pIntegration('p2p-create-request-unknown');

      await expect(
        createP2pRequest(adminSession, withP2pServices(integration, [resourceServer as P2PResourceServer])),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('P2P scopes not offered by P2P') });

      expect(p2pApiCalls('/access-requests')).toHaveLength(0);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-request-create' } }),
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
      const integration = await buildP2pIntegration('p2p-create-request-malformed');
      const resourceServer = { ...selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']), ...overrides };

      await expect(
        createP2pRequest(adminSession, withP2pServices(integration, [resourceServer as any])),
      ).rejects.toMatchObject({ status: 400, message: `Invalid P2P access request: ${field}` });

      expect(p2pApiCalls('/resource-servers')).toHaveLength(0);
      expect(p2pApiCalls('/access-requests')).toHaveLength(0);
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-request-create' } }),
      ).toBeNull();
    });

    it('Keeps the scopes the request no longer asks for until P2P confirms it', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-keeps-dropped-scopes');
      setUpP2pApi({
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

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      // P2P's callback carries the full approved access and removes patient.write once P2P has revoked it.
      expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
      expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      expect(p2pApiCalls('/allowed-services')).toHaveLength(0);
      expect(fetchMock.mock.calls.some(([url]) => /\/integrations\/\d+$/.test(String(url)))).toBe(false);
    });

    it('Creates the keycloak client scopes that do not exist yet', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-scopes');
      setUpKeycloak({ existingClientScopes: ['patient.read'] });

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read', 'patient.write'])]),
      );
      const createdScopes = keycloak.clientScopesCreate.mock.calls.map(([args]) => args.name);
      expect(createdScopes).toEqual(['patient.write', 'patient.write']);
      expect(createdScopes).not.toContain('patient.read');
      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['dev', 'test']));
      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ realm: 'standard', name: 'patient.write', protocol: 'openid-connect' }),
      );
    });

    it('Fails and stores nothing when the P2P API rejects the request', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-rejected');
      setUpP2pApi({ accessRequestOk: false, accessRequestBody: { message: 'invalid payload' } });

      await expect(
        createP2pRequest(
          adminSession,
          withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
        ),
      ).rejects.toThrow('Failed to process request for P2P services');

      const stored = await models.P2pRequest.findOne({ where: { request_id: integration.id } });
      expect(stored).toBeNull();
    });

    describe('P2P outages', () => {
      const requested = () => [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])];
      const isAccessRequest = (url: string) => url.endsWith('/access-requests');
      const tokenCalls = () => fetchMock.mock.calls.filter(([url]) => url === P2P_TOKEN_URL);
      const accepted = (status: number, body: any) => ({ ...jsonResponse(body), status });

      it('Retries a 503 from P2P and records the one submission that succeeds', async () => {
        const integration = await buildP2pIntegration('p2p-outage-recovers');
        setUpP2pApi({
          respond: (url, attempt) => (isAccessRequest(url) && attempt <= 2 ? statusResponse(503) : undefined),
        });

        await createP2pRequest(adminSession, withP2pServices(integration, requested()));

        expect(p2pApiCalls('/access-requests')).toHaveLength(3);
        const stored = await models.P2pRequest.findAll({ where: { request_id: integration.id } });
        expect(stored).toHaveLength(1);
        const events = await models.event.findAll({
          where: { requestId: integration.id, eventCode: 'p2p-request-create' },
        });
        expect(events.map((event: any) => event.outcome).sort()).toEqual(['requested', 'success']);
      });

      it.each([502, 503, 504])('Retries a POST that failed with %i', async (status) => {
        const integration = await buildP2pIntegration(`p2p-outage-status-${status}`);
        setUpP2pApi({
          respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? statusResponse(status) : undefined),
        });

        await createP2pRequest(adminSession, withP2pServices(integration, requested()));

        expect(p2pApiCalls('/access-requests')).toHaveLength(2);
      });

      it('Retries a problem+json error from P2P, then succeeds', async () => {
        const integration = await buildP2pIntegration('p2p-outage-problem');
        const problem = {
          ...statusResponse(502, { 'content-type': 'application/problem+json' }),
          json: async () => ({ type: 'about:blank', title: 'Bad Gateway', status: 502, requestId: 'p2p-req-1' }),
        };
        setUpP2pApi({ respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? problem : undefined) });

        await createP2pRequest(adminSession, withP2pServices(integration, requested()));

        expect(p2pApiCalls('/access-requests')).toHaveLength(2);
      });

      it.each(['ECONNREFUSED', 'ECONNRESET'])('Retries a POST whose connection failed with %s', async (code) => {
        const integration = await buildP2pIntegration(`p2p-outage-${code}`);
        setUpP2pApi({
          respond: (url, attempt) => {
            if (isAccessRequest(url) && attempt === 1) throw networkError(code);
          },
        });

        await createP2pRequest(adminSession, withP2pServices(integration, requested()));

        expect(p2pApiCalls('/access-requests')).toHaveLength(2);
      });

      it('Gives up after 5 retries and reports P2P as unavailable with a 422', async () => {
        const integration = await buildP2pIntegration('p2p-outage-persistent');
        setUpP2pApi({ respond: (url) => (isAccessRequest(url) ? statusResponse(503) : undefined) });

        const result = createP2pRequest(adminSession, withP2pServices(integration, requested()));

        await expect(result).rejects.toMatchObject({ status: 422, message: P2P_UNAVAILABLE_MESSAGE });
        expect(p2pApiCalls('/access-requests')).toHaveLength(6);
        expect(await models.P2pRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      });

      it.each([400, 401, 403, 404, 408, 409, 422, 429, 500])(
        'Fails at once on a %i without resending it',
        async (status) => {
          const integration = await buildP2pIntegration(`p2p-outage-no-retry-${status}`);
          setUpP2pApi({ respond: (url) => (isAccessRequest(url) ? statusResponse(status) : undefined) });

          await expect(createP2pRequest(adminSession, withP2pServices(integration, requested()))).rejects.toThrow(
            'Failed to process request for P2P services',
          );
          expect(p2pApiCalls('/access-requests')).toHaveLength(1);
          expect(await models.P2pRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
        },
      );

      it('Fails at once on a misconfigured P2P URL, without calling it an outage', async () => {
        const integration = await buildP2pIntegration('p2p-outage-bad-url');
        setUpP2pApi({
          respond: (url) => {
            if (isAccessRequest(url)) {
              throw Object.assign(new TypeError('Failed to parse URL from /access-requests'), {
                cause: { code: 'ERR_INVALID_URL' },
              });
            }
          },
        });

        await expect(createP2pRequest(adminSession, withP2pServices(integration, requested()))).rejects.toThrow(
          'Failed to process request for P2P services',
        );
        expect(p2pApiCalls('/access-requests')).toHaveLength(1);
      });

      it.each([200, 201, 202])('Does not resend a POST P2P answered with %i', async (status) => {
        const integration = await buildP2pIntegration(`p2p-outage-accepted-${status}`);
        setUpP2pApi({
          respond: (url) =>
            isAccessRequest(url)
              ? accepted(status, { submissionId: SUBMISSION_ID, results: { claims: 'queued' } })
              : undefined,
        });

        await createP2pRequest(adminSession, withP2pServices(integration, requested()));

        expect(p2pApiCalls('/access-requests')).toHaveLength(1);
        const stored: any = await models.P2pRequest.findOne({ where: { request_id: integration.id } });
        expect(stored.submission_id).toBe(SUBMISSION_ID);
      });

      it.each([
        ['without a submission id', accepted(200, { results: { claims: 'queued' } })],
        ['with a body that is not JSON', { ...accepted(200, {}), json: async () => JSON.parse('<html>') }],
      ])('Fails without resending a 2xx %s, and stores nothing', async (_, response) => {
        const integration = await buildP2pIntegration(`p2p-outage-unusable-${_.length}`);
        setUpP2pApi({ respond: (url) => (isAccessRequest(url) ? response : undefined) });

        await expect(createP2pRequest(adminSession, withP2pServices(integration, requested()))).rejects.toThrow(
          'Failed to process request for P2P services',
        );
        expect(p2pApiCalls('/access-requests')).toHaveLength(1);
        expect(await models.P2pRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      });

      it('Gives up at once when Retry-After is past the deadline', async () => {
        const integration = await buildP2pIntegration('p2p-outage-retry-after');
        setUpP2pApi({
          respond: (url) => (isAccessRequest(url) ? statusResponse(503, { 'retry-after': '120' }) : undefined),
        });

        await expect(createP2pRequest(adminSession, withP2pServices(integration, requested()))).rejects.toMatchObject({
          status: 422,
          message: P2P_UNAVAILABLE_MESSAGE,
        });
        expect(p2pApiCalls('/access-requests')).toHaveLength(1);
      });

      it('Reports P2P as unavailable with a 422 when the catalog cannot be reached', async () => {
        setUpP2pApi({
          respond: (url) => {
            if (url.includes('/resource-servers')) throw networkError('ENOTFOUND');
          },
        });

        const result = await getP2pResourceServers();

        expect(result.status).toBe(422);
        expect(result.body.message).toBe(P2P_UNAVAILABLE_MESSAGE);
        // Both environments, each tried once and retried 5 times.
        expect(p2pApiCalls('/resource-servers')).toHaveLength(12);
      });

      describe('Token cache', () => {
        it('Fetches one token for every P2P call of a submission', async () => {
          const integration = await buildP2pIntegration('p2p-token-cached');

          await createP2pRequest(adminSession, withP2pServices(integration, requested()));

          // Catalog lookup, the POST and the subsystem status all share it.
          expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
          expect(tokenCalls()).toHaveLength(1);
        });

        it('Reuses the token across requests until it nears expiry', async () => {
          await getP2pResourceServers();
          await getP2pResourceServers();
          expect(tokenCalls()).toHaveLength(1);

          const now = Date.now();
          const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 280_000);
          try {
            await getP2pResourceServers();
          } finally {
            clock.mockRestore();
          }
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Does not cache a token without expires_in', async () => {
          setUpP2pApi({
            respond: (url) => (url === P2P_TOKEN_URL ? jsonResponse({ access_token: 'short-lived' }) : undefined),
          });

          await getP2pResourceServers();
          await getP2pResourceServers();

          // The two environments of one lookup still share an in-flight fetch; the next lookup fetches again.
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Drops the token after a 401 without resending, so the next call fetches a fresh one', async () => {
          const integration = await buildP2pIntegration('p2p-token-401');
          setUpP2pApi({
            respond: (url, attempt) => (isAccessRequest(url) && attempt === 1 ? statusResponse(401) : undefined),
          });

          await expect(createP2pRequest(adminSession, withP2pServices(integration, requested()))).rejects.toThrow(
            'Failed to process request for P2P services',
          );
          expect(p2pApiCalls('/access-requests')).toHaveLength(1);
          expect(tokenCalls()).toHaveLength(1);

          await createP2pRequest(adminSession, withP2pServices(integration, requested()));

          expect(p2pApiCalls('/access-requests')).toHaveLength(2);
          expect(tokenCalls()).toHaveLength(2);
        });

        it('Retries a timed-out token fetch, sharing it between concurrent calls', async () => {
          setUpP2pApi({
            respond: (url, attempt) => {
              if (url === P2P_TOKEN_URL && attempt === 1) {
                throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
              }
            },
          });

          const result = await getP2pResourceServers();

          expect(result.status).toBe(200);
          // Both environments wait on the same fetch, then on the same retry.
          expect(tokenCalls()).toHaveLength(2);
        });
      });
    });

    it('Rejects an access request without resource servers', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-empty');

      await expect(createP2pRequest(adminSession, withP2pServices(integration, []))).rejects.toThrow(
        'P2P resource servers cannot be empty',
      );

      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Rejects an access request without P2P services', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-missing-services');

      await expect(createP2pRequest(adminSession, integration)).rejects.toThrow('P2P services cannot be empty');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Skips malformed resource servers without services while creating a request', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-malformed-services');
      const resourceServers = [
        { id: 'broken-rs', environment: NON_PRODUCTION_ENV, services: undefined } as any,
        selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read']),
      ];

      await expect(createP2pRequest(adminSession, withP2pServices(integration, resourceServers))).resolves.toEqual(
        expect.objectContaining({ success: true }),
      );
      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'patient.read', protocol: 'openid-connect' }),
      );
    });

    it('Initializes object-form scopes by label', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-object-scopes');

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [
          selectedResourceServer(NON_PRODUCTION_ENV, [] as string[], {
            services: [{ name: 'patient-api', version: 'v1', scopes: [scope('patient.read')] }],
          }),
        ]),
      );

      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'patient.read', protocol: 'openid-connect' }),
      );
    });

    it('Initializes raw P2P production scopes in the production Keycloak environment', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-production-scopes');

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [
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
      const integration = await buildP2pIntegration('p2p-create-request-no-kong-client');
      setUpKeycloak({ kongClients: [] });

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      expect(keycloak.clientScopesCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'patient.read' }));
      expect(keycloak.addOptionalClientScope).not.toHaveBeenCalled();
    });

    it('Creates keycloak scopes independently for non-production and production resource servers in one request', async () => {
      const integration = await buildP2pIntegration('p2p-create-request-multi-env');

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [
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
      const integration = await buildP2pIntegration('p2p-create-request-no-client-id', { clientId: '' });

      await createP2pRequest(
        adminSession,
        withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]),
      );

      const [, options] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/access-requests'))!;
      expect(JSON.parse(options.body).clientId).toBe('');
    });
  });

  describe('Processing P2P workflow updates', () => {
    const approvalPayload = (environment: string, scopes: string[]) => ({
      integrationId: 1,
      resourceServers: [selectedResourceServer(environment, scopes)],
    });

    it('Rejects a request without an authorization header', async () => {
      const integration = await buildP2pIntegration('p2p-approval-no-header');

      const result = await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']));

      expect(result.status).toBe(401);
      expect(getAdminClient).not.toHaveBeenCalled();
    });

    it('Rejects a request without a bearer token', async () => {
      const integration = await buildP2pIntegration('p2p-approval-no-token');

      const result = await putP2pAllowedAccessWithRawAuthorization(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        'Bearer',
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a malformed token', async () => {
      const integration = await buildP2pIntegration('p2p-approval-malformed-token');

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        'not-a-jwt',
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token signed with an unknown key id', async () => {
      const integration = await buildP2pIntegration('p2p-approval-unknown-kid');

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ keyid: 'unknown-kid' }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token signed by another key', async () => {
      const integration = await buildP2pIntegration('p2p-approval-wrong-signature');
      const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ key: otherKeys.privateKey }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects a token issued by another issuer', async () => {
      const integration = await buildP2pIntegration('p2p-approval-wrong-issuer');

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken({ tokenIssuer: 'https://attacker.example.com' }),
      );

      expect(result.status).toBe(401);
    });

    it('Rejects an expired token', async () => {
      const integration = await buildP2pIntegration('p2p-approval-expired-token');
      const expiredToken = jwt.sign({ sub: 'p2p-system' }, signingKeys.privateKey, {
        algorithm: 'RS256',
        keyid: signingKeyId,
        issuer,
        expiresIn: -10,
      });

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        expiredToken,
      );

      expect(result.status).toBe(401);
    });

    it('Records the approval event and grants the scopes for a valid token', async () => {
      setUpKeycloak({ existingClientScopes: ['patient.read', 'patient.write'] });
      const integration = await buildP2pIntegration('p2p-approval-success');
      const payload = approvalPayload(NON_PRODUCTION_ENV, ['patient.read', 'patient.write']);

      const result = await putP2pAllowedAccess(integration.id, payload, signToken());
      expect(result.status).toBe(200);
      expect(result.body.success).toBe(true);

      const event: any = await models.event.findOne({
        where: { requestId: integration.id, eventCode: 'p2p-access-request-update' },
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
      const integration = await buildP2pIntegration('p2p-approval-order');

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());
      const event: any = await models.event.findOne({
        where: { requestId: integration.id, eventCode: 'p2p-access-request-update' },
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

    it('Grants P2P production scopes in the production environment only', async () => {
      setUpKeycloak({ existingClientScopes: ['payment.read'] });
      const integration = await buildP2pIntegration('p2p-approval-production');

      await putP2pAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      // Every environment is reconciled, but only prod is granted the scope.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
      expect(keycloak.addOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'payment.read' }],
      ]);
    });

    it('Removes the P2P scopes of an environment the approval no longer covers', async () => {
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'payment.read'],
        existingOptionalClientScopes: ['patient.read', 'payment.read'],
      });
      const integration = await buildP2pIntegration('p2p-approval-dropped-environment');

      // The callback carries the full approved access: production only, so dev and test keep no P2P scope.
      await putP2pAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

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

    it('Adds the P2P client as an audience mapper to the existing client scope', async () => {
      setUpKeycloak({ existingClientScopes: ['test-client', 'payment.read'] });
      const integration = await buildP2pIntegration('p2p-approval-audience-mapper');

      await putP2pAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      expect(keycloak.findProtocolMapperByName).toHaveBeenCalledWith({
        realm: 'standard',
        name: 'p2p_rg_pzgw_aud',
        id: 'test-client',
      });
      expect(keycloak.addProtocolMapper).toHaveBeenCalledWith(
        { realm: 'standard', id: 'test-client' },
        {
          name: 'p2p_rg_pzgw_aud',
          protocol: 'openid-connect',
          protocolMapper: 'oidc-audience-mapper',
          config: {
            'included.client.audience': 'p2p-rg-pzgw',
            'id.token.claim': 'false',
            'lightweight.claim': 'false',
            'access.token.claim': 'true',
            'introspection.token.claim': 'true',
            'userinfo.token.claim': 'false',
          },
        },
      );
    });

    it('Does not add the P2P audience mapper when it already exists', async () => {
      setUpKeycloak({ existingClientScopes: ['test-client', 'payment.read'], existingAudienceMapper: true });
      const integration = await buildP2pIntegration('p2p-approval-existing-audience-mapper');

      await putP2pAllowedAccess(integration.id, approvalPayload(PRODUCTION_ENV, ['payment.read']), signToken());

      expect(keycloak.findProtocolMapperByName).toHaveBeenCalledWith({
        realm: 'standard',
        name: 'p2p_rg_pzgw_aud',
        id: 'test-client',
      });
      expect(keycloak.addProtocolMapper).not.toHaveBeenCalled();
    });

    it('Fetches the P2P catalog once per approval, however many Keycloak environments it covers', async () => {
      const integration = await buildP2pIntegration('p2p-approval-catalog-once');

      await putP2pAllowedAccess(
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

      // dev, test and prod are all managed, but the catalog is one lookup per P2P environment.
      expect(adminClientEnvironments()).toEqual(expect.arrayContaining(['dev', 'prod', 'test']));
      expect(p2pApiCalls('/resource-servers')).toHaveLength(2);
    });

    it('Grants non-production scopes in the dev and test environments only', async () => {
      setUpKeycloak({ existingClientScopes: ['patient.read'] });
      const integration = await buildP2pIntegration('p2p-approval-non-production');

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // Every environment is reconciled, but only dev and test are granted the scope.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
      expect(keycloak.addOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
      ]);
    });

    it('Does not grant a scope that is already assigned to the client', async () => {
      const integration = await buildP2pIntegration('p2p-approval-existing-scope');
      setUpKeycloak({ existingDefaultClientScopes: ['patient.read'] });

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());
      expect(keycloak.addDefaultClientScope).not.toHaveBeenCalled();
    });

    it('Removes a previously granted optional scope that is no longer approved', async () => {
      setUpP2pApi({ resourceServers: { [NON_PRODUCTION_ENV]: [nonProductionResourceServer] } });
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'patient.write', 'offline_access', 'profile', 'email'],
        existingDefaultClientScopes: ['profile', 'email'],
        existingOptionalClientScopes: ['patient.read', 'patient.write', 'offline_access'],
      });
      const integration = await buildP2pIntegration('p2p-approval-remove-optional-scope');

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // patient.write in dev and test, and both in prod, which the approval has no scopes for. The mock gives every
      // environment the same client scopes. Scopes outside the P2P resource servers are left alone.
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

    it('Does not remove an P2P scope the client holds as a default scope', async () => {
      setUpP2pApi({ resourceServers: { [NON_PRODUCTION_ENV]: [nonProductionResourceServer] } });
      setUpKeycloak({
        existingClientScopes: ['patient.read', 'patient.write'],
        existingDefaultClientScopes: ['patient.write'],
        existingOptionalClientScopes: ['patient.read'],
      });
      const integration = await buildP2pIntegration('p2p-approval-keep-default-scope');

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      // Only prod, which the approval has no scopes for, drops the optional scope; the mock gives every environment
      // the same client scopes.
      expect(keycloak.delOptionalClientScope.mock.calls).toEqual([
        [{ id: 'kc-client-uuid', realm: 'standard', clientScopeId: 'patient.read' }],
      ]);
    });

    it('Fails when the integration does not exist', async () => {
      const result = await putP2pAllowedAccess(
        999999,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe('Integration with ID 999999 not found');
    });

    it('Fails when P2P is not enabled for the integration', async () => {
      const integration = await buildP2pIntegration('p2p-approval-disabled', { p2pEnabled: false });

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe(`P2P is not enabled for integration with ID ${integration.id}`);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-access-request-update' } }),
      ).toBeNull();
    });

    it('Fails when the integration is not applied yet', async () => {
      const integration = await buildP2pIntegration('p2p-approval-not-applied', { status: 'submitted' });

      const result = await putP2pAllowedAccess(
        integration.id,
        approvalPayload(NON_PRODUCTION_ENV, ['patient.read']),
        signToken(),
      );

      expect(result.status).toBe(422);
      expect(result.body.message).toBe(`Integration with ID ${integration.id} is not in applied state`);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(
        await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-access-request-update' } }),
      ).toBeNull();
    });

    it('Does not fail when the keycloak client cannot be found in one of the environments', async () => {
      const integration = await buildP2pIntegration('p2p-approval-missing-client');
      setUpKeycloak({ clients: [] });

      const result = await putP2pAllowedAccess(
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
        const integration = await buildP2pIntegration(`p2p-callback-malformed-${Object.keys(body).length}`);

        const result = await putP2pAllowedAccess(integration.id, body as any, signToken());

        expect(result.status).toBe(400);
        expect(result.body.message).toBe('Invalid P2P callback: resourceServers must be an array');
        expect(getAdminClient).not.toHaveBeenCalled();
        expect(
          await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-access-request-update' } }),
        ).toBeNull();
      });

      it('Refuses malformed services and scopes, naming each field', async () => {
        const integration = await buildP2pIntegration('p2p-callback-malformed-fields');

        const result = await putP2pAllowedAccess(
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
          'Invalid P2P callback: resourceServers[0], resourceServers[1].services, resourceServers[2].services[0].scopes',
        );
        expect(getAdminClient).not.toHaveBeenCalled();
      });

      it.each([
        ['an unknown environment', 'staging'],
        ["the other deployment's production environment", P2P_ENVIRONMENTS['production']['production']],
        ['no environment', undefined],
      ])('Refuses a resource server with %s instead of guessing', async (_, environment) => {
        const integration = await buildP2pIntegration(`p2p-callback-environment-${String(environment)}`);

        const result = await putP2pAllowedAccess(
          integration.id,
          { integrationId: 1, resourceServers: [selectedResourceServer(environment as any, ['payment.read'])] },
          signToken(),
        );

        expect(result.status).toBe(400);
        expect(result.body.message).toBe('Invalid P2P callback: resourceServers[0].environment');
        expect(getAdminClient).not.toHaveBeenCalled();
      });

      it('Accepts an environment in another case', async () => {
        const integration = await buildP2pIntegration('p2p-callback-environment-case');

        const result = await putP2pAllowedAccess(
          integration.id,
          approvalPayload(PRODUCTION_ENV.toUpperCase(), ['payment.read']),
          signToken(),
        );

        expect(result.status).toBe(200);
        // Granted in prod only; dev and test hold no P2P scope.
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
        ['with P2P on', {}],
        ['after P2P was turned off', { p2pEnabled: false }],
        ['while the change is still being applied', { p2pEnabled: false, status: 'submitted' }],
      ])('Removes every P2P scope from the client in all environments %s', async (_, attributes) => {
        const integration = await buildP2pIntegration(`p2p-revocation-${Object.keys(attributes).length}`, attributes);

        const result = await putP2pAllowedAccess(integration.id, revocation, signToken());

        expect(result.status).toBe(200);
        // patient.read in dev and test, payment.read in prod; scopes outside the P2P catalog are left alone.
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
          where: { requestId: integration.id, eventCode: 'p2p-access-request-update' },
        });
        expect(events.map((event: any) => event.outcome).sort()).toEqual(['requested', 'success']);
      });

      it('Treats resource servers without any scope as a revocation', async () => {
        const integration = await buildP2pIntegration('p2p-revocation-no-scopes', { p2pEnabled: false });

        const result = await putP2pAllowedAccess(
          integration.id,
          { integrationId: 1, resourceServers: [selectedResourceServer(NON_PRODUCTION_ENV, [])] } as any,
          signToken(),
        );

        expect(result.status).toBe(200);
        expect(removedScopes()).toContain('payment.read');
      });

      it('Succeeds without touching Keycloak for a deleted integration', async () => {
        const integration = await buildP2pIntegration('p2p-revocation-deleted', { archived: true });

        const result = await putP2pAllowedAccess(integration.id, revocation, signToken());

        expect(result.status).toBe(200);
        expect(getAdminClient).not.toHaveBeenCalled();
        expect(
          await models.event.findOne({ where: { requestId: integration.id, eventCode: 'p2p-access-request-update' } }),
        ).toBeNull();
      });

      it('Still fails for an integration that never existed', async () => {
        const result = await putP2pAllowedAccess(999999, revocation, signToken());

        expect(result.status).toBe(422);
        expect(result.body.message).toBe('Integration with ID 999999 not found');
      });

      it('Does not grant scopes to a deleted integration', async () => {
        const integration = await buildP2pIntegration('p2p-approval-deleted', { archived: true });

        const result = await putP2pAllowedAccess(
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
      const integration = await buildP2pIntegration('p2p-approval-malformed-resource-server');

      await expect(
        processP2pWorkflowUpdates(integration.id, {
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
      const integration = await buildP2pIntegration('p2p-approval-limited-environments', { environments: ['test'] });

      await putP2pAllowedAccess(integration.id, approvalPayload(NON_PRODUCTION_ENV, ['patient.read']), signToken());

      // Every Keycloak environment is reconciled, whatever environments the integration has.
      expect(adminClientEnvironments()).toEqual(['dev', 'prod', 'test']);
    });
  });

  describe('Revoking P2P access', () => {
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
      models.event.findAll({ where: { requestId, eventCode: 'p2p-access-revoke' } });
    const revokeP2pAccess = (
      session: Session,
      integration: Integration,
      reason: Parameters<typeof p2pController.revokeP2pAccess>[2],
    ) =>
      withActor(userActor(session.idir_userid!, 'Test User'), () =>
        p2pController.revokeP2pAccess(session, integration, reason),
      );

    it('Sends P2P an access request without resource servers and records it', async () => {
      const integration = await buildP2pIntegration('p2p-revoke-sends-empty');
      setUpP2pApi({ allowedServices: { ...approvedAccess(), ...pendingAccess() } });

      const result = await revokeP2pAccess(adminSession, integration as Integration, 'integration-deleted');

      expect(result).toEqual({ revoked: true });
      expect(revokeRequests()).toEqual([
        expect.objectContaining({ integrationId: integration.id, clientId: 'test-client', resourceServers: [] }),
      ]);
      const stored: any = await models.P2pRequest.findOne({ where: { request_id: integration.id } });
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
      const integration = await buildP2pIntegration(`p2p-revoke-only-${_}`);
      setUpP2pApi({ allowedServices });

      await revokeP2pAccess(adminSession, integration as Integration, 'p2p-disabled');

      expect(revokeRequests()).toHaveLength(1);
    });

    it('Sends nothing when the integration has no approved or pending access', async () => {
      const integration = await buildP2pIntegration('p2p-revoke-nothing');
      setUpP2pApi();

      const result = await revokeP2pAccess(adminSession, integration as Integration, 'p2p-disabled');

      expect(result).toEqual({ revoked: false });
      expect(revokeRequests()).toHaveLength(0);
      expect(await revokeEvents(integration.id)).toHaveLength(0);
    });

    it.each<[Parameters<typeof p2pController.revokeP2pAccess>[2]]>([['p2p-disabled'], ['integration-deleted']])(
      'Keeps the scopes in Keycloak until P2P confirms the revocation (%s)',
      async (reason) => {
        const integration = await buildP2pIntegration(`p2p-revoke-keycloak-${reason}`);
        setUpP2pApi({ allowedServices: { ...approvedAccess(), ...pendingAccess() } });
        setUpKeycloak({ existingOptionalClientScopes: ['patient.read', 'offline_access'] });

        await revokeP2pAccess(adminSession, integration as Integration, reason);

        expect(revokeRequests()).toHaveLength(1);
        expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
        expect(keycloak.delDefaultClientScope).not.toHaveBeenCalled();
      },
    );

    it('Reports an P2P outage and records nothing', async () => {
      const integration = await buildP2pIntegration('p2p-revoke-outage');
      setUpP2pApi({
        allowedServices: approvedAccess(),
        respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
      });

      await expect(revokeP2pAccess(adminSession, integration as Integration, 'p2p-disabled')).rejects.toMatchObject({
        status: 422,
        message: P2P_UNAVAILABLE_MESSAGE,
      });
      expect(await models.P2pRequest.findOne({ where: { request_id: integration.id } })).toBeNull();
      expect(keycloak.delOptionalClientScope).not.toHaveBeenCalled();
    });

    it('Fails without sending anything when the current access cannot be read', async () => {
      const integration = await buildP2pIntegration('p2p-revoke-access-unreadable');
      setUpP2pApi({ respond: (url) => (url.includes('/allowed-services') ? statusResponse(400) : undefined) });

      await expect(revokeP2pAccess(adminSession, integration as Integration, 'p2p-disabled')).rejects.toThrow(
        'Failed to revoke the P2P access of this integration',
      );
      expect(revokeRequests()).toHaveLength(0);
    });

    describe('Through the integration API', () => {
      it('Revokes the P2P access when P2P is turned off on an applied integration', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-disable');
        setUpP2pApi({ allowedServices: approvedAccess() });

        await updateIntegration({ ...integration, p2pEnabled: false, p2pServices: undefined } as any, true);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        expect(await revokeEvents(integration.id)).toHaveLength(2);
      });

      it.each(['applyFailed', 'planFailed', 'prFailed'])(
        'Revokes the P2P access when P2P is turned off on an integration in %s',
        async (status) => {
          const integration = await buildP2pIntegration(`p2p-revoke-api-disable-${status}`, { status });
          setUpP2pApi({ allowedServices: pendingAccess() });

          await updateIntegration({ ...integration, p2pEnabled: false, p2pServices: undefined } as any, true);

          expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        },
      );

      it('Does not contact P2P when a draft is submitted with P2P turned off', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-draft', { status: 'draft' });
        setUpP2pApi({ allowedServices: approvedAccess() });

        await updateIntegration({ ...integration, p2pEnabled: false, p2pServices: undefined } as any, true);

        expect(p2pApiCalls('/allowed-services')).toHaveLength(0);
        expect(revokeRequests()).toHaveLength(0);
      });

      it('Revokes the P2P access when an integration whose last apply failed is deleted', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-delete-apply-failed', {
          status: 'applyFailed',
        });
        setUpP2pApi({ allowedServices: pendingAccess() });

        await deleteIntegration(integration.id);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
      });

      it('Does not revoke when an applied integration is submitted with P2P still on', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-still-on');
        setUpP2pApi({ allowedServices: approvedAccess() });

        await updateIntegration(
          withP2pServices(integration, [selectedResourceServer(NON_PRODUCTION_ENV, ['patient.read'])]) as any,
          true,
        );

        expect(revokeRequests().every((body) => body.resourceServers.length > 0)).toBe(true);
        expect(await revokeEvents(integration.id)).toHaveLength(0);
      });

      it('Keeps P2P on and the integration unchanged when the revoke fails', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-disable-fails');
        setUpP2pApi({
          allowedServices: approvedAccess(),
          respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
        });

        const result = await updateIntegration({ ...integration, p2pEnabled: false } as any, true);

        expect(result.status).toBe(422);
        expect(result.body.message).toBe(P2P_UNAVAILABLE_MESSAGE);
        const stored: any = await models.request.findOne({ where: { id: integration.id }, raw: true });
        expect(stored.p2pEnabled).toBe(true);
      });

      it('Revokes the P2P access when an applied integration with P2P is deleted', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-delete');
        setUpP2pApi({ allowedServices: approvedAccess(PRODUCTION_ENV) });

        await deleteIntegration(integration.id);

        expect(revokeRequests()).toEqual([expect.objectContaining({ resourceServers: [] })]);
        const events = await revokeEvents(integration.id);
        expect(events.map((event: any) => event.details.reason)).toContain('integration-deleted');
      });

      it('Restores a P2P integration with P2P disabled', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-restore');
        setUpP2pApi({ allowedServices: approvedAccess() });

        expect((await deleteIntegration(integration.id)).status).toBe(200);

        const response = await restoreIntegration(integration.id, TEAM_ADMIN_IDIR_EMAIL_01);
        expect(response.status).toBe(200);
        const stored: any = await models.request.findByPk(integration.id, { raw: true });
        expect(stored.archived).toBe(false);
        expect(stored.p2pEnabled).toBe(false);
      });

      it('Does not delete the integration when the revoke fails', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-delete-fails');
        setUpP2pApi({
          allowedServices: approvedAccess(),
          respond: (url) => (url.endsWith('/access-requests') ? statusResponse(503) : undefined),
        });

        const result = await deleteIntegration(integration.id);

        expect(result.status).toBe(422);
        const stored: any = await models.request.findOne({ where: { id: integration.id }, raw: true });
        expect(stored.archived).toBe(false);
        expect(stored.status).toBe('applied');
      });

      it('Does not contact P2P when deleting an integration without P2P', async () => {
        const integration = await buildP2pIntegration('p2p-revoke-api-delete-no-p2p', { p2pEnabled: false });

        await deleteIntegration(integration.id);

        expect(p2pApiCalls('/allowed-services')).toHaveLength(0);
        expect(revokeRequests()).toHaveLength(0);
      });
    });
  });

  describe('getP2pSubsystemStatus', () => {
    it('Returns the subsystem status payload from the P2P API', async () => {
      setUpP2pApi({ subsystemStatus: 'registered' });

      const result = await getP2pSubsystemStatus(123);

      expect(result).toEqual({ status: 'registered' });
    });

    it('Throws when the P2P API responds with an error', async () => {
      setUpP2pApi({ failOn: (url) => /\/integrations\/\d+$/.test(url) });

      await expect(getP2pSubsystemStatus(123)).rejects.toThrow('Failed to fetch P2P status');
    });
  });
});
