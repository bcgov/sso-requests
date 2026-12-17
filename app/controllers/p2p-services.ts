import type { P2PAccessRequest, P2PService, P2PServiceScope, Session } from '@app/shared/interfaces';
import { P2PResourceServer } from '@app/shared/interfaces';
import createHttpError from 'http-errors';
import { getIntegrationById, isArchivedIntegration } from '@app/queries/request';
import { authorizeIntegration } from '@app/queries/integrationAccess';
import { audit } from '@app/queries/event';
import { getAdminClient } from '@app/keycloak/adminClient';
import { getClientScopes } from '@app/keycloak/clientScopes';
import { createP2pAccessRequest } from '@app/queries/p2p-services';
import { Integration } from '@app/interfaces/Request';
import { getUserById } from '@app/queries/user';
import { getPrivacyZoneURI } from '@app/utils/bcsc-client';
import { P2P_ENVIRONMENTS } from '@app/utils/constants';
import { isP2pSubsystemNotFoundError, isP2pUnavailableError, p2pRequest } from '@app/utils/p2p-client';
import ClientRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientRepresentation';

import { logger } from '@app/utils/logger';

const log = logger.child({ module: 'controllers/p2p-services' });

/** What P2P answers a successful access request with, e.g. `{ submissionId: '9f3c…', results: { claims: 'queued' } }`. */
type P2PAccessRequestResponse = {
  submissionId: string;
  results?: Record<string, string>;
};

const tokenExchangerClientId = process.env.P2P_TOKEN_EXCH_CLIENT_ID || 'p2p-rg-pzgw';

const getP2pEnvironments = () => {
  return process.env.NEXT_PUBLIC_APP_ENV === 'production'
    ? P2P_ENVIRONMENTS['production']
    : P2P_ENVIRONMENTS['sandbox'];
};

/**
 * The Keycloak environments an P2P environment's access applies to: its production environment to prod, its
 * non-production one to dev and test. Any other value, including the other deployment's codes, is unknown, so
 * access is never put in the wrong environment by guessing.
 */
const keycloakEnvironmentsFor = (p2pEnvironment: unknown): string[] | undefined => {
  if (typeof p2pEnvironment !== 'string') return undefined;
  const environment = p2pEnvironment.trim().toLowerCase();
  const { production, 'non-production': nonProduction } = getP2pEnvironments();
  if (environment === production) return ['prod'];
  if (environment === nonProduction) return ['dev', 'test'];
  return undefined;
};

const getScopeLabel = (scope: P2PResourceServer['services'][number]['scopes'][number]) =>
  typeof scope === 'string' ? scope : scope.label;

export const getP2pServicesForClient = async (
  session: Session,
  requestId: number,
  status: string,
): Promise<{ clientId: string; resourceServers: P2PResourceServer[] }> => {
  const authorized = await authorizeIntegration(session, requestId, 'integrations:read');
  if (!authorized) throw new Error('Request not found');
  const { integration: current } = authorized;

  const envs = getP2pEnvironments();

  const data = {
    clientId: current.clientId,
    resourceServers: [] as P2PResourceServer[],
  };

  try {
    const resourceServersByEnvironment = await Promise.all(
      Object.values(envs).map(async (environment) => {
        // `status` comes from the query string, so it is encoded rather than spliced in.
        const query = new URLSearchParams({ environment, status });
        const response = await p2pRequest<{ resourceServers?: P2PResourceServer[] }>(
          `/integrations/${current.id}/allowed-services?${query}`,
          { operation: 'list-allowed-services' },
        ).catch((err) => {
          // P2P reports "no access-request matching this status" as a 400 rather than a 200 with an empty list,
          // e.g. no approved access yet for an integration that only has a pending one. That's not a failure.
          if (isP2pSubsystemNotFoundError(err)) return { resourceServers: [] };
          throw err;
        });
        return response.resourceServers || [];
      }),
    );
    data.resourceServers.push(...resourceServersByEnvironment.flat());
    return data;
  } catch (err) {
    log.error({ err }, 'Error fetching P2P services');
    if (isP2pUnavailableError(err)) throw err;
    throw new Error('Failed to fetch P2P services');
  }
};

