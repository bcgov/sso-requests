import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import FormTemplate from 'form-components/FormTemplate';
import {
  buildP2pRequestPayloadFromSelectedScopes,
  getClientScopeState,
  getResourceServersForEnvironment,
  getScopeId,
  normalizeEnvironment,
  restoreSelectedScopesByTab,
  P2P_ACCESS_FAILED_MESSAGE,
  P2P_ACCESS_LOADING_MESSAGE,
  SelectedScopesByTab,
} from 'form-components/FieldP2pServices';
import { updateRequest } from 'services/request';
import { getP2pAllowedAccessForClient, getP2pSubsytemStatus, listP2pResourceServers } from 'services/p2p-services';
import { Integration } from 'interfaces/Request';
import { P2PResourceServer } from '@app/shared/interfaces';
import { setUpRouter } from './utils/setup';
import { P2P_ENVIRONMENTS } from '@app/utils/constants';
import TopAlertProvider, { TopAlert } from 'layout/TopAlert';
import { deleteIntegrationMessage } from 'components/P2pRevokeAccessModal';

jest.mock('next/router', () => ({
  useRouter: jest.fn(),
}));

jest.mock('services/request', () => {
  return {
    createRequest: jest.fn(),
    updateRequest: jest.fn(() => Promise.resolve([{}, null])),
    getRequest: jest.fn(),
    isRequestBcscExcluded: jest.fn(() => Promise.resolve([false, null])),
  };
});

jest.mock('services/team', () => {
  return {
    getMyTeams: jest.fn(() => Promise.resolve([[], null])),
    getAllowedTeams: jest.fn(() => Promise.resolve([[], null])),
  };
});

jest.mock('services/keycloak', () => {
  return {
    fetchDefaultSessionSettings: jest.fn(() => Promise.resolve([null, null])),
  };
});

jest.mock('services/bc-services-card', () => {
  return {
    fetchPrivacyZones: jest.fn(() => Promise.resolve([[], null])),
    fetchAttributes: jest.fn(() => Promise.resolve([[], null])),
  };
});

let sandbox: any = {};

const setUpRender = (request: Integration | object | null, currentUser = {}) => {
  const result = render(<FormTemplate currentUser={currentUser} request={request} />);
  sandbox.requesterInfoBox = screen.queryByTestId(`stage-requester-info`)?.closest('div') as HTMLElement;
  sandbox.basicInfoBox = screen.queryByTestId(`stage-basic-info`)?.closest('div') as HTMLElement;
  sandbox.developmentBox = screen.queryByTestId(`stage-development`)?.closest('div') as HTMLElement;
  sandbox.testBox = screen.queryByTestId(`stage-test`)?.closest('div') as HTMLElement;
  sandbox.productionBox = screen.queryByTestId(`stage-production`)?.closest('div') as HTMLElement;
  sandbox.termsAndConditionsBox = screen.queryByTestId(`stage-terms-and-conditions`)?.closest('div') as HTMLElement;
  sandbox.adminReview = screen.queryByTestId(`stage-review-submit`)?.closest('div') as HTMLElement;
  sandbox.p2pServices = screen.queryByTestId(`stage-p-2-p-services`)?.closest('div') as HTMLElement;
  return result;
};

const p2pScope = (label: string) => ({ label, description: `${label} description` });

// Non-production/production resource servers use the sandbox P2P environment values.
const sampleP2pResourceServers = [
  {
    id: 'health-rs',
    name: 'Health Resource Server',
    organization: 'Ministry of Health',
    description: 'Health data services',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [
      {
        name: 'patient-api',
        title: 'Patient API',
        version: 'v1',
        scopes: [p2pScope('patient.read'), p2pScope('patient.write')],
      },
      {
        name: 'patient-api',
        title: 'Patient API',
        version: 'v2',
        scopes: [p2pScope('patient.v2.read')],
      },
    ],
  },
  {
    id: 'finance-rs',
    name: 'Finance Resource Server',
    organization: 'Ministry of Finance',
    description: 'Finance data services',
    environment: P2P_ENVIRONMENTS['sandbox']['production'],
    services: [
      {
        name: 'payment-api',
        title: 'Payment API',
        version: 'v1',
        scopes: [p2pScope('payment.read'), p2pScope('payment.write')],
      },
    ],
  },
];

const emptyP2pAllowedAccess = { clientId: 'p2p-client', resourceServers: [] };

// The same organization, service, version and scope labels are offered in both environments.
const sharedLabelResourceServers = [
  {
    id: 'shared-rs',
    name: 'Shared Resource Server',
    organization: 'Shared Organization',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [
      {
        name: 'shared-api',
        title: 'Shared API',
        version: 'v1',
        scopes: [p2pScope('shared.read'), p2pScope('shared.write')],
      },
    ],
  },
  {
    id: 'shared-rs',
    name: 'Shared Resource Server',
    organization: 'Shared Organization',
    environment: P2P_ENVIRONMENTS['sandbox']['production'],
    services: [
      {
        name: 'shared-api',
        title: 'Shared API',
        version: 'v1',
        scopes: [p2pScope('shared.read'), p2pScope('shared.write')],
      },
    ],
  },
];

const sharedLabelAllowedAccess = (scopes: string[]) => ({
  clientId: 'p2p-client',
  resourceServers: [
    {
      id: 'shared-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [{ name: 'shared-api', version: 'v1', scopes: scopes.map(p2pScope) }],
    },
  ],
});

// Two distinct organizations/services in the same environment that happen to reuse a scope label.
const duplicateLabelResourceServers = [
  {
    id: 'org-a-rs',
    name: 'Org A Resource Server',
    organization: 'Org A',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [{ name: 'org-a-api', title: 'Org A API', version: 'v1', scopes: [p2pScope('read')] }],
  },
  {
    id: 'org-b-rs',
    name: 'Org B Resource Server',
    organization: 'Org B',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [{ name: 'org-b-api', title: 'Org B API', version: 'v1', scopes: [p2pScope('read')] }],
  },
];

const duplicateLabelApprovedAccess = {
  clientId: 'p2p-client',
  resourceServers: [
    {
      id: 'org-a-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [{ name: 'org-a-api', version: 'v1', scopes: [p2pScope('read')] }],
    },
  ],
};

// Partially populated resource servers that the widget still has to render.
const incompleteP2pResourceServers = [
  {
    id: 'no-services-rs',
    name: 'No Services Server',
    organization: 'Organization Without Services',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [],
  },
  {
    id: 'string-scope-rs',
    name: 'String Scopes Server',
    environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
    services: [
      { name: 'string-api', version: 'v1', scopes: ['string.read'] },
      { name: 'empty-api', title: 'Empty API', version: 'v1', scopes: [] },
    ],
  },
  {
    id: 'unknown-env-rs',
    name: 'Unknown Environment Server',
    organization: 'Organization With Unknown Environment',
    environment: 'not-a-known-environment',
    services: [{ name: 'unknown-api', title: 'Unknown API', version: 'v1', scopes: [p2pScope('unknown.read')] }],
  },
];

