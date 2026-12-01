import { Tabs } from '@bcgov-sso/common-react-components';
import FieldTemplate from './FieldTemplate';
import { FieldTemplateProps } from '@rjsf/utils/lib/types';
import styled from 'styled-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FORM_TOP_SPACING } from 'styles/theme';
import {
  P2PAllowedAccessForClient,
  P2PAccessRequest,
  P2PResourceServer,
  P2PService,
  P2PServiceScope,
} from '@app/shared/interfaces';
import P2PServicesSelector, { ScopeReference } from '@app/components/P2PServicesSelector';
import { P2P_ENVIRONMENTS } from '@app/utils/constants';

const TabWrapper = styled.div<{ short?: boolean }>`
  padding-top: ${FORM_TOP_SPACING};
  ${(props) => (props.short ? 'max-width: 800px;' : '')}
`;

const AccessStatus = styled.p`
  padding-top: ${FORM_TOP_SPACING};
  max-width: 850px;
`;

export type EnvironmentKey = 'non-production' | 'production';
export type SelectedScopesByTab = Record<EnvironmentKey, Set<string>>;

type ClientScopeState = {
  approvedScopeIds: SelectedScopesByTab;
  pendingScopeIds: SelectedScopesByTab;
};

type P2pServicesPayload = {
  resourceServers: P2PResourceServer[];
};

/**
 * Whether the current P2P access of the integration has loaded. Until it has, the selection may lack approved scopes,
 * and submitting it would revoke them, so the selection can be neither edited nor submitted.
 */
export type P2pAccessState = 'loading' | 'ready' | 'failed';

export const P2P_ACCESS_LOADING_MESSAGE = 'Loading the current P2P access of this integration…';
export const P2P_ACCESS_FAILED_MESSAGE =
  'The current P2P access of this integration could not be loaded, so the P2P services cannot be changed. Please reload the page.';

/** Safely converts nullable values to arrays to avoid repeated null checks. */
function asArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

const ENVIRONMENT_VALUES =
  process.env.NEXT_PUBLIC_APP_ENV === 'production' ? P2P_ENVIRONMENTS['production'] : P2P_ENVIRONMENTS['sandbox'];

/** Normalizes raw P2P environment values into one of the supported tab keys. */
export function normalizeEnvironment(environment: string | undefined | null): EnvironmentKey {
  const normalized = String(environment || '')
    .trim()
    .toLowerCase();
  return normalized === ENVIRONMENT_VALUES.production ? 'production' : 'non-production';
}

export function getResourceServersForEnvironment(
  p2pServices: P2PResourceServer[],
  environment: EnvironmentKey,
): P2PResourceServer[] {
  return asArray(p2pServices).filter(
    (resourceServer) => normalizeEnvironment(resourceServer?.environment) === environment,
  );
}

/** Separator that cannot occur in scope labels, so scope ids stay parseable. */
const SCOPE_ID_SEPARATOR = '###';

/** Creates a stable synthetic id for an individual scope. */
export function getScopeId(resourceServerKey: string, serviceKey: string, versionKey: string, scopeKey: string) {
  return [resourceServerKey, serviceKey, versionKey, scopeKey].join(SCOPE_ID_SEPARATOR);
}

/** Strips the resource server/service/version prefix back to the raw scope label. */
function getScopeLabelFromScopeId(scopeId: string): string {
  const segments = scopeId.split(SCOPE_ID_SEPARATOR);
  return segments[segments.length - 1];
}

/** Builds a normalized matcher key used for approved/pending matching. */
function getScopeMatcherKey(resourceServerKey: string, apiKey: string, versionKey: string, scopeKey: string) {
  return [resourceServerKey, apiKey, versionKey, scopeKey].join(SCOPE_ID_SEPARATOR).toLowerCase();
}

/** Returns a stable service key even when fields are partially populated. */
function getServiceKey(service: P2PService): string {
  return service.name || 'unknown-service';
}

