import styled from 'styled-components';
import { SDXResourceServer } from '@app/shared/interfaces';
import { Integration } from '@app/interfaces/Request';
import CenteredModal from './CenteredModal';
import SdxAccessPreview from './SDXAccessPreview';

export type SdxRevokeAccessState = 'loading' | 'ready' | 'failed';

const DELETE_MESSAGE = 'You are about to delete this integration request. This action cannot be undone.';

/** The delete confirmation, warning that a submitted integration with SDX services gives up all of its SDX access. */
export const deleteIntegrationMessage = (request?: Pick<Integration, 'status' | 'sdxEnabled'>) =>
  process.env.NEXT_PUBLIC_INCLUDE_SDX_SERVICES === 'true' &&
  request?.status &&
  request.status !== 'draft' &&
  request?.sdxEnabled
    ? `${DELETE_MESSAGE} All of its SDX access will be revoked, including pending requests, and would need to be requested and approved again in SDX.`
    : DELETE_MESSAGE;

const Section = styled.section`
  margin-top: 16px;

  h4 {
    margin-bottom: 4px;
    font-size: 16px;
    font-weight: 700;
  }

  table.sdx-revoke-environments {
    width: 100%;
  }

  table.sdx-revoke-environments > tbody > tr > td {
    padding: 0;
  }
`;

const Warning = styled.p`
  margin-top: 16px;
  font-weight: 700;
`;

/** Fills in the organization, resource server and service names the client access lacks, from the SDX catalog. */
export const withCatalogDetails = (resourceServers: SDXResourceServer[], catalog: SDXResourceServer[]) =>
  resourceServers.map((resourceServer) => {
    const catalogServer = catalog.find(
      (server) => server.id === resourceServer.id && server.environment === resourceServer.environment,
    );
    return {
      ...resourceServer,
      name: resourceServer.name || catalogServer?.name || resourceServer.id,
      organization: resourceServer.organization || catalogServer?.organization,
      services: (resourceServer.services || []).map((service) => ({
        ...service,
        scopes: service.scopes || [],
        title:
          service.title ||
          catalogServer?.services?.find(
            (catalogService) => catalogService.name === service.name && catalogService.version === service.version,
          )?.title,
      })),
    } as SDXResourceServer;
  });

const hasScopes = (resourceServers: SDXResourceServer[]) =>
  resourceServers.some((resourceServer) => (resourceServer.services || []).some((service) => service.scopes?.length));

const AccessList = ({
  title,
  resourceServers,
  testId,
}: {
  title: string;
  resourceServers: SDXResourceServer[];
  testId: string;
}) => (
  <Section data-testid={testId}>
    <h4>{title}</h4>
    {hasScopes(resourceServers) ? (
      <table className="sdx-revoke-environments">
        <tbody>
          <SdxAccessPreview environment="non-production" resourceServers={resourceServers} />
          <SdxAccessPreview environment="production" resourceServers={resourceServers} />
        </tbody>
      </table>
    ) : (
      <p>None</p>
    )}
  </Section>
);

interface Props {
  openModal: boolean;
  state: SdxRevokeAccessState;
  approved: SDXResourceServer[];
  pending: SDXResourceServer[];
  catalog: SDXResourceServer[];
  onConfirm: () => void;
  handleClose: () => void;
}

/** Asks the user to confirm turning off SDX services, listing the approved and pending access it revokes. */
const SdxRevokeAccessModal = ({ openModal, state, approved, pending, catalog, onConfirm, handleClose }: Props) => {
  const content = (
    <div data-testid="sdx-revoke-access">
      <p>
        Disabling SDX services asks SDX to revoke all of this integration&apos;s SDX access when you submit the
        integration: pending requests are withdrawn, and approved access is removed from the integration once SDX
        confirms the revocation.
      </p>
      {state === 'loading' && <p>Loading the current SDX access of this integration…</p>}
      {state === 'failed' && (
        <p>
          The current SDX access of this integration could not be loaded, so it is not listed here. Disabling SDX
          services still revokes all of it.
        </p>
      )}
      {state === 'ready' && (
        <>
          <AccessList
            title="Approved access (will be revoked)"
            resourceServers={withCatalogDetails(approved, catalog)}
            testId="sdx-revoke-approved"
          />
          <AccessList
            title="Pending requests (will be withdrawn)"
            resourceServers={withCatalogDetails(pending, catalog)}
            testId="sdx-revoke-pending"
          />
        </>
      )}
      <Warning>
        Re-enabling SDX services later does not restore this access. You would need to send a new request to SDX and
        have the API providers approve it again in the SDX portal.
      </Warning>
    </div>
  );

  return (
    <CenteredModal
      id="sdx-revoke-access-modal"
      title="Disable SDX Services"
      content={content}
      openModal={openModal}
      handleClose={handleClose}
      onConfirm={onConfirm}
      confirmText="Disable SDX services"
      buttonStyle="danger"
      disableConfirm={state === 'loading'}
      closeOnBackgroundClick={false}
      // Closing means cancelling here, which puts SDX back on, so confirming closes the modal itself.
      skipCloseOnConfirm
    />
  );
};

export default SdxRevokeAccessModal;