const savedP2pServices = {
  integrationId: 0,
  resourceServers: [
    {
      id: 'health-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [{ name: 'patient-api', version: 'v1', scopes: ['patient.write'] }],
    },
    {
      id: 'finance-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['production'],
      services: [{ name: 'payment-api', version: 'v1', scopes: ['payment.write'] }],
    },
  ],
};

const sampleP2pApprovedAccess = {
  clientId: 'p2p-client',
  resourceServers: [
    {
      id: 'health-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [{ name: 'patient-api', version: 'v1', scopes: [p2pScope('patient.read')] }],
    },
  ],
};

const sampleP2pPendingAccess = {
  clientId: 'p2p-client',
  resourceServers: [
    {
      id: 'health-rs',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [{ name: 'patient-api', version: 'v2', scopes: [p2pScope('patient.v2.read')] }],
    },
  ],
};

let mockP2pResourceServersResponse: any = sampleP2pResourceServers;
let mockP2pApprovedAccessResponse: any = emptyP2pAllowedAccess;
let mockP2pPendingAccessResponse: any = emptyP2pAllowedAccess;
let mockP2pSubsytemStatusResponse: any = { status: 'registered' };

jest.mock('services/p2p-services', () => {
  return {
    listP2pResourceServers: jest.fn(() => Promise.resolve([mockP2pResourceServersResponse, null])),
    getP2pAllowedAccessForClient: jest.fn((session: any, requestId: number, status: string) =>
      Promise.resolve([status === 'approved' ? mockP2pApprovedAccessResponse : mockP2pPendingAccessResponse, null]),
    ),
    getP2pSubsytemStatus: jest.fn(() => Promise.resolve([mockP2pSubsytemStatusResponse, null])),
  };
});

beforeAll(() => {
  process.env.NEXT_PUBLIC_INCLUDE_P2P_SERVICES = 'true';
});