export const listP2pResourceServers = async (): Promise<P2PResourceServer[]> => {
  try {
    const resourceServersByEnvironment = await Promise.all(
      Object.values(getP2pEnvironments()).map((environment) =>
        p2pRequest<P2PResourceServer[]>(`/resource-servers?${new URLSearchParams({ environment })}`, {
          operation: 'list-resource-servers',
        }),
      ),
    );
    return resourceServersByEnvironment.flat();
  } catch (err) {
    log.error({ err }, 'Error fetching P2P resource servers');
    if (isP2pUnavailableError(err)) throw err;
    throw new Error('Failed to fetch P2P resource servers');
  }
};

type AdminClient = Awaited<ReturnType<typeof getAdminClient>>['kcAdminClient'];

// P2P grants its scopes as optional client scopes, so only those are ever removed. Default scopes are left alone.
const listOptionalClientScopeIds = async (kcAdminClient: AdminClient, id: string) => {
  const optionalScopes = await kcAdminClient.clients.listOptionalClientScopes({ id, realm: 'standard' });
  return new Map(optionalScopes.map((scope) => [scope.name!, scope.id!]));
};

const removeOptionalClientScopes = (
  kcAdminClient: AdminClient,
  id: string,
  optionalScopeIds: Map<string, string>,
  scopes: string[],
) =>
  Promise.all(
    scopes
      .filter((scope) => optionalScopeIds.has(scope))
      .map((scope) =>
        kcAdminClient.clients.delOptionalClientScope({
          id,
          realm: 'standard',
          clientScopeId: optionalScopeIds.get(scope)!,
        }),
      ),
  );

const catalogKey = (...parts: string[]) => parts.join('###');

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

type RequestedService = { environment: string; id: string; name: string; version: string; labels: string[] };

/**
 * Checks the shape of the requested access and flattens it to one entry per service that requests scopes. Throws a
 * 400 naming every malformed field, so nothing malformed is matched against the catalog or sent on. Resource servers
 * and services that request no scope are skipped. Every requested service needs a version.
 */
const parseRequestedServices = (requested: unknown): RequestedService[] => {
  if (!Array.isArray(requested)) throw new createHttpError.BadRequest('Invalid P2P access request: resourceServers');

  const invalid: string[] = [];
  const parsed: RequestedService[] = [];

  requested.forEach((resourceServer, resourceServerIndex) => {
    const resourceServerPath = `resourceServers[${resourceServerIndex}]`;
    const services = resourceServer?.services;
    if (services === undefined || services === null) return;
    if (!Array.isArray(services)) {
      invalid.push(`${resourceServerPath}.services`);
      return;
    }

    services.forEach((service, serviceIndex) => {
      const servicePath = `${resourceServerPath}.services[${serviceIndex}]`;
      const scopes = service?.scopes;
      if (scopes === undefined || scopes === null || (Array.isArray(scopes) && scopes.length === 0)) return;
      if (!Array.isArray(scopes)) {
        invalid.push(`${servicePath}.scopes`);
        return;
      }

      const fieldErrors: string[] = [];
      if (!isNonEmptyString(resourceServer.environment)) fieldErrors.push(`${resourceServerPath}.environment`);
      if (!isNonEmptyString(resourceServer.id)) fieldErrors.push(`${resourceServerPath}.id`);
      if (!isNonEmptyString(service.name)) fieldErrors.push(`${servicePath}.name`);
      if (!isNonEmptyString(service.version)) fieldErrors.push(`${servicePath}.version`);

      const labels = scopes.map((scope: unknown) =>
        typeof scope === 'string' ? scope : (scope as P2PServiceScope | null)?.label,
      );
      labels.forEach((label, scopeIndex) => {
        if (!isNonEmptyString(label)) fieldErrors.push(`${servicePath}.scopes[${scopeIndex}]`);
      });

      if (fieldErrors.length > 0) {
        invalid.push(...fieldErrors.filter((field) => !invalid.includes(field)));
        return;
      }

      parsed.push({
        environment: resourceServer.environment,
        id: resourceServer.id,
        name: service.name,
        version: service.version,
        labels: labels as string[],
      });
    });
  });

  if (invalid.length > 0) {
    throw new createHttpError.BadRequest(`Invalid P2P access request: ${invalid.join(', ')}`);
  }

  return parsed;
};

/**
 * Checks the requested access against the P2P catalog and rebuilds it from the catalog entries, so only offered
 * scopes and known fields reach P2P and Keycloak. Each service matches only the catalog entry of the same version.
 * Resource servers and services that request no scope are dropped.
 */
