import styled from 'styled-components';
import { P2PResourceServer } from '@app/shared/interfaces';
import { Integration } from '@app/interfaces/Request';
import CenteredModal from './CenteredModal';
import P2pAccessPreview from './P2PAccessPreview';

export type P2pRevokeAccessState = 'loading' | 'ready' | 'failed';

const DELETE_MESSAGE = 'You are about to delete this integration request. This action cannot be undone.';

/** The delete confirmation, warning that a submitted integration with P2P services gives up all of its P2P access. */
export const deleteIntegrationMessage = (request?: Pick<Integration, 'status' | 'p2pEnabled'>) =>
  process.env.NEXT_PUBLIC_INCLUDE_P2P_SERVICES === 'true' &&
  request?.status &&
  request.status !== 'draft' &&
  request?.p2pEnabled
    ? `${DELETE_MESSAGE} All of its P2P access will be revoked, including pending requests, and would need to be requested and approved again in P2P.`
    : DELETE_MESSAGE;

const Section = styled.section`
  margin-top: 16px;

  h4 {
    margin-bottom: 4px;
    font-size: 16px;
    font-weight: 700;
  }

  table.p2p-revoke-environments {
    width: 100%;
  }

  table.p2p-revoke-environments > tbody > tr > td {
    padding: 0;
  }
`;

const Warning = styled.p`
  margin-top: 16px;
  font-weight: 700;
`;

/** Fills in the organization, resource server and service names the client access lacks, from the P2P catalog. */
export const withCatalogDetails = (resourceServers: P2PResourceServer[], catalog: P2PResourceServer[]) =>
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
    } as P2PResourceServer;
  });

const hasScopes = (resourceServers: P2PResourceServer[]) =>
  resourceServers.some((resourceServer) => (resourceServer.services || []).some((service) => service.scopes?.length));

const AccessList = ({
  title,
  resourceServers,
  testId,
}: {
  title: string;
  resourceServers: P2PResourceServer[];
  testId: string;
}) => (
  <Section data-testid={testId}>
    <h4>{title}</h4>
    {hasScopes(resourceServers) ? (
      <table className="p2p-revoke-environments">
        <tbody>
          <P2pAccessPreview environment="non-production" resourceServers={resourceServers} />
          <P2pAccessPreview environment="production" resourceServers={resourceServers} />
        </tbody>
      </table>
    ) : (
      <p>None</p>
    )}
  </Section>
);

interface Props {
  openModal: boolean;
  state: P2pRevokeAccessState;
  approved: P2PResourceServer[];
  pending: P2PResourceServer[];
  catalog: P2PResourceServer[];
  onConfirm: () => void;
  handleClose: () => void;
}

/** Asks the user to confirm turning off P2P services, listing the approved and pending access it revokes. */
const P2pRevokeAccessModal = ({ openModal, state, approved, pending, catalog, onConfirm, handleClose }: Props) => {
  const content = (
    <div data-testid="p2p-revoke-access">
      <p>
        Disabling P2P services asks P2P to revoke all of this integration&apos;s P2P access when you submit the
        integration: pending requests are withdrawn, and approved access is removed from the integration once P2P
        confirms the revocation.
      </p>
      {state === 'loading' && <p>Loading the current P2P access of this integration…</p>}
      {state === 'failed' && (
        <p>
          The current P2P access of this integration could not be loaded, so it is not listed here. Disabling P2P
          services still revokes all of it.
        </p>
      )}
      {state === 'ready' && (
        <>
          <AccessList
            title="Approved access (will be revoked)"
            resourceServers={withCatalogDetails(approved, catalog)}
            testId="p2p-revoke-approved"
          />
          <AccessList
            title="Pending requests (will be withdrawn)"
            resourceServers={withCatalogDetails(pending, catalog)}
            testId="p2p-revoke-pending"
          />
        </>
      )}
      <Warning>
        Re-enabling P2P services later does not restore this access. You would need to send a new request to P2P and
        have the API providers approve it again in the P2P portal.
      </Warning>
    </div>
  );

  return (
    <CenteredModal
      id="p2p-revoke-access-modal"
      title="Disable P2P Services"
      content={content}
      openModal={openModal}
      handleClose={handleClose}
      onConfirm={onConfirm}
      confirmText="Disable P2P services"
      buttonStyle="danger"
      disableConfirm={state === 'loading'}
      closeOnBackgroundClick={false}
      // Closing means cancelling here, which puts P2P back on, so confirming closes the modal itself.
      skipCloseOnConfirm
    />
  );
};

export default P2pRevokeAccessModal;