describe('P2P Services Form', () => {
  const defaultRender = {
    id: 0,
    serviceType: 'gold',
    status: 'draft',
    environments: ['dev', 'test', 'prod'],
    protocol: 'oidc',
    authType: 'browser-login',
    publicAccess: true,
    devIdps: ['bcservicescard'],
  };
  const userSession = { email: 'user-session@gov.bc.ca', client_roles: [] };

  const NON_PROD_TAB = /^Non-Production/;
  const PROD_TAB = /^Production/;

  const activePanel = () => document.querySelector('.rc-tabs-tabpane-active') as HTMLElement;

  const selectedScopesSection = () =>
    within(activePanel()).getByText('Selected Scopes').closest('section') as HTMLElement;

  const scopeCheckbox = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

  // Scoped to the visible tab, for catalogs that repeat the same scope labels in both environments.
  const panelCheckbox = (label: string) => within(activePanel()).getByLabelText(label) as HTMLInputElement;

  const organizationHeader = (organization: string) =>
    within(activePanel()).getByText(organization).parentElement as HTMLElement;

  const versionRow = (version: string) => within(activePanel()).getByText(version).parentElement as HTMLElement;

  const lastSavedP2pServices = () => {
    const calls = (updateRequest as jest.Mock).mock.calls;
    return calls[calls.length - 1][0].p2pServices;
  };

  const renderP2pForm = async (requestOverrides: object = {}) => {
    setUpRender({ ...defaultRender, p2pEnabled: true, ...requestOverrides }, userSession);
    // The resource servers and the client access are fetched on mount, before the stage is opened.
    await act(async () => {});
    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));
    await screen.findByRole('tab', { name: NON_PROD_TAB });
  };

  const openProductionTab = () => {
    fireEvent.click(screen.getByRole('tab', { name: PROD_TAB }));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    setUpRouter('/', sandbox);
    mockP2pResourceServersResponse = sampleP2pResourceServers;
    mockP2pApprovedAccessResponse = sampleP2pApprovedAccess;
    mockP2pPendingAccessResponse = sampleP2pPendingAccess;
  });

  it('Should show P2P Services enabled flag set to false by default', async () => {
    setUpRender(defaultRender, userSession);
    fireEvent.click(sandbox.basicInfoBox);
    const p2pEnabledCheckbox = screen.getByLabelText('Peer-to-Peer (P2P) Services') as HTMLInputElement;
    expect(p2pEnabledCheckbox.checked).toBe(false);
  });

  it('P2P Services enabled flag set to true shows P2P services tab', async () => {
    setUpRender(defaultRender, userSession);
    fireEvent.click(sandbox.basicInfoBox);
    expect(screen.queryByTestId('stage-p-2-p-services')).toBeNull();

    fireEvent.click(screen.getByLabelText('Peer-to-Peer (P2P) Services'));
    const p2pEnabledCheckbox = screen.getByLabelText('Peer-to-Peer (P2P) Services') as HTMLInputElement;
    expect(p2pEnabledCheckbox.checked).toBe(true);
    await waitFor(() => expect(screen.getByTestId('stage-p-2-p-services')).toBeVisible());
  });

  it('Loads the client P2P access when P2P is enabled on an already applied integration', async () => {
    setUpRender({ ...defaultRender, status: 'applied' }, userSession);
    await act(async () => {});

    fireEvent.click(sandbox.basicInfoBox);
    // Not yet loaded, since P2P starts disabled on the applied integration.
    expect(getP2pAllowedAccessForClient).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Peer-to-Peer (P2P) Services'));

    await waitFor(() => {
      expect(getP2pAllowedAccessForClient).toHaveBeenCalledWith(expect.anything(), 0, 'approved');
      expect(getP2pAllowedAccessForClient).toHaveBeenCalledWith(expect.anything(), 0, 'pending');
    });

    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));
    await screen.findByRole('tab', { name: NON_PROD_TAB });

    // The fetched approved/pending access is reflected as soon as the stage is opened.
    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
  });

  it('Displays both non-production and production environment tabs', async () => {
    await renderP2pForm({ status: 'applied' });

    expect(screen.getByRole('tab', { name: NON_PROD_TAB })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: PROD_TAB })).toBeInTheDocument();
    // Approved and pending scopes of the non-production environment are selected by default.
    expect(screen.getByRole('tab', { name: 'Non-Production (2)' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Production (0)' })).toBeInTheDocument();
  });

  it('Displays only the organizations, services and scopes of the selected environment', async () => {
    await renderP2pForm();

    let panel = activePanel();
    expect(within(panel).getByText('Ministry of Health')).toBeInTheDocument();
    expect(within(panel).getByText('Patient API')).toBeInTheDocument();
    expect(within(panel).getByText('v1')).toBeInTheDocument();
    expect(within(panel).getByText('v2')).toBeInTheDocument();
    expect(within(panel).getByLabelText('patient.read')).toBeInTheDocument();
    expect(within(panel).getByLabelText('patient.write')).toBeInTheDocument();
    expect(within(panel).getByLabelText('patient.v2.read')).toBeInTheDocument();
    expect(within(panel).queryByText('Ministry of Finance')).toBeNull();

    openProductionTab();

    panel = activePanel();
    expect(within(panel).getByText('Ministry of Finance')).toBeInTheDocument();
    expect(within(panel).getByText('Payment API')).toBeInTheDocument();
    expect(within(panel).getByLabelText('payment.read')).toBeInTheDocument();
    expect(within(panel).getByLabelText('payment.write')).toBeInTheDocument();
    expect(within(panel).queryByText('Ministry of Health')).toBeNull();
  });

  it('Pre-checks approved scopes and keeps them editable', async () => {
    await renderP2pForm({ status: 'applied' });

    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.read')).not.toBeDisabled();
    expect(scopeCheckbox('patient.write')).not.toBeChecked();
    expect(scopeCheckbox('patient.write')).not.toBeDisabled();
  });

  it('Pre-checks pending scopes and disables them', async () => {
    await renderP2pForm({ status: 'applied' });

    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeDisabled();

    fireEvent.click(scopeCheckbox('patient.v2.read'));
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
  });

  it('Does not check or disable any scope when there is no approved or pending access', async () => {
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm();

    ['patient.read', 'patient.write', 'patient.v2.read'].forEach((label) => {
      expect(scopeCheckbox(label)).not.toBeChecked();
      expect(scopeCheckbox(label)).not.toBeDisabled();
    });

    expect(screen.getByRole('tab', { name: 'Non-Production (0)' })).toBeInTheDocument();
    expect(within(selectedScopesSection()).getByText('No scopes selected yet.')).toBeInTheDocument();
  });

  it('Updates the saved form data when scopes are selected and deselected', async () => {
    await renderP2pForm();

    fireEvent.click(scopeCheckbox('patient.write'));
    expect(scopeCheckbox('patient.write')).toBeChecked();

    await waitFor(() => {
      const scopes = lastSavedP2pServices().resourceServers[0].services.flatMap((service: any) => service.scopes);
      expect(scopes).toEqual(expect.arrayContaining(['patient.write']));
    });

    fireEvent.click(scopeCheckbox('patient.read'));
    expect(scopeCheckbox('patient.read')).toBeChecked();

    await waitFor(() => {
      const scopes = lastSavedP2pServices().resourceServers[0].services.flatMap((service: any) => service.scopes);
      expect(scopes).toEqual(expect.arrayContaining(['patient.read', 'patient.write']));
    });
  });

  it('Saves the selected scopes of both environments in the same payload', async () => {
    await renderP2pForm();

    fireEvent.click(scopeCheckbox('patient.read'));

    openProductionTab();
    fireEvent.click(scopeCheckbox('payment.read'));

    await waitFor(() => {
      const { resourceServers } = lastSavedP2pServices();
      expect(resourceServers.map((resourceServer: any) => resourceServer.environment).sort()).toEqual(
        [P2P_ENVIRONMENTS['sandbox']['non-production'], P2P_ENVIRONMENTS['sandbox']['production']].sort(),
      );
    });

    const { resourceServers } = lastSavedP2pServices();
    const nonProduction = resourceServers.find(
      (resourceServer: any) => resourceServer.environment === P2P_ENVIRONMENTS['sandbox']['non-production'],
    );
    expect(nonProduction.services[0].scopes).toEqual(['patient.read']);
    const production = resourceServers.find(
      (resourceServer: any) => resourceServer.environment === P2P_ENVIRONMENTS['sandbox']['production'],
    );
    expect(production.services[0].scopes).toEqual(['payment.read']);
  });

  it('Lists all checked scopes, including pending ones, in the selected scopes section', async () => {
    await renderP2pForm({ status: 'applied' });

    let section = selectedScopesSection();
    expect(within(section).getByText('2 selected')).toBeInTheDocument();
    expect(within(section).getByText('patient.read')).toBeInTheDocument();
    expect(within(section).getByText('patient.v2.read')).toBeInTheDocument();
    // Pending scopes cannot be removed.
    expect(within(section).getByRole('button', { name: 'Remove patient.v2.read' })).toBeDisabled();
    expect(within(section).getByRole('button', { name: 'Remove patient.read' })).not.toBeDisabled();

    fireEvent.click(scopeCheckbox('patient.write'));

    section = selectedScopesSection();
    expect(within(section).getByText('3 selected')).toBeInTheDocument();
    expect(within(section).getByText('patient.write')).toBeInTheDocument();
  });

  it('Unchecks a scope when it is removed from the selected scopes section', async () => {
    await renderP2pForm({ status: 'applied' });

    fireEvent.click(within(selectedScopesSection()).getByRole('button', { name: 'Remove patient.read' }));

    expect(scopeCheckbox('patient.read')).not.toBeChecked();
    expect(within(selectedScopesSection()).queryByText('patient.read')).toBeNull();
    expect(within(selectedScopesSection()).getByText('1 selected')).toBeInTheDocument();
  });

  it('Removes all scopes except the pending ones when clearing the selection', async () => {
    await renderP2pForm({ status: 'applied' });

    fireEvent.click(scopeCheckbox('patient.write'));
    expect(within(selectedScopesSection()).getByText('3 selected')).toBeInTheDocument();

    fireEvent.click(within(selectedScopesSection()).getByRole('button', { name: 'Remove all scopes' }));

    expect(scopeCheckbox('patient.read')).not.toBeChecked();
    expect(scopeCheckbox('patient.write')).not.toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
    const section = selectedScopesSection();
    expect(within(section).getByText('1 selected')).toBeInTheDocument();
    expect(within(section).getByText('patient.v2.read')).toBeInTheDocument();
  });

  it('Shows an error when no scope is selected and clears it once a scope is selected', async () => {
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm();

    expect(screen.queryByText('Please select at least one scope')).toBeNull();

    // Live validation only kicks in after the stage has been visited.
    fireEvent.click(screen.getByTestId('stage-development'));
    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));

    await screen.findByText('Please select at least one scope');

    fireEvent.click(scopeCheckbox('patient.read'));

    await waitFor(() => expect(screen.queryByText('Please select at least one scope')).toBeNull());
  });

  it('Shows the scope error on an applied integration only after the user moves past the stage', async () => {
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm({ status: 'applied' });

    expect(screen.queryByText('Please select at least one scope')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));

    await screen.findByText('Please select at least one scope');
  });

  it('Does not apply the access of one environment to the identical scopes of the other environment', async () => {
    mockP2pResourceServersResponse = sharedLabelResourceServers;
    mockP2pApprovedAccessResponse = sharedLabelAllowedAccess(['shared.read']);
    mockP2pPendingAccessResponse = sharedLabelAllowedAccess(['shared.write']);
    await renderP2pForm({ status: 'applied' });

    expect(panelCheckbox('shared.read')).toBeChecked();
    expect(panelCheckbox('shared.read')).not.toBeDisabled();
    expect(panelCheckbox('shared.write')).toBeChecked();
    expect(panelCheckbox('shared.write')).toBeDisabled();

    openProductionTab();

    expect(panelCheckbox('shared.read')).not.toBeChecked();
    expect(panelCheckbox('shared.read')).not.toBeDisabled();
    expect(panelCheckbox('shared.write')).not.toBeChecked();
    expect(panelCheckbox('shared.write')).not.toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Non-Production (2)' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Production (0)' })).toBeInTheDocument();
  });

  it('Does not apply the access of one organization/service to another that shares the same scope label', async () => {
    mockP2pResourceServersResponse = duplicateLabelResourceServers;
    mockP2pApprovedAccessResponse = duplicateLabelApprovedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm({ status: 'applied' });

    const panel = activePanel();
    const orgAReadCheckbox = within(within(panel).getByText('Org A').closest('section') as HTMLElement).getByLabelText(
      'read',
    );
    const orgBReadCheckbox = within(within(panel).getByText('Org B').closest('section') as HTMLElement).getByLabelText(
      'read',
    );

    expect(orgAReadCheckbox).toBeChecked();
    expect(orgBReadCheckbox).not.toBeChecked();
  });

  it('Keeps the selection of each environment independent', async () => {
    await renderP2pForm({ status: 'applied' });

    openProductionTab();
    fireEvent.click(scopeCheckbox('payment.read'));

    expect(screen.getByRole('tab', { name: 'Non-Production (2)' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Production (1)' })).toBeInTheDocument();

    fireEvent.click(within(selectedScopesSection()).getByRole('button', { name: 'Remove all scopes' }));

    expect(screen.getByRole('tab', { name: 'Non-Production (2)' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Production (0)' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: NON_PROD_TAB }));
    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
  });

  it('Shows selected P2P organizations, services, versions and scopes on review', async () => {
    await renderP2pForm();

    fireEvent.click(scopeCheckbox('patient.write'));
    openProductionTab();
    fireEvent.click(scopeCheckbox('payment.read'));

    fireEvent.click(screen.getByTestId('stage-review-submit'));

    const nonProductionPreview = screen.getByTestId('p2p-services-non-production');
    expect(within(nonProductionPreview).getByText('Ministry of Health')).toBeInTheDocument();
    expect(within(nonProductionPreview).getByText('patient-api')).toBeInTheDocument();
    expect(within(nonProductionPreview).getByText('v1')).toBeInTheDocument();
    expect(within(nonProductionPreview).getByText('patient.write')).toBeInTheDocument();
    expect(within(nonProductionPreview).queryByText('payment.read')).toBeNull();

    const productionPreview = screen.getByTestId('p2p-services-production');
    expect(within(productionPreview).getByText('Ministry of Finance')).toBeInTheDocument();
    expect(within(productionPreview).getByText('payment-api')).toBeInTheDocument();
    expect(within(productionPreview).getByText('v1')).toBeInTheDocument();
    expect(within(productionPreview).getByText('payment.read')).toBeInTheDocument();
    expect(within(productionPreview).queryByText('patient.write')).toBeNull();
  });

  it('Restores the scopes saved on the integration into the matching environment tab', async () => {
    await renderP2pForm({ p2pServices: savedP2pServices });

    expect(scopeCheckbox('patient.write')).toBeChecked();
    expect(scopeCheckbox('patient.read')).not.toBeChecked();
    expect(screen.getByRole('tab', { name: 'Non-Production (1)' })).toBeInTheDocument();

    openProductionTab();
    expect(scopeCheckbox('payment.write')).toBeChecked();
    expect(scopeCheckbox('payment.read')).not.toBeChecked();
    expect(screen.getByRole('tab', { name: 'Production (1)' })).toBeInTheDocument();
  });

  it('Adds the current approved and pending access to the scopes saved on an applied integration', async () => {
    await renderP2pForm({ p2pServices: savedP2pServices, status: 'applied' });

    expect(scopeCheckbox('patient.write')).toBeChecked();
    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
    expect(screen.getByRole('tab', { name: 'Non-Production (3)' })).toBeInTheDocument();

    // The form data that is submitted holds the approved scope as well, so submitting does not revoke it.
    fireEvent.click(screen.getByTestId('stage-review-submit'));
    const nonProductionPreview = screen.getByTestId('p2p-services-non-production');
    ['patient.read', 'patient.write', 'patient.v2.read'].forEach((label) =>
      expect(within(nonProductionPreview).getAllByText(label)).toHaveLength(1),
    );
    expect(within(screen.getByTestId('p2p-services-production')).getByText('payment.write')).toBeInTheDocument();
  });

  it('Keeps the selection when navigating to another stage and back', async () => {
    await renderP2pForm({ status: 'applied' });

    fireEvent.click(scopeCheckbox('patient.write'));
    openProductionTab();
    fireEvent.click(scopeCheckbox('payment.read'));

    fireEvent.click(screen.getByTestId('stage-development'));
    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));

    await screen.findByRole('tab', { name: 'Non-Production (3)' });
    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.write')).toBeChecked();
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();

    openProductionTab();
    expect(scopeCheckbox('payment.read')).toBeChecked();
    expect(screen.getByRole('tab', { name: 'Production (1)' })).toBeInTheDocument();
  });

  it('Selects and clears every scope of a single service version', async () => {
    await renderP2pForm({ status: 'applied' });

    const toggleV1 = () => within(versionRow('v1')).getByRole('button');

    expect(toggleV1()).toHaveTextContent('Select all scopes');
    fireEvent.click(toggleV1());

    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.write')).toBeChecked();
    expect(toggleV1()).toHaveTextContent('Clear all scopes');

    fireEvent.click(toggleV1());
    expect(scopeCheckbox('patient.read')).not.toBeChecked();
    expect(scopeCheckbox('patient.write')).not.toBeChecked();
    // The pending scope of the other version is untouched.
    expect(scopeCheckbox('patient.v2.read')).toBeChecked();
  });

  it('Disables the version toggle when every scope of the version is pending', async () => {
    await renderP2pForm({ status: 'applied' });

    expect(within(versionRow('v2')).getByRole('button')).toBeDisabled();
  });

  it('Updates the organization and service counters when scopes are toggled', async () => {
    await renderP2pForm({ status: 'applied' });

    expect(within(organizationHeader('Ministry of Health')).getByText('2 selected')).toBeInTheDocument();
    expect(within(activePanel()).getByText('2 of 3 scopes')).toBeInTheDocument();

    fireEvent.click(scopeCheckbox('patient.write'));

    expect(within(organizationHeader('Ministry of Health')).getByText('3 selected')).toBeInTheDocument();
    expect(within(activePanel()).getByText('3 of 3 scopes')).toBeInTheDocument();
  });

  it('Disables the remove all scopes button when nothing is selected', async () => {
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm();

    const removeAll = () => within(selectedScopesSection()).getByRole('button', { name: 'Remove all scopes' });
    expect(removeAll()).toBeDisabled();

    fireEvent.click(scopeCheckbox('patient.read'));
    expect(removeAll()).not.toBeDisabled();
  });

  it('Renders resource servers with missing services, scopes and organizations', async () => {
    mockP2pResourceServersResponse = incompleteP2pResourceServers;
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;
    await renderP2pForm();

    let panel = activePanel();
    expect(within(panel).getByText('Organization Without Services')).toBeInTheDocument();
    // Falls back to the resource server name when the organization is missing.
    expect(within(panel).getByText('String Scopes Server')).toBeInTheDocument();
    expect(within(panel).getByText('0 of 0 scopes')).toBeInTheDocument();
    // Unknown environments are shown in the non-production tab.
    expect(within(panel).getByText('Organization With Unknown Environment')).toBeInTheDocument();

    // Scopes provided as plain strings are still selectable.
    fireEvent.click(panelCheckbox('string.read'));
    expect(panelCheckbox('string.read')).toBeChecked();

    openProductionTab();
    panel = activePanel();
    expect(within(panel).queryByText('Organization With Unknown Environment')).toBeNull();
    expect(within(panel).getByText('No scopes selected yet.')).toBeInTheDocument();
  });

  it('Saves scope labels and service details instead of internal identifiers', async () => {
    await renderP2pForm();

    fireEvent.click(scopeCheckbox('patient.write'));

    await waitFor(() => {
      const [resourceServer] = lastSavedP2pServices().resourceServers;
      expect(resourceServer).toEqual(
        expect.objectContaining({
          id: 'health-rs',
          organization: 'Ministry of Health',
          environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
        }),
      );
      expect(resourceServer.services).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'patient-api', version: 'v1' })]),
      );
    });

    expect(JSON.stringify(lastSavedP2pServices())).not.toContain('$$');
  });

  // Autosaves of one integration only; another test's throttled autosave can still fire during this one.
  const savedDataOf = (id: number) =>
    (updateRequest as jest.Mock).mock.calls.map(([data]) => data).filter((data) => data.id === id);

  it('Does not rewrite the saved selection when the stage is opened', async () => {
    await renderP2pForm({ id: 77, p2pServices: savedP2pServices });
    // Past the autosave throttle window.
    await act(() => new Promise((resolve) => setTimeout(resolve, 2100)));

    savedDataOf(77).forEach((data) => expect(data.p2pServices).toEqual(savedP2pServices));
  });

  it('Keeps the saved selection when the P2P catalog cannot be loaded', async () => {
    mockP2pResourceServersResponse = null;
    await renderP2pForm({ id: 78, p2pServices: savedP2pServices });

    fireEvent.click(screen.getByTestId('stage-review-submit'));

    expect(within(screen.getByTestId('p2p-services-non-production')).getByText('patient.write')).toBeInTheDocument();
    expect(within(screen.getByTestId('p2p-services-production')).getByText('payment.write')).toBeInTheDocument();
    savedDataOf(78).forEach((data) => expect(data.p2pServices).toEqual(savedP2pServices));
  });

  const renderWithAlerts = (requestOverrides: object) =>
    render(
      <TopAlertProvider>
        <TopAlert>
          <FormTemplate
            currentUser={userSession}
            request={{ ...defaultRender, p2pEnabled: true, ...requestOverrides }}
          />
        </TopAlert>
      </TopAlertProvider>,
    );

  const servicesLoadError = 'Failed to load the P2P services. Please reload the page.';
  const accessLoadError = 'Failed to load the current P2P access of this integration. Please reload the page.';

  it.each([
    [
      'the P2P services request throws',
      'draft',
      () => (listP2pResourceServers as jest.Mock).mockRejectedValueOnce(new Error('network down')),
      servicesLoadError,
    ],
    [
      'the P2P services cannot be loaded',
      'draft',
      () => (listP2pResourceServers as jest.Mock).mockResolvedValueOnce([null, new Error('unavailable')]),
      servicesLoadError,
    ],
    [
      'the P2P subsystem status cannot be loaded',
      'applied',
      () => (getP2pSubsytemStatus as jest.Mock).mockResolvedValueOnce([null, new Error('unavailable')]),
      accessLoadError,
    ],
    [
      'the P2P access request throws',
      'applied',
      () => (getP2pAllowedAccessForClient as jest.Mock).mockRejectedValueOnce(new Error('network down')),
      accessLoadError,
    ],
  ])('Warns and logs when %s', async (_, status, failLoad, message) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    failLoad();

    try {
      renderWithAlerts({ status });

      await screen.findByText(message);
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Failed to load'), expect.any(Error));
    } finally {
      consoleError.mockRestore();
    }
  });

  it('Locks the P2P selection and blocks submission when the current P2P access cannot be loaded', async () => {
    mockP2pApprovedAccessResponse = null;
    renderWithAlerts({ status: 'applied' });

    await screen.findByText(accessLoadError);
    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));

    expect(await screen.findByTestId('p2p-access-status')).toHaveTextContent(P2P_ACCESS_FAILED_MESSAGE);
    expect(screen.queryByRole('tab', { name: NON_PROD_TAB })).toBeNull();
    expect(screen.queryByLabelText('patient.read')).toBeNull();

    fireEvent.click(screen.getByTestId('stage-review-submit'));
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    expect(await screen.findByText(accessLoadError)).toBeInTheDocument();
    expect(screen.queryByText(/There were errors with your submission/)).toBeNull();
    expect(screen.queryByText(/ready to submit your request/)).toBeNull();
    expect(updateRequest).not.toHaveBeenCalledWith(expect.anything(), true);
  });

  it('Locks the P2P selection and blocks submission until the current P2P access has loaded', async () => {
    let resolveApproved: (value: any) => void = () => {};
    (getP2pAllowedAccessForClient as jest.Mock).mockImplementationOnce(
      () => new Promise((resolve) => (resolveApproved = resolve)),
    );
    renderWithAlerts({ status: 'applied', p2pServices: savedP2pServices });
    await act(async () => {});

    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));
    expect(screen.getByTestId('p2p-access-status')).toHaveTextContent(P2P_ACCESS_LOADING_MESSAGE);
    expect(screen.queryByLabelText('patient.read')).toBeNull();

    fireEvent.click(screen.getByTestId('stage-review-submit'));
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await screen.findByText(
      'The current P2P access of this integration is still loading. Please try again in a moment.',
    );
    expect(screen.queryByText(/ready to submit your request/)).toBeNull();
    expect(updateRequest).not.toHaveBeenCalledWith(expect.anything(), true);

    await act(async () => resolveApproved([sampleP2pApprovedAccess, null]));

    fireEvent.click(screen.getByTestId('stage-p-2-p-services'));
    await screen.findByRole('tab', { name: 'Non-Production (3)' });
    expect(screen.queryByTestId('p2p-access-status')).toBeNull();
    // The approved access that arrived after the saved selection was restored is added to it.
    expect(scopeCheckbox('patient.read')).toBeChecked();
    expect(scopeCheckbox('patient.write')).toBeChecked();
  });

  it('Starts from the current P2P access even when part of it is malformed', async () => {
    mockP2pApprovedAccessResponse = {
      ...sampleP2pApprovedAccess,
      resourceServers: [
        { id: 'broken-rs', environment: P2P_ENVIRONMENTS['sandbox']['non-production'] },
        ...sampleP2pApprovedAccess.resourceServers,
      ],
    };
    setUpRender({ ...defaultRender, p2pEnabled: true, status: 'applied' }, userSession);
    await act(async () => {});

    fireEvent.click(screen.getByTestId('stage-review-submit'));

    const nonProductionPreview = screen.getByTestId('p2p-services-non-production');
    expect(within(nonProductionPreview).getByText('patient.read')).toBeInTheDocument();
    expect(within(nonProductionPreview).getByText('patient.v2.read')).toBeInTheDocument();
  });

  it('Removes the P2P services stage when the P2P flag is turned off', async () => {
    await renderP2pForm();

    fireEvent.click(sandbox.basicInfoBox);
    fireEvent.click(screen.getByLabelText('Peer-to-Peer (P2P) Services'));

    await waitFor(() => expect(screen.queryByTestId('stage-p-2-p-services')).toBeNull());
  });

  it('Loads approved/pending access even when the P2P subsystem is not registered', async () => {
    mockP2pSubsytemStatusResponse = { status: 'not-registered' };
    setUpRender({ ...defaultRender, p2pEnabled: true, status: 'applied' }, userSession);
    await act(async () => {});

    expect(getP2pSubsytemStatus).toHaveBeenCalledWith(0);
    expect(getP2pAllowedAccessForClient).toHaveBeenCalledWith(expect.anything(), 0, 'approved');
    expect(getP2pAllowedAccessForClient).toHaveBeenCalledWith(expect.anything(), 0, 'pending');
  });
});