export const validateP2pResourceServers = async (requested: P2PResourceServer[]): Promise<P2PResourceServer[]> => {
  const requestedServices = parseRequestedServices(requested);

  type CatalogService = { resourceServer: P2PResourceServer; service: P2PService };
  const catalogServices = new Map<string, CatalogService[]>();
  for (const resourceServer of await listP2pResourceServers()) {
    for (const service of resourceServer.services || []) {
      const key = catalogKey(resourceServer.environment, resourceServer.id, service.name);
      catalogServices.set(key, [...(catalogServices.get(key) || []), { resourceServer, service }]);
    }
  }

  const unknownScopes: string[] = [];
  const validated = new Map<string, P2PResourceServer>();

  const addScope = ({ resourceServer, service }: CatalogService, label: string) => {
    const resourceServerKey = catalogKey(resourceServer.environment, resourceServer.id);
    const entry = validated.get(resourceServerKey) ?? {
      id: resourceServer.id,
      name: resourceServer.name,
      organization: resourceServer.organization,
      description: resourceServer.description,
      environment: resourceServer.environment,
      services: [],
    };
    const existingService = entry.services.find(
      (candidate) => candidate.name === service.name && candidate.version === service.version,
    );
    if (!existingService) entry.services.push({ name: service.name, version: service.version, scopes: [label] });
    else if (!(existingService.scopes as string[]).includes(label)) (existingService.scopes as string[]).push(label);
    validated.set(resourceServerKey, entry);
  };

  for (const { environment, id, name, version, labels } of requestedServices) {
    const candidates = (catalogServices.get(catalogKey(environment, id, name)) || []).filter(
      (candidate) => candidate.service.version === version,
    );

    for (const label of labels) {
      const offering = candidates.filter((candidate) =>
        (candidate.service.scopes || []).some((scope) => getScopeLabel(scope) === label),
      );
      if (offering.length === 0) unknownScopes.push(`${id}/${name}/${version}/${label}`);
      offering.forEach((candidate) => addScope(candidate, label));
    }
  }

  if (unknownScopes.length > 0) {
    throw new createHttpError.BadRequest(`P2P scopes not offered by P2P: ${unknownScopes.join(', ')}`);
  }

  return Array.from(validated.values());
};

/** The access request P2P receives. An empty `resourceServers` asks P2P to revoke all of the integration's access. */
const buildP2pRequestData = async (session: Session, request: Integration, resourceServers: P2PResourceServer[]) => {
  const user = await getUserById(session.user?.id || 0, { raw: true });
  const privacyZoneUri = await getPrivacyZoneURI('prod', request.bcscPrivacyZone || '');
  const p2pRequestData = {
    integrationId: request.id!,
    resourceServers,
    requester: {
      displayName: user?.displayName || '',
      email: user?.idirEmail || '',
    },
    clientId: request.clientId || '',
    policyVersion: 'SDX.R1.00',
    privacyZone: privacyZoneUri,
  };
  return { user, p2pRequestData };
};

const postP2pAccessRequest = async (requestId: number, p2pRequestData: object) => {
  const response = await p2pRequest<P2PAccessRequestResponse>(`/integrations/${requestId}/access-requests`, {
    method: 'POST',
    body: p2pRequestData,
    operation: 'create-access-request',
  });
  // P2P accepted the request, so it is not sent again; without a submission id there is nothing to record.
  if (!isNonEmptyString(response?.submissionId)) {
    log.error({ requestId, response }, 'P2P accepted the access request without a submission id');
    throw new Error('P2P response has no submissionId');
  }
  log.info(
    { requestId, submissionId: response.submissionId, results: response.results },
    'P2P access request submitted',
  );
  return response;
};

const hasP2pAccess = (resourceServers: P2PResourceServer[] = []) =>
  resourceServers.some((resourceServer) => (resourceServer.services || []).some((service) => service.scopes?.length));

export type P2pRevokeReason = 'p2p-disabled' | 'integration-deleted';

/**
 * Asks P2P to revoke all of an applied integration's P2P access by sending it an access request with no resource
 * servers. Nothing is sent when the integration has no approved or pending access.
 *
 * The Keycloak client keeps its scopes until P2P has revoked the access: P2P confirms it with a callback carrying
 * no resource servers, and processP2pWorkflowUpdates removes the scopes then.
 */
