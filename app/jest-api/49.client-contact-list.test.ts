import handler from '@app/pages/api/client-contact-list';
import { getAdminClient } from '@app/keycloak/adminClient';
import { models } from '@app/shared/sequelize/models/models';
import { testClient } from './helpers/test-client';

jest.mock('@app/keycloak/adminClient', () => ({
  getAdminClient: jest.fn(),
}));

const ENDPOINT = '/api/client-contact-list';
const AUTH_SECRET = 'contact-list-secret';

const clients = {
  dev: {
    groups: {
      find: jest.fn().mockResolvedValue([
        {
          id: 'dev-root',
          name: 'Dev Realm Administrator',
          subGroups: [{ id: 'dev-nested', name: 'Nested Realm Administrator' }],
        },
        { id: 'dev-other', name: 'Dev Realm Viewer' },
      ]),
      listMembers: jest.fn(({ id }: { id: string }) =>
        Promise.resolve(
          id === 'dev-root'
            ? [{ email: 'custom-admin@example.com' }, { email: 'SHARED@example.com' }]
            : [{ email: 'nested-admin@example.com' }],
        ),
      ),
    },
  },
  test: {
    groups: {
      find: jest.fn().mockResolvedValue([{ id: 'test-root', name: 'Test Realm Administrator' }]),
      listMembers: jest.fn().mockResolvedValue([{ email: 'test-custom-admin@example.com' }]),
    },
  },
  prod: {
    groups: {
      find: jest.fn().mockResolvedValue([{ id: 'prod-root', name: 'Prod Realm Administrator' }]),
      listMembers: jest
        .fn()
        .mockResolvedValue([{ email: 'shared@example.com' }, { email: 'prod-custom-admin@example.com' }]),
    },
  },
};

beforeEach(async () => {
  jest.clearAllMocks();
  process.env.API_AUTH_SECRET = AUTH_SECRET;
  jest.mocked(getAdminClient).mockImplementation(({ environment }) => {
    return Promise.resolve({ kcAdminClient: clients[environment as keyof typeof clients] } as never);
  });
});

describe('client contact list authorization', () => {
  it('rejects missing and invalid shared secrets', async () => {
    expect((await testClient(handler).get(ENDPOINT)).status).toBe(401);
    expect((await testClient(handler).get(ENDPOINT).set('Authorization', 'wrong')).status).toBe(401);
    expect(getAdminClient).not.toHaveBeenCalled();
  });

  it('rejects requests when the shared secret is not configured', async () => {
    delete process.env.API_AUTH_SECRET;

    expect((await testClient(handler).get(ENDPOINT).set('Authorization', 'undefined')).status).toBe(401);
    expect(getAdminClient).not.toHaveBeenCalled();
  });

  it('only accepts GET requests', async () => {
    const response = await testClient(handler).post(ENDPOINT).set('Authorization', AUTH_SECRET);

    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('GET');
  });
});

describe('client contact list', () => {
  it('returns unique accepted team contacts and master-realm administrator contacts', async () => {
    const activeTeam = await models.team.create({ name: 'active-team' });
    const inactiveTeam = await models.team.create({ name: 'inactive-team' });
    const teamAdmin = await models.user.create({
      idirEmail: 'team-admin@example.com',
      additionalEmail: 'shared@example.com',
    });
    const teamMember = await models.user.create({ idirEmail: 'team-member@example.com' });
    const pendingMember = await models.user.create({ idirEmail: 'pending-member@example.com' });
    const inactiveMember = await models.user.create({ idirEmail: 'inactive-team@example.com' });

    await Promise.all([
      models.usersTeam.create({ teamId: activeTeam.id, userId: teamAdmin.id, role: 'admin', pending: false }),
      models.usersTeam.create({ teamId: activeTeam.id, userId: teamMember.id, role: 'member', pending: false }),
      models.usersTeam.create({ teamId: activeTeam.id, userId: pendingMember.id, role: 'member', pending: true }),
      models.usersTeam.create({
        teamId: inactiveTeam.id,
        userId: inactiveMember.id,
        role: 'admin',
        pending: false,
      }),
    ]);

    await Promise.all([
      models.request.create({
        projectName: 'active integration',
        status: 'applied',
        archived: false,
        apiServiceAccount: false,
        usesTeam: true,
        teamId: activeTeam.id,
        environments: ['prod'],
      }),
      models.request.create({
        projectName: 'archived integration',
        status: 'applied',
        archived: true,
        apiServiceAccount: false,
        usesTeam: true,
        teamId: inactiveTeam.id,
      }),
      models.request.create({
        projectName: 'draft integration',
        status: 'draft',
        archived: false,
        apiServiceAccount: false,
        usesTeam: true,
        teamId: inactiveTeam.id,
      }),
    ]);

    const response = await testClient(handler).get(ENDPOINT).set('Authorization', AUTH_SECRET);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: expect.arrayContaining([
        'team-admin@example.com',
        'team-member@example.com',
        'shared@example.com',
        'custom-admin@example.com',
        'nested-admin@example.com',
        'test-custom-admin@example.com',
        'prod-custom-admin@example.com',
      ]),
    });
    expect(response.body.data).toHaveLength(7);
    expect(response.body.data).not.toContain('pending-member@example.com');
    expect(response.body.data).not.toContain('inactive-team@example.com');
    expect(
      jest
        .mocked(getAdminClient)
        .mock.calls.map(([args]) => args.environment)
        .sort(),
    ).toEqual(['dev', 'prod', 'test']);
    expect(clients.dev.groups.listMembers).toHaveBeenCalledTimes(2);
  });
});