describe('Disabling P2P services on an applied integration', () => {
  const appliedRequest = {
    id: 0,
    serviceType: 'gold',
    status: 'applied',
    environments: ['dev', 'test', 'prod'],
    protocol: 'oidc',
    authType: 'browser-login',
    publicAccess: true,
    devIdps: ['bcservicescard'],
    p2pEnabled: true,
  };
  const userSession = { email: 'user-session@gov.bc.ca', client_roles: [] };
  const p2pCheckbox = () => screen.getByLabelText('Peer-to-Peer (P2P) Services') as HTMLInputElement;
  const revokeModal = () => screen.getByTestId('p2p-revoke-access').closest('.modal-content') as HTMLElement;

  const renderAndUncheckP2p = async (request: object = appliedRequest) => {
    setUpRender(request, userSession);
    await act(async () => {});
    fireEvent.click(sandbox.basicInfoBox);
    (getP2pAllowedAccessForClient as jest.Mock).mockClear();
    await act(async () => {
      fireEvent.click(p2pCheckbox());
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    setUpRouter('/', sandbox);
    mockP2pResourceServersResponse = sampleP2pResourceServers;
    mockP2pApprovedAccessResponse = sampleP2pApprovedAccess;
    mockP2pPendingAccessResponse = sampleP2pPendingAccess;
    mockP2pSubsytemStatusResponse = { status: 'registered' };
  });

  it('Lists the approved and pending access that disabling revokes, each in its own section', async () => {
    await renderAndUncheckP2p();

    const dialog = await screen.findByTestId('p2p-revoke-access');
    const approved = within(dialog).getByTestId('p2p-revoke-approved');
    const pending = within(dialog).getByTestId('p2p-revoke-pending');

    expect(within(approved).getByText('Ministry of Health')).toBeInTheDocument();
    expect(within(approved).getByText('Patient API')).toBeInTheDocument();
    expect(within(approved).getByText('v1')).toBeInTheDocument();
    expect(within(approved).getByText('patient.read')).toBeInTheDocument();
    expect(within(approved).queryByText('patient.v2.read')).toBeNull();

    expect(within(pending).getByText('v2')).toBeInTheDocument();
    expect(within(pending).getByText('patient.v2.read')).toBeInTheDocument();
    expect(within(pending).queryByText('patient.read')).toBeNull();

    expect(within(dialog).getByText(/Re-enabling P2P services later does not restore this access/)).toBeInTheDocument();
  });

  it('Disables P2P once the user confirms', async () => {
    await renderAndUncheckP2p();
    await screen.findByTestId('p2p-revoke-approved');

    await act(async () => {
      fireEvent.click(within(revokeModal()).getByRole('button', { name: 'Disable P2P services' }));
    });

    await waitFor(() => expect(screen.queryByTestId('p2p-revoke-access')).toBeNull());
    expect(p2pCheckbox().checked).toBe(false);
    expect(screen.queryByTestId('stage-p-2-p-services')).toBeNull();
  });

  it('Puts P2P back on, with its stage, when the user cancels', async () => {
    await renderAndUncheckP2p();
    await screen.findByTestId('p2p-revoke-approved');

    await act(async () => {
      fireEvent.click(within(revokeModal()).getByRole('button', { name: 'Cancel' }));
    });

    await waitFor(() => expect(screen.queryByTestId('p2p-revoke-access')).toBeNull());
    expect(p2pCheckbox().checked).toBe(true);
    expect(screen.getByTestId('stage-p-2-p-services')).toBeInTheDocument();
  });

  it('Disables P2P without asking when the integration has no approved or pending access', async () => {
    mockP2pApprovedAccessResponse = emptyP2pAllowedAccess;
    mockP2pPendingAccessResponse = emptyP2pAllowedAccess;

    await renderAndUncheckP2p();

    await waitFor(() => expect(p2pCheckbox().checked).toBe(false));
    expect(screen.queryByTestId('p2p-revoke-access')).toBeNull();
  });

  it('Still asks, and says the access could not be listed, when it cannot be loaded', async () => {
    await renderAndUncheckP2p();
    // Both lookups made for the dialog fail; once each, so later tests get the module mock back.
    (getP2pAllowedAccessForClient as jest.Mock)
      .mockImplementationOnce(() => Promise.resolve([null, new Error('down')]))
      .mockImplementationOnce(() => Promise.resolve([null, new Error('down')]));
    await act(async () => {
      fireEvent.click(within(revokeModal()).getByRole('button', { name: 'Cancel' }));
    });
    await act(async () => {
      fireEvent.click(p2pCheckbox());
    });

    const dialog = await screen.findByTestId('p2p-revoke-access');
    expect(within(dialog).getByText(/could not be loaded/)).toBeInTheDocument();
    expect(within(revokeModal()).getByRole('button', { name: 'Disable P2P services' })).toBeEnabled();
  });

  it('Does not ask on a draft, which was never submitted', async () => {
    await renderAndUncheckP2p({ ...appliedRequest, status: 'draft' });

    expect(screen.queryByTestId('p2p-revoke-access')).toBeNull();
    expect(p2pCheckbox().checked).toBe(false);
    expect(getP2pAllowedAccessForClient).not.toHaveBeenCalled();
  });

  it('Asks on a submitted integration whose last apply failed', async () => {
    await renderAndUncheckP2p({ ...appliedRequest, status: 'applyFailed' });

    expect(await screen.findByTestId('p2p-revoke-approved')).toBeInTheDocument();
  });
});

describe('deleteIntegrationMessage', () => {
  it.each<Integration['status']>(['applied', 'applyFailed', 'submitted'])(
    'Warns that deleting a %s integration with P2P revokes its P2P access',
    (status) => {
      expect(deleteIntegrationMessage({ status, p2pEnabled: true })).toMatch(/All of its P2P access will be revoked/);
    },
  );

  it.each<[Integration | undefined]>([
    [{ status: 'applied', p2pEnabled: false } as Integration],
    [{ status: 'draft', p2pEnabled: true } as Integration],
    [undefined],
  ])('Gives the plain delete message for %p', (request) => {
    expect(deleteIntegrationMessage(request)).not.toMatch(/P2P/);
  });
});

describe('P2P Services Selection Helpers', () => {
  const emptyByTab = (): SelectedScopesByTab => ({
    'non-production': new Set<string>(),
    production: new Set<string>(),
  });

  const byTab = (nonProduction: string[] = [], production: string[] = []): SelectedScopesByTab => ({
    'non-production': new Set(nonProduction),
    production: new Set(production),
  });

  // The same resource server, service and scope labels exist in both environments.
  const sharedCatalog: P2PResourceServer[] = [
    {
      id: 'health-rs',
      name: 'Health Resource Server',
      organization: 'Ministry of Health',
      environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
      services: [
        { name: 'patient-api', title: 'Patient API', version: 'v1', scopes: [p2pScope('read'), p2pScope('write')] },
      ],
    },
    {
      id: 'health-rs',
      name: 'Health Resource Server',
      organization: 'Ministry of Health',
      environment: P2P_ENVIRONMENTS['sandbox']['production'],
      services: [
        { name: 'patient-api', title: 'Patient API', version: 'v1', scopes: [p2pScope('read'), p2pScope('write')] },
      ],
    },
  ];

  const allowedAccess = (environment: string, scopes: string[]) => ({
    clientId: 'p2p-client',
    resourceServers: [
      {
        id: 'health-rs',
        environment,
        services: [{ name: 'patient-api', version: 'v1', scopes: scopes.map(p2pScope) }],
      } as P2PResourceServer,
    ],
  });

  const readScopeId = getScopeId('health-rs', 'patient-api', 'v1', 'read');
  const writeScopeId = getScopeId('health-rs', 'patient-api', 'v1', 'write');

  describe('normalizeEnvironment', () => {
    it('Maps the sandbox environment values to the matching tab', () => {
      expect(P2P_ENVIRONMENTS.sandbox).toEqual({ 'non-production': 'bct', production: 'bc' });
      expect(normalizeEnvironment('bct')).toBe('non-production');
      expect(normalizeEnvironment('bc')).toBe('production');
    });

    it('Falls back to non-production for unknown, empty and missing values', () => {
      expect(normalizeEnvironment('unknown')).toBe('non-production');
      expect(normalizeEnvironment('')).toBe('non-production');
      expect(normalizeEnvironment(undefined)).toBe('non-production');
      expect(normalizeEnvironment(null)).toBe('non-production');
    });

    it('Maps the production deployment environment values when the app runs in production', () => {
      const previousAppEnv = process.env.NEXT_PUBLIC_APP_ENV;
      process.env.NEXT_PUBLIC_APP_ENV = 'production';

      jest.isolateModules(() => {
        // The environment mapping is resolved when the module is loaded.
        const { normalizeEnvironment: normalize } = require('form-components/FieldP2pServices');
        expect(normalize('bct')).toBe('non-production');
        expect(normalize('bc')).toBe('production');
        expect(normalize(P2P_ENVIRONMENTS['sandbox']['production'])).toBe('production');
      });

      process.env.NEXT_PUBLIC_APP_ENV = previousAppEnv;
    });
  });

  describe('getResourceServersForEnvironment', () => {
    it('Returns only the resource servers of the requested environment', () => {
      expect(getResourceServersForEnvironment(sharedCatalog, 'non-production')).toEqual([sharedCatalog[0]]);
      expect(getResourceServersForEnvironment(sharedCatalog, 'production')).toEqual([sharedCatalog[1]]);
    });

    it('Tolerates missing data', () => {
      expect(getResourceServersForEnvironment(undefined as any, 'production')).toEqual([]);
    });
  });

  describe('getClientScopeState', () => {
    it('Keeps approved and pending access scoped to their own environment', () => {
      const { approvedScopeIds, pendingScopeIds } = getClientScopeState(
        allowedAccess(P2P_ENVIRONMENTS['sandbox']['non-production'], ['read']),
        allowedAccess(P2P_ENVIRONMENTS['sandbox']['non-production'], ['write']),
        sharedCatalog,
      );

      expect(Array.from(approvedScopeIds['non-production'])).toEqual([readScopeId]);
      expect(Array.from(pendingScopeIds['non-production'])).toEqual([writeScopeId]);
      expect(approvedScopeIds.production.size).toBe(0);
      expect(pendingScopeIds.production.size).toBe(0);
    });

    it('Marks production access only in the production tab', () => {
      const { approvedScopeIds, pendingScopeIds } = getClientScopeState(
        allowedAccess(P2P_ENVIRONMENTS['sandbox']['production'], ['read']),
        null,
        sharedCatalog,
      );

      expect(Array.from(approvedScopeIds.production)).toEqual([readScopeId]);
      expect(approvedScopeIds['non-production'].size).toBe(0);
      expect(pendingScopeIds.production.size).toBe(0);
    });

    it('Returns empty sets when there is no allowed access or catalog', () => {
      const { approvedScopeIds, pendingScopeIds } = getClientScopeState(null, null, sharedCatalog);
      expect(approvedScopeIds['non-production'].size).toBe(0);
      expect(pendingScopeIds.production.size).toBe(0);

      const withoutCatalog = getClientScopeState(
        allowedAccess(P2P_ENVIRONMENTS['sandbox']['non-production'], ['read']),
        null,
        undefined as any,
      );
      expect(withoutCatalog.approvedScopeIds['non-production'].size).toBe(0);
    });

    it('Supports scopes provided as plain strings', () => {
      const catalog = [
        { ...sharedCatalog[0], services: [{ name: 'patient-api', version: 'v1', scopes: ['read', 'write'] }] },
      ] as P2PResourceServer[];

      const { approvedScopeIds } = getClientScopeState(
        { clientId: 'p2p-client', resourceServers: catalog },
        null,
        catalog,
      );

      expect(Array.from(approvedScopeIds['non-production'])).toEqual([readScopeId, writeScopeId]);
    });

    it('Matches access only to the catalog entry of the same version', () => {
      const catalog = [
        {
          ...sharedCatalog[0],
          services: [
            { name: 'patient-api', version: 'v1', scopes: ['read'] },
            { name: 'patient-api', version: 'v2', scopes: ['read'] },
          ],
        },
      ] as P2PResourceServer[];
      const accessForVersion = (version?: string) => ({
        clientId: 'p2p-client',
        resourceServers: [
          {
            id: 'health-rs',
            environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
            services: [{ name: 'patient-api', version, scopes: ['read'] }],
          } as P2PResourceServer,
        ],
      });
      const approvedFor = (version?: string) =>
        Array.from(getClientScopeState(accessForVersion(version), null, catalog).approvedScopeIds['non-production']);
      const pendingFor = (version?: string) =>
        Array.from(getClientScopeState(null, accessForVersion(version), catalog).pendingScopeIds['non-production']);
      const v2ReadScopeId = getScopeId('health-rs', 'patient-api', 'v2', 'read');

      expect(approvedFor('v1')).toEqual([readScopeId]);
      expect(pendingFor('v2')).toEqual([v2ReadScopeId]);
      expect(approvedFor(undefined)).toEqual([]);
      expect(approvedFor('v0')).toEqual([]);
    });
  });

  describe('restoreSelectedScopesByTab', () => {
    it('Falls back to the required and default scopes when nothing was saved', () => {
      const restored = restoreSelectedScopesByTab(undefined, byTab([writeScopeId]), byTab([readScopeId]));

      expect(Array.from(restored['non-production']).sort()).toEqual([readScopeId, writeScopeId].sort());
      expect(restored.production.size).toBe(0);
    });

    it('Restores the current payload format into the matching tabs', () => {
      const saved = {
        integrationId: 1,
        resourceServers: [
          { ...sharedCatalog[0], services: [{ name: 'patient-api', version: 'v1', scopes: ['read'] }] },
          { ...sharedCatalog[1], services: [{ name: 'patient-api', version: 'v1', scopes: ['write'] }] },
        ],
      };

      const restored = restoreSelectedScopesByTab(saved, emptyByTab(), byTab([readScopeId], [readScopeId]));

      expect(Array.from(restored['non-production'])).toEqual([readScopeId]);
      expect(Array.from(restored.production)).toEqual([writeScopeId]);
    });

    it('Restores a bare array of selected resource servers', () => {
      const saved = [{ ...sharedCatalog[1], services: [{ name: 'patient-api', version: 'v1', scopes: ['write'] }] }];

      const restored = restoreSelectedScopesByTab(saved, emptyByTab(), emptyByTab());

      expect(restored['non-production'].size).toBe(0);
      expect(Array.from(restored.production)).toEqual([writeScopeId]);
    });

    it('Restores the legacy scope id format', () => {
      const restored = restoreSelectedScopesByTab(
        { 'non-production': [readScopeId], production: [writeScopeId] },
        emptyByTab(),
        emptyByTab(),
      );

      expect(Array.from(restored['non-production'])).toEqual([readScopeId]);
      expect(Array.from(restored.production)).toEqual([writeScopeId]);
    });

    it('Always keeps the required scopes of each tab selected', () => {
      const saved = { integrationId: 1, resourceServers: [] };
      const restored = restoreSelectedScopesByTab(saved, byTab([readScopeId], [writeScopeId]), emptyByTab());

      expect(Array.from(restored['non-production'])).toEqual([readScopeId]);
      expect(Array.from(restored.production)).toEqual([writeScopeId]);
    });
  });

  describe('buildP2pRequestPayloadFromSelectedScopes', () => {
    it('Emits scope labels and preserves the service and resource server details', () => {
      const resourceServers = buildP2pRequestPayloadFromSelectedScopes(byTab([readScopeId]), sharedCatalog);

      expect(resourceServers).toEqual([
        {
          id: 'health-rs',
          name: 'Health Resource Server',
          organization: 'Ministry of Health',
          description: undefined,
          environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
          services: [{ name: 'patient-api', version: 'v1', scopes: ['read'] }],
        },
      ]);
    });

    it('Includes the selections of both environments', () => {
      const resourceServers = buildP2pRequestPayloadFromSelectedScopes(
        byTab([readScopeId], [writeScopeId]),
        sharedCatalog,
      );

      expect(resourceServers.map((resourceServer) => resourceServer.environment)).toEqual([
        P2P_ENVIRONMENTS['sandbox']['non-production'],
        P2P_ENVIRONMENTS['sandbox']['production'],
      ]);
      expect(resourceServers[0].services[0].scopes).toEqual(['read']);
      expect(resourceServers[1].services[0].scopes).toEqual(['write']);
    });

    it('Omits resource servers and services without any selected scope', () => {
      expect(buildP2pRequestPayloadFromSelectedScopes(emptyByTab(), sharedCatalog)).toEqual([]);
    });

    it('Tolerates resource servers without services and services without scopes', () => {
      const catalog = [
        { id: 'empty-rs', environment: P2P_ENVIRONMENTS['sandbox']['non-production'], services: [] },
        {
          id: 'no-scope-rs',
          environment: P2P_ENVIRONMENTS['sandbox']['non-production'],
          services: [{ name: 'api', version: 'v1', scopes: [] }],
        },
      ] as P2PResourceServer[];

      expect(buildP2pRequestPayloadFromSelectedScopes(byTab([readScopeId]), catalog)).toEqual([]);
    });
  });

  describe('getScopeId', () => {
    it('Creates a unique id per resource server, service, version and label', () => {
      const ids: string[] = [];
      ['health-rs', 'finance-rs'].forEach((resourceServer) => {
        ['v1', 'v2'].forEach((version) => {
          ids.push(getScopeId(resourceServer, 'patient-api', version, 'read'));
        });
      });

      expect(new Set(ids).size).toBe(ids.length);
    });
  });
});