export const revokeP2pAccess = async (session: Session, request: Integration, reason: P2pRevokeReason) => {
  try {
    const [approved, pending] = await Promise.all([
      getP2pServicesForClient(session, request.id!, 'approved'),
      getP2pServicesForClient(session, request.id!, 'pending'),
    ]);
    if (!hasP2pAccess(approved.resourceServers) && !hasP2pAccess(pending.resourceServers)) {
      log.info({ requestId: request.id, reason }, 'no P2P access to revoke');
      return { revoked: false };
    }

    const { user, p2pRequestData } = await buildP2pRequestData(session, request, []);

    await audit.runAuditedOperation(
      {
        action: 'p2p-access-revoke',
        requestId: request.id,
        details: { reason, approved: approved.resourceServers, pending: pending.resourceServers },
      },
      () => postP2pAccessRequest(request.id!, p2pRequestData),
      {
        onSuccess: (transaction, responseData) =>
          createP2pAccessRequest(
            responseData.submissionId,
            user?.displayName || '',
            request.id!,
            p2pRequestData,
            transaction,
          ),
        successDetails: (responseData) => ({ submissionId: responseData.submissionId }),
      },
    );

    return { revoked: true };
  } catch (error) {
    log.error({ err: error, requestId: request.id, reason }, 'error revoking P2P access');
    if (isP2pUnavailableError(error)) throw error;
    throw new Error('Failed to revoke the P2P access of this integration');
  }
};

export const createP2pRequest = async (session: Session, request: Integration) => {
  // Rejected before anything is sent to P2P or recorded, so a bad request leaves no audit row.
  if (!request.p2pServices) throw new createHttpError.BadRequest('P2P services cannot be empty');
  if ((request.p2pServices.resourceServers || []).length === 0) {
    throw new createHttpError.BadRequest('P2P resource servers cannot be empty');
  }
  const resourceServers = await validateP2pResourceServers(request.p2pServices.resourceServers);
  if (resourceServers.length === 0) throw new createHttpError.BadRequest('P2P resource servers cannot be empty');

  try {
    const { user, p2pRequestData } = await buildP2pRequestData(session, request, resourceServers);

    // The access request row mirrors what P2P accepted, so it commits with the success event. The Keycloak
    // scope sync below follows it; a failure there fails the request but not the recorded P2P submission.
    await audit.runAuditedOperation(
      { action: 'p2p-request-create', requestId: request.id, details: { services: { resourceServers } } },
      // Retries stay inside the audited call, so one submission is one requested/outcome pair however many
      // attempts it took. Only an outage is retried; a 2xx is never resent.
      () => postP2pAccessRequest(request.id!, p2pRequestData),
      {
        onSuccess: (transaction, responseData) =>
          createP2pAccessRequest(
            responseData.submissionId,
            user?.displayName || '',
            request.id!,
            p2pRequestData,
            transaction,
          ),
        successDetails: (responseData) => ({ submissionId: responseData.submissionId }),
      },
    );

    // Scopes the request no longer asks for stay on the client until P2P revokes them: its callback carries the
    // full approved access, and processP2pWorkflowUpdates removes what is no longer in it.
    await initializeScopes(resourceServers);
  } catch (error) {
    log.error({ err: error, requestId: request.id }, 'error creating P2P request');
    if (isP2pUnavailableError(error)) throw error;
    throw new Error('Failed to process request for P2P services');
  }

  return {
    success: true,
    message: 'P2P request created successfully',
    data: {
      requestId: request.id!,
      resourceServers,
    },
  };
};

const initializeScopes = async (resourceServers: P2PResourceServer[]) => {
  const p2pScopes: { [environment: string]: Set<string> } = {};

  for (const rs of resourceServers || []) {
    for (const service of rs.services || []) {
      if (service.scopes && service.scopes.length > 0) {
        for (const scope of service.scopes) {
          if (!p2pScopes[rs.environment]) {
            p2pScopes[rs.environment] = new Set();
          }
          p2pScopes[rs.environment].add(getScopeLabel(scope));
        }
      }
    }
  }

  // The resource servers were rebuilt from the P2P catalog, so their environments are always known ones.
  await Promise.all(
    Object.entries(p2pScopes).flatMap(([environment, scopes]) =>
      (keycloakEnvironmentsFor(environment) || []).map((env) =>
        keycloakSyncScopes(env, 'standard', Array.from(scopes)),
      ),
    ),
  );
};

