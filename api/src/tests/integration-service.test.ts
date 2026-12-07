import { IntegrationController } from '@/controllers/integration-controller';
import { OrganizationAuthContext, TeamAuthContext } from '@/modules/authorization';
import { getIntegrationsWhere, getUnscopedIntegrationById } from '@/sequelize/queries/requests';
import { IntegrationService } from '@/services/integration-service';

jest.mock('@/sequelize/queries/requests', () => ({
  getIntegrationsWhere: jest.fn(),
  getUnscopedIntegrationById: jest.fn(),
}));

const mockedGetIntegrationsWhere = jest.mocked(getIntegrationsWhere);
const mockedGetUnscopedIntegrationById = jest.mocked(getUnscopedIntegrationById);

const responseAttributes = [
  'id',
  'projectName',
  'authType',
  'environments',
  'status',
  'createdAt',
  'updatedAt',
  'devIdps',
];

const teamAuthz: TeamAuthContext = {
  kind: 'team',
  apiClientId: 'team-api-client',
  apiAccountId: 1,
  teamId: 42,
};

const integration = {
  id: 7,
  projectName: 'My Integration',
  authType: 'browser-login',
  environments: ['dev', 'test'],
  status: 'Approved',
  createdAt: new Date('2025-01-01T00:00:00.000Z'),
  updatedAt: new Date('2025-01-02T00:00:00.000Z'),
  devIdps: ['idir', 'azureidir'],
  teamId: teamAuthz.teamId,
  clientId: 'my-client',
  apiServiceAccount: false,
  archived: false,
};

const expectedResponse = {
  id: integration.id,
  projectName: integration.projectName,
  authType: integration.authType,
  environments: integration.environments,
  status: integration.status,
  createdAt: integration.createdAt,
  updatedAt: integration.updatedAt,
  identityProviders: integration.devIdps,
};

describe('IntegrationController', () => {
  let controller: IntegrationController;

  beforeEach(() => {
    jest.resetAllMocks();
    controller = new IntegrationController(new IntegrationService());
  });

  describe('list', () => {
    it('returns accessible integrations in the public response shape', async () => {
      mockedGetIntegrationsWhere.mockResolvedValue([integration]);

      await expect(controller.list(teamAuthz)).resolves.toEqual([expectedResponse]);
      expect(mockedGetIntegrationsWhere).toHaveBeenCalledTimes(1);
      expect(mockedGetIntegrationsWhere).toHaveBeenCalledWith(
        { teamId: teamAuthz.teamId },
        'gold',
        responseAttributes,
        { raw: true },
      );
      expect(mockedGetUnscopedIntegrationById).not.toHaveBeenCalled();
    });

    it('returns an empty list without querying the database when nothing is accessible', async () => {
      const authz: OrganizationAuthContext = {
        kind: 'organization',
        apiClientId: 'organization-api-client',
        apiAccountId: 2,
        organizationId: 9,
        teams: new Map(),
      };

      await expect(controller.list(authz)).resolves.toEqual([]);
      expect(mockedGetIntegrationsWhere).not.toHaveBeenCalled();
    });
  });

  describe('getIntegration', () => {
    it('returns the requested integration in the public response shape', async () => {
      mockedGetUnscopedIntegrationById.mockResolvedValue(integration);

      await expect(controller.getIntegration(integration.id, teamAuthz)).resolves.toEqual(expectedResponse);
      expect(mockedGetUnscopedIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockedGetUnscopedIntegrationById).toHaveBeenCalledWith(integration.id);
      expect(mockedGetIntegrationsWhere).not.toHaveBeenCalled();
    });

    it('throws a 404 when the integration does not exist', async () => {
      mockedGetUnscopedIntegrationById.mockResolvedValue(null);

      await expect(controller.getIntegration(404, teamAuthz)).rejects.toMatchObject({
        status: 404,
        message: 'integration #404 not found',
      });
    });

    it('throws a 404 when the integration is outside the account scope', async () => {
      mockedGetUnscopedIntegrationById.mockResolvedValue({ ...integration, teamId: 100 });

      await expect(controller.getIntegration(integration.id, teamAuthz)).rejects.toMatchObject({
        status: 404,
        message: `integration #${integration.id} not found`,
      });
    });
  });
});