/** Returns a stable resource server key even when fields are partially populated. */
function getResourceServerKey(resourceServer: P2PResourceServer): string {
  return resourceServer.id || resourceServer.name || resourceServer.organization || 'unknown-resource-server';
}

/** Extracts the scope label from both string and object-based scope formats. */
function getScopeLabel(scope: P2PServiceScope | string): string {
  return typeof scope === 'string' ? scope : scope.label;
}

/** Normalizes service scopes into a single iterable type. */
function getServiceScopes(service: P2PService): Array<P2PServiceScope | string> {
  return asArray<P2PServiceScope | string>(service?.scopes as Array<P2PServiceScope | string> | undefined | null);
}

/** Builds a lookup map used by the selected-scope panel for quick label resolution. */
function getScopeReferences(data: P2PResourceServer[] = []) {
  if (!Array.isArray(data)) return {};
  const references: Record<string, ScopeReference> = {};

  data.forEach((resourceServer) => {
    const resourceServerKey = getResourceServerKey(resourceServer);
    asArray(resourceServer?.services).forEach((service) => {
      const serviceKey = getServiceKey(service);
      getServiceScopes(service).forEach((scope) => {
        const scopeLabel = getScopeLabel(scope);
        const scopeId = getScopeId(resourceServerKey, serviceKey, service.version, scopeLabel);
        references[scopeId] = {
          id: scopeId,
          label: scopeLabel,
        };
      });
    });
  });

  return references;
}

/**
 * Computes which scopes should be preselected and/or locked based on approved
 * and pending access returned for the client.
 */
export function getClientScopeState(
  approved: P2PAllowedAccessForClient | null,
  pending: P2PAllowedAccessForClient | null,
  p2pServices: P2PResourceServer[] = [],
): ClientScopeState {
  const approvedScopeIds: SelectedScopesByTab = { 'non-production': new Set<string>(), production: new Set<string>() };
  const pendingScopeIds: SelectedScopesByTab = { 'non-production': new Set<string>(), production: new Set<string>() };

  if (!Array.isArray(p2pServices)) return { approvedScopeIds, pendingScopeIds };

  // Matcher keys are grouped by environment and include the resource server, service and version, so allowed access
  // never leaks into a different organization, service, version or tab that happens to share a scope label.
  const collectKeysByEnvironment = (allowed: P2PAllowedAccessForClient | null) => {
    const matcherKeys: Record<EnvironmentKey, Set<string>> = {
      'non-production': new Set<string>(),
      production: new Set<string>(),
    };

    asArray(allowed?.resourceServers).forEach((resourceServer) => {
      const environment = normalizeEnvironment(resourceServer?.environment);
      const resourceServerKey = getResourceServerKey(resourceServer);
      asArray(resourceServer?.services).forEach((service) => {
        const serviceKey = getServiceKey(service);
        getServiceScopes(service).forEach((scope) => {
          matcherKeys[environment].add(
            getScopeMatcherKey(resourceServerKey, serviceKey, service.version, getScopeLabel(scope)),
          );
        });
      });
    });

    return matcherKeys;
  };

  const approvedKeys = collectKeysByEnvironment(approved);
  const pendingKeys = collectKeysByEnvironment(pending);

  asArray(p2pServices).forEach((resourceServer) => {
    const resourceServerKey = getResourceServerKey(resourceServer);
    const environment = normalizeEnvironment(resourceServer?.environment);

    asArray(resourceServer?.services).forEach((service) => {
      const serviceKey = getServiceKey(service);
      getServiceScopes(service).forEach((scope) => {
        const scopeLabel = getScopeLabel(scope);
        const scopeId = getScopeId(resourceServerKey, serviceKey, service.version, scopeLabel);
        const matcherKey = getScopeMatcherKey(resourceServerKey, serviceKey, service.version, scopeLabel);

        if (pendingKeys[environment].has(matcherKey)) pendingScopeIds[environment].add(scopeId);
        if (approvedKeys[environment].has(matcherKey)) approvedScopeIds[environment].add(scopeId);
      });
    });
  });

  return { approvedScopeIds, pendingScopeIds };
}