const keycloakSyncScopes = async (environment: string, realmName: string, scopes: string[]) => {
  const existingScopes = await getClientScopes({ environment, realmName });
  const existingScopeNames = new Set(existingScopes.map((scope) => scope.name));
  const { kcAdminClient } = await getAdminClient({ serviceType: 'gold', environment });
  const kongClient = await kcAdminClient.clients.find({
    realm: realmName,
    clientId: tokenExchangerClientId,
  });

  await Promise.all(
    scopes.map(async (scopeName) => {
      let scopeId = null;
      if (!existingScopeNames.has(scopeName)) {
        const scope = await kcAdminClient.clientScopes.create({
          realm: realmName,
          name: scopeName,
          protocol: 'openid-connect',
        });
        scopeId = scope.id!;
      } else {
        scopeId = existingScopes.find((scope) => scope.name === scopeName)?.id || null;
      }

      if (kongClient && kongClient.length > 0 && scopeId) {
        await kcAdminClient.clients.addOptionalClientScope({
          id: kongClient[0].id!,
          realm: realmName,
          clientScopeId: scopeId,
        });
      }
    }),
  );
};

/**
 * Checks the shape of an P2P callback before anything is changed. The callback carries the integration's full
 * approved access, so a missing list or an environment this deployment doesn't know would otherwise be read as
 * access being revoked: both are refused instead.
 */
const assertValidCallback = (data: P2PAccessRequest) => {
  const resourceServers: unknown = data?.resourceServers;
  if (!Array.isArray(resourceServers)) {
    throw new createHttpError.BadRequest('Invalid P2P callback: resourceServers must be an array');
  }

  const invalid: string[] = [];
  resourceServers.forEach((rs, index) => {
    const path = `resourceServers[${index}]`;
    if (!rs || typeof rs !== 'object') {
      invalid.push(path);
      return;
    }
    if (!keycloakEnvironmentsFor(rs.environment)) invalid.push(`${path}.environment`);
    if (rs.services !== undefined && rs.services !== null && !Array.isArray(rs.services)) {
      invalid.push(`${path}.services`);
      return;
    }
    (rs.services || []).forEach((service: any, serviceIndex: number) => {
      if (service?.scopes !== undefined && service?.scopes !== null && !Array.isArray(service.scopes)) {
        invalid.push(`${path}.services[${serviceIndex}].scopes`);
      }
    });
  });

  if (invalid.length > 0) {
    throw new createHttpError.BadRequest(`Invalid P2P callback: ${invalid.join(', ')}`);
  }
};

/** The approved scope labels in a callback, by Keycloak environment. Empty when P2P approved nothing. */
const approvedScopesByEnvironment = (resourceServers: P2PResourceServer[]) => {
  const scopesByEnvironment = new Map<string, Set<string>>();
  for (const rs of resourceServers) {
    const labels = (rs.services || []).flatMap((service) => (service?.scopes || []).map(getScopeLabel));
    if (labels.length === 0) continue;
    for (const environment of keycloakEnvironmentsFor(rs.environment)!) {
      const scopes = scopesByEnvironment.get(environment) || new Set<string>();
      labels.forEach((label) => scopes.add(label));
      scopesByEnvironment.set(environment, scopes);
    }
  }
  return scopesByEnvironment;
};

const KEYCLOAK_ENVIRONMENTS = ['dev', 'test', 'prod'];

export const processP2pWorkflowUpdates = async (requestId: number, data: P2PAccessRequest) => {
  assertValidCallback(data);
  const scopesByEnvironment = approvedScopesByEnvironment(data.resourceServers);
  // A callback approving nothing is P2P confirming that it revoked all of the integration's access, after P2P was
  // turned off on it or it was deleted. That access is removed whatever the integration's state, since it may
  // arrive while the change is still being applied; only granting access needs a live integration with P2P on.
  const revokesAll = scopesByEnvironment.size === 0;

  const integrationData = await getIntegrationById(requestId, [
    'id',
    'environments',
    'clientId',
    'p2pEnabled',
    'status',
  ]);

  if (!integrationData) {
    // A deleted integration's Keycloak client is removed with it, so there is no access left to take away.
    if (revokesAll && (await isArchivedIntegration(requestId))) {
      log.info({ requestId }, 'P2P revoked the access of a deleted integration, nothing to remove');
      return;
    }
    throw new Error(`Integration with ID ${requestId} not found`);
  }

  if (!revokesAll && !integrationData.p2pEnabled) {
    throw new Error(`P2P is not enabled for integration with ID ${requestId}`);
  }

  if (!revokesAll && integrationData.status !== 'applied') {
    throw new Error(`Integration with ID ${requestId} is not in applied state`);
  }

  // Runs as the `p2p-callback` system actor, set by the route.
  await audit.runAuditedOperation(
    {
      action: 'p2p-access-request-update',
      requestId,
      details: { resourceServers: data.resourceServers },
    },
    async () => {
      // A callback carries the integration's full approved access, so every Keycloak environment is reconciled to
      // it: one the callback has no scopes for loses all of its P2P scopes.
      // The catalog is the same for every Keycloak environment, so it is fetched once per callback.
      const allP2pScopes = await listP2pScopeLabels();
      await Promise.all(
        KEYCLOAK_ENVIRONMENTS.map((environment) =>
          manageKeycloakScopes(
            integrationData.clientId,
            environment,
            Array.from(scopesByEnvironment.get(environment) || []),
            allP2pScopes,
          ),
        ),
      );
    },
  );
};

