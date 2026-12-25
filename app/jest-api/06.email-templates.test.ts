import { renderTemplate } from '@app/shared/templates';
import { EMAILS } from '@app/shared/enums';
import {
  TEAM_ADMIN_IDIR_EMAIL_01,
  TEAM_ADMIN_IDIR_USERID_01,
  TEAM_MEMBER_IDIR_EMAIL_01,
  TEAM_MEMBER_IDIR_USERID_01,
  formDataDev,
  formDataProd,
  postTeam,
} from './helpers/fixtures';
import { createTeam } from './helpers/modules/teams';
import { getAuthenticatedUser } from './helpers/modules/users';
import { cleanUpDatabaseTables } from './helpers/utils';
import { createMockAuth } from './mocks/authenticate';

const MOCK_PRIVACY_ZONE_URI = 'zone';
const MOCK_ENTRA_APPLICATIONS = 'CITZ-TD-Test-1-Dev';

jest.mock('@app/shared/templates/helpers', () => {
  const original = jest.requireActual('@app/shared/templates/helpers');
  return {
    ...original,
    getAccountableEntity: jest.fn(() => Promise.resolve('username')),
  };
});

jest.mock('@app/controllers/bc-services-card', () => {
  return {
    getPrivacyZones: jest.fn(() =>
      Promise.resolve([{ privacy_zone_uri: MOCK_PRIVACY_ZONE_URI, privacy_zone_name: 'zone' }]),
    ),
  };
});

jest.mock('@app/queries/bcgov-unit', () => {
  return {
    getBcgovUnitById: jest.fn(() => Promise.resolve({ name: 'Mocked BC Gov Unit' })),
  };
});

jest.mock('@app/queries/division', () => {
  return {
    getDivisionById: jest.fn(() => Promise.resolve({ name: 'Mocked Division' })),
  };
});

describe('Email template snapshots', () => {
  let teamId: number;
  beforeAll(async () => {
    await cleanUpDatabaseTables();
    createMockAuth(TEAM_ADMIN_IDIR_USERID_01, TEAM_ADMIN_IDIR_EMAIL_01);
    const result = await createTeam(postTeam);
    teamId = result.body.id;
    createMockAuth(TEAM_MEMBER_IDIR_USERID_01, TEAM_MEMBER_IDIR_EMAIL_01);
    const userRes = await getAuthenticatedUser();
  });

  afterAll(async () => {
    await cleanUpDatabaseTables();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: formDataDev,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - no browser login', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev, authType: 'service-account' },
      entraApplications: MOCK_ENTRA_APPLICATIONS,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ unapproved BCeID prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev },
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      waitingBceidProdApproval: true,
      waitingGithubProdApproval: false,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ unapproved GitHub prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev },
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      waitingBceidProdApproval: false,
      waitingGithubProdApproval: true,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ unapproved Social prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev },
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      waitingSocialProdApproval: true,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ unapproved BCeID & GitHub prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev },
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      waitingBceidProdApproval: true,
      waitingGithubProdApproval: true,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ approved BC Services Card prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev, devIdps: ['bcservicescard'], bcscPrivacyZone: MOCK_PRIVACY_ZONE_URI },
      waitingBcServicesCardProdApproval: false,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_INTEGRATION_APPLIED - w/ unapproved BC Services Card prod', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_INTEGRATION_APPLIED, {
      integration: { ...formDataDev, devIdps: ['bcservicescard'], bcscPrivacyZone: MOCK_PRIVACY_ZONE_URI },
      waitingBcServicesCardProdApproval: true,
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for UPDATE_INTEGRATION_APPLIED', async () => {
    const rendered = await renderTemplate(EMAILS.UPDATE_INTEGRATION_APPLIED, {
      integration: formDataDev,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for PROD_APPROVED w/ BCeID', async () => {
    const rendered = await renderTemplate(EMAILS.PROD_APPROVED, {
      integration: formDataDev,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      type: 'BCeID',
      environment: 'production',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for PROD_APPROVED w/ GitHub', async () => {
    const rendered = await renderTemplate(EMAILS.PROD_APPROVED, {
      integration: formDataDev,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
      type: 'GitHub',
      environment: 'production',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for PROD_APPROVED w/ BC Services Card', async () => {
    const rendered = await renderTemplate(EMAILS.PROD_APPROVED, {
      integration: { ...formDataDev, devIdps: ['bcservicescard'], bcscPrivacyZone: MOCK_PRIVACY_ZONE_URI },
      type: 'BC Services Card',
      environment: 'production',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for DELETE_INTEGRATION_SUBMITTED', async () => {
    const rendered = await renderTemplate(EMAILS.DELETE_INTEGRATION_SUBMITTED, {
      integration: formDataDev,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for RESTORE_INTEGRATION', async () => {
    const rendered = await renderTemplate(EMAILS.RESTORE_INTEGRATION, {
      integration: formDataDev,
      hasClientSecret: false,
      entraApplications: MOCK_ENTRA_APPLICATIONS,
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for TEAM_MEMBER_ADDED members', async () => {
    const rendered = await renderTemplate(EMAILS.TEAM_MEMBER_ADDED, {
      email: 'teat@bcgov.bc.ca',
      team: { id: 1, name: 'testteam' },
      role: 'member',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for TEAM_MEMBER_ADDED admins', async () => {
    const rendered = await renderTemplate(EMAILS.TEAM_MEMBER_ADDED, {
      email: 'teat@bcgov.bc.ca',
      team: { id: 1, name: 'testteam' },
      role: 'admin',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for TEAM_MEMBER_DELETED_ADMINS', async () => {
    const rendered = await renderTemplate(EMAILS.TEAM_MEMBER_DELETED_ADMINS, {
      user: { id: 1, displayName: 'test user' },
      team: { id: 1, name: 'testteam' },
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for TEAM_MEMBER_DELETED_USER_REMOVED', async () => {
    const rendered = await renderTemplate(EMAILS.TEAM_MEMBER_DELETED_USER_REMOVED, {
      user: { id: 1, displayName: 'test user' },
      team: { id: 1, name: 'testteam' },
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for TEAM_DELETED', async () => {
    const rendered = await renderTemplate(EMAILS.TEAM_DELETED, { team: { id: 1, name: 'testteam' } });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for REQUEST_LIMIT_EXCEEDED', async () => {
    const rendered = await renderTemplate(EMAILS.REQUEST_LIMIT_EXCEEDED, { user: { id: 1, displayName: 'test user' } });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for DELETE_INACTIVE_IDIR_USER', async () => {
    const rendered = await renderTemplate(EMAILS.DELETE_INACTIVE_IDIR_USER, {
      teamId: 1,
      username: 'test-user',
      clientId: 'test-client',
      roles: 'test-role',
      teamAdmin: true,
      env: 'dev',
    });
    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for CREATE_TEAM_API_ACCOUNT_APPROVED', async () => {
    const rendered = await renderTemplate(EMAILS.CREATE_TEAM_API_ACCOUNT_APPROVED, {
      team: {
        id: 1,
        name: 'Test Team',
      },
      requester: 'Test User',
      integrations: [formDataDev],
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });

  it('Should return the expected email for DISABLE_BCSC_IDP', async () => {
    const rendered = await renderTemplate(EMAILS.DISABLE_BCSC_IDP, {
      integration: {
        ...formDataProd,
        bcscAttributes: ['given_name', 'given_names'],
        bcscPrivacyZone: MOCK_PRIVACY_ZONE_URI,
      },
    });

    expect(rendered.subject).toMatchSnapshot();
    expect(rendered.body).toMatchSnapshot();
  });
});