/**
 * Returns only the selected portions of resource servers for a target
 * environment, preserving the same shape expected by the backend.
 */
function getSelectedResourceServers(
  selectedScopeIds: Set<string>,
  p2pServices: P2PResourceServer[],
  environment: EnvironmentKey,
): P2PResourceServer[] {
  const selectedResourceServers: P2PResourceServer[] = [];

  getResourceServersForEnvironment(p2pServices, environment).forEach((resourceServer) => {
    const resourceServerKey = getResourceServerKey(resourceServer);

    const selectedServices = asArray(resourceServer.services)
      .map((service) => {
        const serviceKey = getServiceKey(service);

        const selectedScopes = getServiceScopes(service)
          .map((scope) => getScopeId(resourceServerKey, serviceKey, service.version, getScopeLabel(scope)))
          .filter((scopeId) => selectedScopeIds.has(scopeId))
          .map(getScopeLabelFromScopeId);

        if (selectedScopes.length === 0) return null;

        return {
          name: service.name,
          version: service.version,
          scopes: selectedScopes,
        } as P2PService;
      })
      .filter((service): service is P2PService => !!service);

    if (selectedServices.length === 0) return;

    selectedResourceServers.push({
      id: resourceServer.id,
      name: resourceServer.name,
      organization: resourceServer.organization,
      description: resourceServer.description,
      services: selectedServices,
      environment: resourceServer.environment,
    });
  });

  return selectedResourceServers;
}

/** Combines selected scope state from both tabs into a flat resource-server list payload. */
export function buildP2pRequestPayloadFromSelectedScopes(
  selectedScopesByTab: SelectedScopesByTab,
  p2pServices: P2PResourceServer[],
): P2PAccessRequest['resourceServers'] {
  const nonProductionResourceServers = getSelectedResourceServers(
    selectedScopesByTab['non-production'] ?? new Set<string>(),
    p2pServices,
    'non-production',
  );
  const productionResourceServers = getSelectedResourceServers(
    selectedScopesByTab.production ?? new Set<string>(),
    p2pServices,
    'production',
  );

  return [...nonProductionResourceServers, ...productionResourceServers];
}

/** Flattens resource-server scopes to synthetic ids for state restoration. */
function getSelectedScopeIdsFromResourceServers(resourceServers: P2PResourceServer[] | undefined): string[] {
  const scopeIds: string[] = [];

  asArray(resourceServers).forEach((resourceServer) => {
    const resourceServerKey = getResourceServerKey(resourceServer);
    asArray(resourceServer.services).forEach((service) => {
      const serviceKey = getServiceKey(service);
      getServiceScopes(service).forEach((scope) => {
        const scopeLabel = getScopeLabel(scope);
        scopeIds.push(getScopeId(resourceServerKey, serviceKey, service.version, scopeLabel));
      });
    });
  });

  return scopeIds;
}

/** Creates a tab-state object with each tab's required scopes preloaded. */
function createTabSelection(
  requiredScopeIds: SelectedScopesByTab,
  seed?: Partial<SelectedScopesByTab>,
): SelectedScopesByTab {
  return {
    'non-production': new Set<string>([
      ...Array.from(requiredScopeIds['non-production'] ?? new Set<string>()),
      ...Array.from(seed?.['non-production'] ?? new Set<string>()),
    ]),
    production: new Set<string>([
      ...Array.from(requiredScopeIds.production ?? new Set<string>()),
      ...Array.from(seed?.production ?? new Set<string>()),
    ]),
  };
}