/** Every scope label the P2P catalog offers, across both P2P environments. */
const listP2pScopeLabels = async (): Promise<string[]> =>
  Array.from(
    new Set(
      (await listP2pResourceServers()).flatMap((rs) =>
        (rs.services || []).flatMap((service) => (service.scopes || []).map((scope) => getScopeLabel(scope))),
      ),
    ),
  );

/** `allP2pScopes` is every scope the P2P catalog offers; only those are ever removed from the client. */
export const manageKeycloakScopes = async (
  clientId: string,
  environment: string,
  scopes: string[],
  allP2pScopes: string[],
) => {
  const { kcAdminClient } = await getAdminClient({ serviceType: 'gold', environment });
  const result = await kcAdminClient.clients.find({ realm: 'standard', clientId });

  if (!result || result.length === 0) {
    log.info({ clientId, environment }, 'client not found in Keycloak, skipping scope management');
    return;
  }

  const client: ClientRepresentation = result[0];

  const [optionalScopeIds, defaultScopes] = await Promise.all([
    listOptionalClientScopeIds(kcAdminClient, client.id!),
    kcAdminClient.clients.listDefaultClientScopes({ realm: 'standard', id: client.id! }),
  ]);
  const defaultScopeNames = new Set(defaultScopes.map((scope) => scope.name));

  const allKeycloakScopes = await kcAdminClient.clientScopes.find({ realm: 'standard' });

  // Only optional scopes that P2P knows about are reconciled; any other client scope is not ours to remove.
  const scopesToRemove = allP2pScopes.filter((scope) => !scopes.includes(scope));
  await removeOptionalClientScopes(kcAdminClient, client.id!, optionalScopeIds, scopesToRemove);

  // A scope already on the client, as optional or default, is not added again.
  const scopesToAdd = scopes.filter((scope) => !optionalScopeIds.has(scope) && !defaultScopeNames.has(scope));

  await Promise.all(
    scopesToAdd.map((scope) =>
      kcAdminClient.clients.addOptionalClientScope({
        id: client.id!,
        realm: 'standard',
        clientScopeId: allKeycloakScopes.find((s) => s.name === scope)?.id!,
      }),
    ),
  );

  const kongClient = await kcAdminClient.clients.find({
    realm: 'standard',
    clientId: tokenExchangerClientId,
  });

  if (kongClient && kongClient.length > 0) {
    const clientScope = allKeycloakScopes.find((s) => s.name === client.clientId);
    if (clientScope) {
      const mapperExists = await kcAdminClient.clientScopes.findProtocolMapperByName({
        realm: 'standard',
        name: 'p2p_rg_pzgw_aud',
        id: clientScope.id!,
      });

      if (!mapperExists) {
        await kcAdminClient.clientScopes.addProtocolMapper(
          {
            realm: 'standard',
            id: clientScope.id!,
          },
          {
            name: 'p2p_rg_pzgw_aud',
            protocol: 'openid-connect',
            protocolMapper: 'oidc-audience-mapper',
            config: {
              'included.client.audience': tokenExchangerClientId,
              'id.token.claim': 'false',
              'lightweight.claim': 'false',
              'access.token.claim': 'true',
              'introspection.token.claim': 'true',
              'userinfo.token.claim': 'false',
            },
          },
        );
      }
    }
  }
};

export const getP2pSubsystemStatus = async (requestId: number) => {
  try {
    return await p2pRequest<any>(`/integrations/${requestId}`, { operation: 'get-subsystem-status' });
  } catch (error) {
    log.error({ err: error, requestId }, 'Error fetching P2P status');
    if (isP2pUnavailableError(error)) throw error;
    throw new Error('Failed to fetch P2P status');
  }
};