export function restoreSelectedScopesByTab(
  serialized: unknown,
  requiredScopeIds: SelectedScopesByTab,
  defaultScopeIds: SelectedScopesByTab,
): SelectedScopesByTab {
  const fallback = createTabSelection(requiredScopeIds, {
    'non-production': new Set<string>(defaultScopeIds['non-production']),
    production: new Set<string>(defaultScopeIds.production),
  });

  if (!serialized || typeof serialized !== 'object') return fallback;

  const parsed = serialized as Record<string, unknown>;

  // Current format: { integrationId, resourceServers }
  if (Array.isArray(parsed.resourceServers)) {
    const selectedByTab: SelectedScopesByTab = {
      'non-production': new Set<string>(),
      production: new Set<string>(),
    };

    asArray(parsed.resourceServers as P2PResourceServer[]).forEach((resourceServer) => {
      const environment = normalizeEnvironment(resourceServer?.environment);
      const scopeIds = getSelectedScopeIdsFromResourceServers([resourceServer]);
      scopeIds.forEach((scopeId) => selectedByTab[environment].add(scopeId));
    });

    return createTabSelection(requiredScopeIds, selectedByTab);
  }

  // Current format: p2pServices is an array of selected resource servers.
  if (Array.isArray(serialized)) {
    const selectedFromSaved = serialized as P2PResourceServer[];
    const selectedByTab: SelectedScopesByTab = {
      'non-production': new Set<string>(),
      production: new Set<string>(),
    };

    asArray(selectedFromSaved).forEach((resourceServer) => {
      const environment = normalizeEnvironment(resourceServer?.environment);
      const selectedSet = selectedByTab[environment];
      const resourceServerKey = getResourceServerKey(resourceServer);

      asArray(resourceServer?.services).forEach((service) => {
        const serviceKey = getServiceKey(service);
        getServiceScopes(service).forEach((scope) => {
          selectedSet.add(getScopeId(resourceServerKey, serviceKey, service.version, getScopeLabel(scope)));
        });
      });
    });

    return createTabSelection(requiredScopeIds, selectedByTab);
  }

  // Backward compatibility: prior payload stored selected ids directly.
  if (Array.isArray(parsed['non-production']) || Array.isArray(parsed.production)) {
    return createTabSelection(requiredScopeIds, {
      'non-production': new Set<string>(asArray(parsed['non-production'] as string[])),
      production: new Set<string>(asArray(parsed.production as string[])),
    });
  }

  const nonProductionRequest = parsed['non-production'] as P2PAccessRequest | undefined;
  const productionRequest = parsed.production as P2PAccessRequest | undefined;

  return createTabSelection(requiredScopeIds, {
    'non-production': new Set<string>(getSelectedScopeIdsFromResourceServers(nonProductionRequest?.resourceServers)),
    production: new Set<string>(getSelectedScopeIdsFromResourceServers(productionRequest?.resourceServers)),
  });
}

/** Returns `current` itself when it already holds every added scope, otherwise a new set with them added. */
function withScopes(current: Set<string> | undefined, ...additions: Set<string>[]): Set<string> {
  const base = current ?? new Set<string>();
  const missing = additions.flatMap((scopes) => Array.from(scopes)).filter((scopeId) => !base.has(scopeId));
  return missing.length === 0 && current ? current : new Set<string>([...Array.from(base), ...missing]);
}

const tabItems = (
  p2pServices: P2PResourceServer[],
  scopeReferences: Record<string, ScopeReference>,
  pendingScopeIds: SelectedScopesByTab,
  selectedScopesByTab: SelectedScopesByTab,
  onToggleScope: (tabKey: EnvironmentKey, scopeId: string) => void,
  onToggleVersion: (tabKey: EnvironmentKey, scopeIds: string[]) => void,
  onClearTabScopes: (tabKey: EnvironmentKey) => void,
) => [
  {
    key: 'non-production',
    label: `Non-Production (${selectedScopesByTab['non-production']?.size ?? 0})`,
    children: (
      <TabWrapper>
        <P2PServicesSelector
          scopeReferences={scopeReferences}
          pendingScopeIds={pendingScopeIds['non-production']}
          selectedScopes={selectedScopesByTab['non-production'] ?? new Set<string>()}
          data={getResourceServersForEnvironment(p2pServices, 'non-production')}
          onToggleScope={(scopeId) => onToggleScope('non-production', scopeId)}
          onToggleVersion={(scopeIds) => onToggleVersion('non-production', scopeIds)}
          onRemoveAllScopes={() => onClearTabScopes('non-production')}
        />
      </TabWrapper>
    ),
  },
  {
    key: 'production',
    label: `Production (${selectedScopesByTab.production?.size ?? 0})`,
    children: (
      <TabWrapper>
        <P2PServicesSelector
          scopeReferences={scopeReferences}
          pendingScopeIds={pendingScopeIds.production}
          selectedScopes={selectedScopesByTab.production ?? new Set<string>()}
          data={getResourceServersForEnvironment(p2pServices, 'production')}
          onToggleScope={(scopeId) => onToggleScope('production', scopeId)}
          onToggleVersion={(scopeIds) => onToggleVersion('production', scopeIds)}
          onRemoveAllScopes={() => onClearTabScopes('production')}
        />
      </TabWrapper>
    ),
  },
];

export default function FieldP2pServices(props: Readonly<FieldTemplateProps>) {
  const { formContext, onChange } = props;
  const { p2pResourceServers, p2pServicesApprovedForClient, p2pServicesPendingForClient, p2pAccessState, formData } =
    formContext || {};
  const accessReady = (p2pAccessState ?? 'ready') === 'ready';
  const normalizedP2pServices = useMemo<P2PResourceServer[]>(
    () => asArray<P2PResourceServer>(p2pResourceServers),
    [p2pResourceServers],
  );
  const normalizedApprovedClientP2pServices = useMemo(
    () =>
      p2pServicesApprovedForClient && typeof p2pServicesApprovedForClient === 'object'
        ? (p2pServicesApprovedForClient as P2PAllowedAccessForClient)
        : null,
    [p2pServicesApprovedForClient],
  );
  const normalizedPendingClientP2pServices = useMemo(
    () =>
      p2pServicesPendingForClient && typeof p2pServicesPendingForClient === 'object'
        ? (p2pServicesPendingForClient as P2PAllowedAccessForClient)
        : null,
    [p2pServicesPendingForClient],
  );
  const scopeReferences = useMemo(() => getScopeReferences(normalizedP2pServices), [normalizedP2pServices]);
  const { approvedScopeIds, pendingScopeIds } = useMemo(
    () =>
      getClientScopeState(
        normalizedApprovedClientP2pServices,
        normalizedPendingClientP2pServices,
        normalizedP2pServices,
      ),
    [normalizedApprovedClientP2pServices, normalizedPendingClientP2pServices, normalizedP2pServices],
  );
  const defaultSelectedScopeIds = useMemo<SelectedScopesByTab>(
    () => ({
      'non-production': new Set<string>([
        ...Array.from(approvedScopeIds['non-production']),
        ...Array.from(pendingScopeIds['non-production']),
      ]),
      production: new Set<string>([
        ...Array.from(approvedScopeIds.production),
        ...Array.from(pendingScopeIds.production),
      ]),
    }),
    [approvedScopeIds, pendingScopeIds],
  );
  const requiredSelectedScopeIds = useMemo<SelectedScopesByTab>(
    () => ({
      'non-production': new Set<string>(pendingScopeIds['non-production']),
      production: new Set<string>(pendingScopeIds.production),
    }),
    [pendingScopeIds],
  );
  const persistedSelectedScopesByTab = useMemo(
    () => restoreSelectedScopesByTab(formData?.p2pServices, requiredSelectedScopeIds, defaultSelectedScopeIds),
    [formData?.p2pServices, requiredSelectedScopeIds, defaultSelectedScopeIds],
  );
  const [activeTab, setActiveTab] = useState<EnvironmentKey>('non-production');

  const [selectedScopesByTab, setSelectedScopesByTab] = useState<SelectedScopesByTab>(() => ({
    'non-production': new Set(persistedSelectedScopesByTab['non-production']),
    production: new Set(persistedSelectedScopesByTab.production),
  }));

  useEffect(() => {
    // Keeps the same state when nothing new arrives, so writing the selection back cannot feed this effect.
    setSelectedScopesByTab((previous) => {
      const nonProduction = withScopes(
        previous['non-production'],
        persistedSelectedScopesByTab['non-production'],
        requiredSelectedScopeIds['non-production'],
      );
      const production = withScopes(
        previous.production,
        persistedSelectedScopesByTab.production,
        requiredSelectedScopeIds.production,
      );
      if (nonProduction === previous['non-production'] && production === previous.production) return previous;
      return { 'non-production': nonProduction, production };
    });
  }, [persistedSelectedScopesByTab, requiredSelectedScopeIds]);

  // Only user changes are written back. Opening the stage must not rewrite or autosave the saved selection, and
  // nothing is written before the catalog loads, since the payload keeps only the scopes the catalog offers.
  const hasUserChangesRef = useRef(false);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  const onToggleScope = (tabKey: EnvironmentKey, scopeId: string) => {
    hasUserChangesRef.current = true;
    setSelectedScopesByTab((previous) => {
      if (pendingScopeIds[tabKey].has(scopeId)) return previous;
      const currentSet = previous[tabKey] ?? new Set<string>();
      const nextSet = new Set(currentSet);

      if (nextSet.has(scopeId)) nextSet.delete(scopeId);
      else nextSet.add(scopeId);

      return {
        ...previous,
        [tabKey]: nextSet,
      };
    });
  };

  const onToggleVersion = (tabKey: EnvironmentKey, scopeIds: string[]) => {
    hasUserChangesRef.current = true;
    setSelectedScopesByTab((previous) => {
      const currentSet = previous[tabKey] ?? new Set<string>();
      const nextSet = new Set(currentSet);
      const toggleableScopeIds = scopeIds.filter((scopeId) => !pendingScopeIds[tabKey].has(scopeId));
      const shouldSelectAll = toggleableScopeIds.some((scopeId) => !nextSet.has(scopeId));

      toggleableScopeIds.forEach((scopeId) => {
        if (shouldSelectAll) nextSet.add(scopeId);
        else nextSet.delete(scopeId);
      });

      return {
        ...previous,
        [tabKey]: nextSet,
      };
    });
  };

  const onClearTabScopes = (tabKey: EnvironmentKey) => {
    hasUserChangesRef.current = true;
    setSelectedScopesByTab((previous) => ({
      ...previous,
      [tabKey]: new Set<string>(pendingScopeIds[tabKey]),
    }));
  };

  useEffect(() => {
    if (!accessReady || !hasUserChangesRef.current || normalizedP2pServices.length === 0) return;

    const p2pServicesPayload: P2pServicesPayload = {
      resourceServers: buildP2pRequestPayloadFromSelectedScopes(selectedScopesByTab, normalizedP2pServices),
    };
    onChangeRef.current?.(p2pServicesPayload);
  }, [accessReady, selectedScopesByTab, normalizedP2pServices]);

  const top = !accessReady ? (
    <AccessStatus role={p2pAccessState === 'failed' ? 'alert' : 'status'} data-testid="p2p-access-status">
      {p2pAccessState === 'failed' ? P2P_ACCESS_FAILED_MESSAGE : P2P_ACCESS_LOADING_MESSAGE}
    </AccessStatus>
  ) : (
    <Tabs
      activeKey={activeTab}
      onChange={(key) => setActiveTab(key as EnvironmentKey)}
      items={tabItems(
        normalizedP2pServices,
        scopeReferences,
        pendingScopeIds,
        selectedScopesByTab,
        onToggleScope,
        onToggleVersion,
        onClearTabScopes,
      )}
      tabBarGutter={30}
      style={{ maxWidth: '850px' }}
    />
  );

  return <FieldTemplate {...props} top={top} />;
}
