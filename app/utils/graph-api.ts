import {
  CYPRESS_MOCKED_IDIR_LOOKUP,
  ENTRA_GRAPH_API_APPLICATION_ID,
  KC_ENTRA_IDP_REALM,
  MS_GRAPH_API_VERSION,
  MS_GRAPH_URL,
} from './constants';
import createHttpError from 'http-errors';
import axios, { AxiosRequestConfig, AxiosResponse, Method, ResponseType } from 'axios';
import { createAzureIdirUser } from '@app/keycloak/users';
import { MsGraphUserValue, MsGraphUserResponse, IntegrationData } from '@app/shared/interfaces';
import { IConfidentialClientApplication, ConfidentialClientApplication } from '@azure/msal-node';
import {
  Application,
  AppRoleAssignment,
  ClaimsMappingPolicy,
  KeyCredential,
  ServicePrincipal,
} from '@microsoft/microsoft-graph-types';
import { getHomePageUrlByEnvironment, getKeycloakBaseUrlByEnvironment } from './helpers';
import { randomInt } from 'node:crypto';
import { computeThumbprint, buildKeyCredential, getApplicationNotes } from './entra-helpers';

import { logger } from '@app/utils/logger';

const log = logger.child({ module: 'graph-api' });

const ENTRA_CUSTOM_CLAIM_MAPPING_POLICY_ID = process.env.ENTRA_CUSTOM_CLAIM_MAPPING_POLICY_ID || '';
const ENTRA_SYNCED_IDIR_USERS_GROUP_ID = process.env.ENTRA_SYNCED_IDIR_USERS_GROUP_ID || '';
const ENTRA_DEFAULT_APP_ROLE_ID = process.env.ENTRA_DEFAULT_APP_ROLE_ID || '00000000-0000-0000-0000-000000000000';

const GRAPH_API_MAX_RETRIES = 5;
const GRAPH_API_RETRY_INTERVAL_MS = 1500;
const GRAPH_API_MAX_RETRY_DELAY_MS = 60_000;
const GRAPH_API_TIMEOUT_MS = 30_000;
// Transient failures that are safe to retry for idempotent methods.
const RETRYABLE_STATUS_CODES = new Set([403, 404, 408, 425, 429, 500, 502, 503, 504]);
// Server explicitly signalled it did not process the request, so retrying non-idempotent methods (POST) is safe.
const POST_RETRYABLE_STATUS_CODES = new Set([403, 404, 408, 425, 429, 503]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']);

export type GraphApiRequestOptions = {
  method?: Method;
  data?: unknown;
  params?: AxiosRequestConfig['params'];
  headers?: Record<string, string>;
  responseType?: ResponseType;
  signal?: AbortSignal;
};

interface PollOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

function getRetryDelayMs(response: AxiosResponse | undefined, retryNumber: number): number {
  const retryAfter = response?.headers['retry-after'];

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, GRAPH_API_MAX_RETRY_DELAY_MS);
    }

    const retryDate = Date.parse(retryAfter);

    if (!Number.isNaN(retryDate)) {
      return Math.min(Math.max(retryDate - Date.now(), GRAPH_API_RETRY_INTERVAL_MS), GRAPH_API_MAX_RETRY_DELAY_MS);
    }
  }

  // Equal jitter to avoid retry storms.
  const cap = Math.min(GRAPH_API_RETRY_INTERVAL_MS * 2 ** retryNumber, GRAPH_API_MAX_RETRY_DELAY_MS);
  return randomInt(cap / 2, cap);
}

const getGraphErrorDetails = (error: unknown) => {
  if (!error || typeof error !== 'object' || !('response' in error)) return {};

  const response = (error as { response?: AxiosResponse }).response;
  const graphError = response?.data as {
    error?: {
      code?: unknown;
      message?: unknown;
    };
  };

  return {
    status: response?.status,
    code: typeof graphError?.error?.code === 'string' ? graphError.error.code : undefined,
    message: typeof graphError?.error?.message === 'string' ? graphError.error.message : undefined,
  };
};

const describeGraphError = (error: unknown) => {
  const { status, code } = getGraphErrorDetails(error);
  return [status ? `status ${status}` : undefined, code].filter(Boolean).join(', ');
};

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function getGraphRequestUrl(endpoint: string): URL {
  const graphBaseUrl = new URL(MS_GRAPH_URL);
  const queryStart = endpoint.indexOf('?');
  let endpointWithEncodedQueryHashes = endpoint;

  if (queryStart !== -1) {
    let inODataString = false;
    let query = '';

    for (let i = queryStart; i < endpoint.length; i += 1) {
      const character = endpoint[i];

      if (character === "'" && inODataString && endpoint[i + 1] === "'") {
        query += "''";
        i += 1;
        continue;
      }

      if (character === "'") {
        inODataString = !inODataString;
      }

      query += character === '#' && inODataString ? '%23' : character;
    }

    endpointWithEncodedQueryHashes = `${endpoint.slice(0, queryStart)}${query}`;
  }

  let requestUrl: URL;

  try {
    requestUrl = new URL(endpointWithEncodedQueryHashes, graphBaseUrl);
  } catch {
    throw new createHttpError.BadRequest('Invalid Graph API endpoint');
  }

  if (
    requestUrl.origin !== graphBaseUrl.origin ||
    !/^\/(v1\.0|beta)(\/|$)/.test(requestUrl.pathname) ||
    requestUrl.username ||
    requestUrl.password ||
    requestUrl.hash
  ) {
    throw new createHttpError.BadRequest('Invalid Graph API endpoint');
  }

  return requestUrl;
}

/**
 * Call a Microsoft Graph v1.0 or beta endpoint using application credentials.
 */
export async function callAzureGraphApi<T = any>(endpoint: string, options: GraphApiRequestOptions = {}): Promise<T> {
  const requestUrl = getGraphRequestUrl(endpoint);
  const restrictedHeader = Object.keys(options.headers ?? {}).find((header) =>
    ['authorization', 'proxy-authorization', 'host', 'cookie'].includes(header.toLowerCase()),
  );

  if (restrictedHeader) {
    throw new createHttpError.BadRequest(`Graph API header is not allowed: ${restrictedHeader}`);
  }

  const method = ((options.method ?? 'GET') as string).toUpperCase() as Method;
  const isIdempotent = IDEMPOTENT_METHODS.has(method);
  let tokenRefreshedOn401 = false;

  for (let retryNumber = 0; ; retryNumber += 1) {
    const accessToken = await getAzureAccessToken();

    const requestConfig: AxiosRequestConfig = {
      method,
      url: requestUrl.toString(),
      data: options.data,
      params: options.params,
      responseType: options.responseType,
      signal: options.signal,
      timeout: GRAPH_API_TIMEOUT_MS,
      maxRedirects: 0,
      headers: {
        ConsistencyLevel: 'eventual',
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...options.headers,
        Authorization: `Bearer ${accessToken}`,
      },
    };

    try {
      const response = await axios.request<T>(requestConfig);
      return response.data;
    } catch (error) {
      if (!axios.isAxiosError(error) || error.code === 'ERR_CANCELED') {
        throw error;
      }

      const status = error.response?.status;

      // On 401, invalidate the cached token once and immediately retry with a fresh one.
      if (status === 401 && !tokenRefreshedOn401) {
        tokenRefreshedOn401 = true;
        invalidateAzureAccessToken();
        continue;
      }

      if (retryNumber >= GRAPH_API_MAX_RETRIES) {
        throw error;
      }

      // Non-idempotent methods only retry on statuses that guarantee the request wasn't processed.
      const retryableForMethod = isIdempotent
        ? status === undefined || RETRYABLE_STATUS_CODES.has(status)
        : status !== undefined && POST_RETRYABLE_STATUS_CODES.has(status);

      if (!retryableForMethod) {
        throw error;
      }

      await sleepWithAbort(getRetryDelayMs(error.response, retryNumber), options.signal);
    }
  }
}

const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60_000;

let msalInstance: IConfidentialClientApplication;
let cachedAccessToken: { value: string; expiresAt: number } | undefined;
let accessTokenRequest: Promise<string> | undefined;

export async function getAzureAccessToken() {
  const msalConfig = {
    auth: {
      authority: process.env.MS_GRAPH_API_AUTHORITY || '',
      clientId: process.env.MS_GRAPH_API_CLIENT_ID || '',
      clientSecret: process.env.MS_GRAPH_API_CLIENT_SECRET || '',
    },
  };

  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt - ACCESS_TOKEN_EXPIRY_BUFFER_MS) {
    return cachedAccessToken.value;
  }

  if (accessTokenRequest) {
    return accessTokenRequest;
  }

  const request = {
    scopes: [`${MS_GRAPH_URL}/.default`],
  };

  accessTokenRequest = (async () => {
    try {
      if (!msalInstance) {
        msalInstance = new ConfidentialClientApplication(msalConfig);
      }

      const response = await msalInstance.acquireTokenByClientCredential(request);
      if (!response?.accessToken) {
        throw new Error('Azure access token response was empty');
      }

      if (response.expiresOn) {
        cachedAccessToken = {
          value: response.accessToken,
          expiresAt: response.expiresOn.getTime(),
        };
      }

      return response.accessToken;
    } catch (error) {
      log.error({ err: error }, 'getAzureAccessToken failed');
      throw new createHttpError.Unauthorized('could not fetch access token');
    }
  })().finally(() => {
    accessTokenRequest = undefined;
  });

  return accessTokenRequest;
}

function invalidateAzureAccessToken(): void {
  cachedAccessToken = undefined;
}

/** Search for an idir email address. Lookup uses the "startswith" function so expects the beggining of the address. */
export const searchIdirEmail = async (email: string) => {
  // Local/e2e environments have no MS Graph access; return the configured test account instead.
  if (process.env.MOCK_IDIR_LOOKUP_EMAIL) {
    return [{ mail: process.env.MOCK_IDIR_LOOKUP_EMAIL, id: 1 }];
  }
  if (process.env.CYPRESS_RUNNER) {
    return CYPRESS_MOCKED_IDIR_LOOKUP;
  }
  const url = `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/users?$filter=startswith(mail,'${email}')&$orderby=userPrincipalName&$count=true&$top=25`;
  return callAzureGraphApi(url).then((res) => res.value?.map((value: any) => ({ mail: value.mail, id: value.id })));
};

/** Validate the provided email is linked to an existing IDIR account. */
export const validateIdirEmail = async (email: string) => {
  const encodedEmail = encodeURIComponent(email);
  const url = `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/users/${encodedEmail}`;
  try {
    const response = await callAzureGraphApi(url);
    return { given_name: response.givenName, family_name: response.surname };
  } catch (error) {
    log.error({ err: error }, 'Failed to validate IDIR email via Graph API');
    return false;
  }
};

const formatUser = (data: MsGraphUserValue) => {
  const id = data.id;
  const userId = data.mailNickname;
  const guid = data.onPremisesExtensionAttributes.extensionAttribute12;
  const email = data.mail;
  const firstName = data.givenName;
  const lastName = data.surname;
  const displayName = data.displayName;
  const company = data.companyName;
  const phone = data.mobilePhone;
  const department = data.department;
  const jobTitle = data.jobTitle;
  const userPrincipalName = data.userPrincipalName;
  return {
    id,
    guid,
    userId,
    email,
    firstName,
    lastName,
    displayName,
    company,
    phone,
    department,
    jobTitle,
    userPrincipalName,
  };
};

/** Search for an IDIR user by any field and value. Search expects the actual value to start with the provided value. */
export const searchIdirUsers = async ({
  field,
  search,
  idp,
  includeGuestAccounts,
}: {
  field: string;
  search: string;
  idp: string;
  includeGuestAccounts: boolean;
}) => {
  if (!['givenName', 'surname', 'mail', 'mailNickname'].includes(field)) {
    throw new Error('Allowed search fields are givenName, surname, mail, mailNickname');
  }
  try {
    let url = `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/users?$filter=startswith(${field},'${search}')${
      includeGuestAccounts && idp === KC_ENTRA_IDP_REALM ? '' : " and (userType eq 'Member')"
    }&$top=100&$select=onPremisesExtensionAttributes,mailNickname,displayName,mail,givenName,surname,companyName,department,jobTitle,mobilePhone,userPrincipalName,id`;
    const response = (await callAzureGraphApi(url)) as MsGraphUserResponse;
    const formattedUsers = response.value.map((user) => formatUser(user));
    return formattedUsers;
  } catch (err) {
    log.error({ err }, 'Failed searching Azure IDIR users from Graph API');
    throw new createHttpError.UnprocessableEntity('Failed to search Azure IDIR users');
  }
};

/**
 * Verify that the given IDIR GUID resolves to a real, existing Azure IDIR account (matched against
 * `onPremisesExtensionAttributes.extensionAttribute12`). Returns the matched user's profile info,
 * or `null` if there is no match - callers should treat that as a normal "not found" case, not throw.
 */
export const verifyAzureIdirAccountByGuid = async (guid: string) => {
  try {
    // OData string literals delimit with single quotes; escape any embedded single quote by
    // doubling it (the OData standard) so the GUID cannot break out of the filter expression.
    const escapedGuid = guid.replace(/'/g, "''");
    const url = `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/users?$filter=onPremisesExtensionAttributes/extensionAttribute12 eq '${escapedGuid}'&$count=true&$select=onPremisesExtensionAttributes,mailNickname,displayName,mail,givenName,surname,companyName,department,jobTitle,mobilePhone,userPrincipalName,id`;
    const response = (await callAzureGraphApi(url)) as MsGraphUserResponse;
    const match = response?.value?.find(
      (user) => user.onPremisesExtensionAttributes?.extensionAttribute12?.toLowerCase() === guid.toLowerCase(),
    );
    if (!match) return null;
    return formatUser(match);
  } catch (err) {
    log.error({ err }, 'Failed to verify Azure IDIR account with the MS Graph API');
    return null;
  }
};

/** Import a user into the keycloak instances for all envs. */
export const importIdirUser = async ({
  guid,
  userId,
  idirGuid,
  idp,
}: {
  guid: string;
  userId: string;
  idirGuid: string;
  idp: string;
}) => {
  if (!guid || !userId || !idp) {
    throw new Error('Missing required user data');
  }

  try {
    const url = `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/users?$filter=mailNickname eq '${userId}'&$select=onPremisesExtensionAttributes,displayName,mail,givenName,surname,userPrincipalName,id`;
    const response = (await callAzureGraphApi(url)) as MsGraphUserResponse;

    if (!response?.value?.length) {
      return false;
    }
    const result = response.value.find((user) =>
      idp === KC_ENTRA_IDP_REALM
        ? user.id === guid.toLocaleLowerCase()
        : user.onPremisesExtensionAttributes.extensionAttribute12 === guid,
    );
    if (!result) return false;

    await Promise.all(
      ['dev', 'test', 'prod'].map((env) =>
        createAzureIdirUser({
          environment: env,
          guid,
          userId,
          idirGuid,
          idp,
          email: result.mail,
          firstName: result.givenName,
          lastName: result.surname,
          displayName: result.displayName,
          upn: result.userPrincipalName,
        }).catch(() => null),
      ),
    );
  } catch (err) {
    log.error({ err }, 'Failed to import user from Graph API');
    throw new createHttpError.UnprocessableEntity('Failed to import user fromGraph API ');
  }
};

export const setupEntraIntegration = async (
  appId: string,
  appName: string,
  environment: string,
  request: IntegrationData,
  kcCert: {
    kid: string;
    certificateRawBase64: string;
    certificatePem: string;
  },
  bcgovUnitName: string,
  divisionName: string,
): Promise<{ appId: string; servicePrincipalId: string; secret: KeyCredential | null }> => {
  let newCredential: KeyCredential | null = null;
  let appReg = appId ? await getAppRegistrationByAppId(appId) : await getAppRegistration(appName);
  const existingCreatedAt = appReg?.notes?.match(/^On: (.+)$/m)?.[1];

  const notes = getApplicationNotes({
    environment,
    requester: request.requester || '',
    bcgovUnitName,
    divisionName,
    description: request.description || '<no description provided>',
    createdAt: existingCreatedAt ?? (appReg ? undefined : request.createdAt || new Date().toISOString()),
  });

  const kcBaseUrl = getKeycloakBaseUrlByEnvironment(environment);
  const redirectUris = [`${kcBaseUrl}/auth/realms/bcgovidir/broker/${request.clientId}/endpoint`];
  const homePageUri = getHomePageUrlByEnvironment(environment, request) as string;
  if (!appReg) {
    appReg = await createAppRegistration(appName, homePageUri, notes, redirectUris);
  } else {
    const existingRedirectUris = appReg.web?.redirectUris ?? [];
    if (
      appReg.displayName !== appName ||
      appReg.notes !== notes ||
      appReg.web?.homePageUrl !== homePageUri ||
      existingRedirectUris.length !== redirectUris.length ||
      redirectUris.some((uri) => !existingRedirectUris.includes(uri))
    ) {
      const application = {
        displayName: appName,
        notes,
        web: {
          homePageUrl: homePageUri,
          redirectUris,
        },
      } as Application;

      const appId = appReg.appId as string;
      await updateAppRegistration(appReg.id as string, application);
      appReg = await waitForGraphCondition(
        () => getAppRegistrationByAppId(appId),
        (result) => isAppRegistrationUpdated(application, result),
      );
    }
  }

  if (!appReg) {
    throw new Error(`Unable to create or retrieve the Entra application registration ${appName}`);
  }

  const registrationAppId = appReg.appId as string;
  const keyCredThumbprint = computeThumbprint(kcCert.certificateRawBase64);

  const keyCredExists = appReg.keyCredentials?.some((kc) => kc.customKeyIdentifier === keyCredThumbprint) || false;

  if (!keyCredExists) {
    newCredential = await addKeyCredential(
      appReg,
      kcCert.certificatePem,
      kcCert.certificateRawBase64,
      keyCredThumbprint,
    );
  } else {
    newCredential = appReg.keyCredentials?.find((kc) => kc.customKeyIdentifier === keyCredThumbprint) || null;
  }

  let servicePrincipal = await getServicePrincipal(appReg.appId as string);

  if (!servicePrincipal) {
    servicePrincipal = await createServicePrincipal(appReg.appId as string, notes, homePageUri);
  } else if (
    servicePrincipal.displayName !== appName ||
    servicePrincipal.notes !== notes ||
    servicePrincipal.homepage !== homePageUri
  ) {
    const sp = {
      displayName: appName,
      notes,
      homepage: homePageUri,
    };
    await updateServicePrincipal(servicePrincipal.id!, {
      displayName: appName,
      notes,
      homepage: homePageUri,
    });
    servicePrincipal = await waitForGraphCondition(
      () => getServicePrincipal(appReg.appId as string),
      (result) =>
        result !== null &&
        result.displayName === sp.displayName &&
        result.notes === sp.notes &&
        result.homepage === sp.homepage,
    );
  }

  if (!servicePrincipal) {
    throw new Error(`Unable to create or retrieve the Entra service principal for ${appName}`);
  }

  if (servicePrincipal?.id) {
    const servicePrincipalId = servicePrincipal.id;
    const assignedPolicies = await getAssignedClaimMappingPolicies(servicePrincipalId);

    if (!assignedPolicies.some((policy: ClaimsMappingPolicy) => policy.id === ENTRA_CUSTOM_CLAIM_MAPPING_POLICY_ID)) {
      await assignClaimMappingPolicy(servicePrincipalId, ENTRA_CUSTOM_CLAIM_MAPPING_POLICY_ID);
      await waitForGraphCondition(
        () => getAssignedClaimMappingPolicies(servicePrincipalId),
        (policies) => policies.some((policy) => policy.id === ENTRA_CUSTOM_CLAIM_MAPPING_POLICY_ID),
      );
    }
  }

  if (!appReg.api?.acceptMappedClaims) {
    await updateAppRegistration(appReg.id as string, {
      api: {
        acceptMappedClaims: true,
      },
    });
    await waitForGraphCondition(
      () => getAppRegistrationByAppId(registrationAppId),
      (result) => result?.api?.acceptMappedClaims === true,
    );
  }

  const appRoleAssignments = await getAppRoleAssignments(appReg.appId as string);

  if (
    !appRoleAssignments.some(
      (assignment) =>
        assignment.principalId === ENTRA_SYNCED_IDIR_USERS_GROUP_ID &&
        assignment.appRoleId === ENTRA_DEFAULT_APP_ROLE_ID &&
        assignment.resourceId === servicePrincipal.id,
    )
  ) {
    // Grant access to login only for synced IDIR users
    await grantAppRoleAssignment(
      appReg.appId as string,
      servicePrincipal.id!,
      ENTRA_SYNCED_IDIR_USERS_GROUP_ID,
      ENTRA_DEFAULT_APP_ROLE_ID,
    );
    await waitForGraphCondition(
      () => getAppRoleAssignments(appReg.appId as string),
      (assignments) =>
        assignments.some(
          (assignment) =>
            assignment.principalId === ENTRA_SYNCED_IDIR_USERS_GROUP_ID &&
            assignment.appRoleId === ENTRA_DEFAULT_APP_ROLE_ID &&
            assignment.resourceId === servicePrincipal.id,
        ),
    );
  }

  const grantedScopePermissions = await getGrantedScopePermissions(servicePrincipal.id!);

  const scopesRequired = 'openid profile email';
  const requiredScopeSet = new Set(scopesRequired.split(/\s+/));

  const graphServicePrincipal = await getServicePrincipal(ENTRA_GRAPH_API_APPLICATION_ID as string);

  if (!graphServicePrincipal) {
    throw new Error('Unable to find the Microsoft Graph API service principal');
  }

  if (
    !grantedScopePermissions.some(
      (permission) =>
        permission.clientId === servicePrincipal.id &&
        permission.resourceId === graphServicePrincipal.id &&
        permission.consentType === 'AllPrincipals' &&
        Array.from(requiredScopeSet).every((scope) => permission.scope?.split(/\s+/).includes(scope)),
    )
  ) {
    await grantScopePermissions(servicePrincipal.id!, graphServicePrincipal.id as string, scopesRequired);
    await waitForGraphCondition(
      () => getGrantedScopePermissions(servicePrincipal.id!),
      (permissions) =>
        permissions.some(
          (permission) =>
            permission.clientId === servicePrincipal.id &&
            permission.resourceId === graphServicePrincipal.id &&
            permission.consentType === 'AllPrincipals' &&
            Array.from(requiredScopeSet).every((scope) => permission.scope?.split(/\s+/).includes(scope)),
        ),
    );
  }

  return {
    appId: appReg?.appId!,
    servicePrincipalId: servicePrincipal.id!,
    secret: newCredential,
  };
};

export const updateAppRegistration = async (id: string, application: Application): Promise<void> => {
  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications/${id}`, {
      method: 'PATCH',
      data: application,
    });
  } catch (error) {
    log.error({ err: error }, 'updateAppRegistration failed');
    throw new Error('Unable to update the Entra application registration');
  }
};

const isAppRegistrationUpdated = (appReg: Application, updatedAppReg: Application | null) => {
  if (!updatedAppReg) return false;

  const expectedRedirectUris = appReg.web?.redirectUris ?? [];
  const actualRedirectUris = updatedAppReg.web?.redirectUris ?? [];

  return (
    appReg.displayName === updatedAppReg.displayName &&
    appReg.notes === updatedAppReg.notes &&
    appReg.web?.homePageUrl === updatedAppReg.web?.homePageUrl &&
    expectedRedirectUris.length === actualRedirectUris.length &&
    expectedRedirectUris.every((uri) => actualRedirectUris.includes(uri))
  );
};

export const waitForGraphCondition = async <T>(
  fn: () => Promise<T>,
  predicate: (result: T) => boolean,
  options: PollOptions = {},
) => {
  const { maxAttempts = 10, initialDelayMs = 1000, maxDelayMs = 15000 } = options;

  let attempt = 0;
  let delay = initialDelayMs;

  while (attempt < maxAttempts) {
    const result = await fn();
    if (predicate(result)) {
      return result;
    }
    attempt++;
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
  throw new Error('Condition not met within the maximum number of attempts');
};

export const createAppRegistration = async (
  appName: string,
  homePageUrl: string,
  notes: string,
  redirectUris: string[] = [],
): Promise<Application> => {
  if (!appName.trim()) {
    throw new createHttpError.BadRequest('Application name is required');
  }

  try {
    return await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications`, {
      method: 'POST',
      data: {
        displayName: appName,
        notes: notes,
        signInAudience: 'AzureADMyOrg',
        web: {
          homePageUrl,
          redirectUris,
        },
        optionalClaims: {
          idToken: [...['email', 'family_name', 'given_name', 'upn'].map((claim) => ({ name: claim }))],
        },
        tags: ['WindowsAzureActiveDirectoryIntegratedApp'],
      },
    });
  } catch (error) {
    log.error({ err: error }, 'createAppRegistration failed');
    throw new Error('Unable to create the Entra application registration');
  }
};

export const deleteAppRegistration = async (appId: string): Promise<void> => {
  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications(appId='${appId}')`, {
      method: 'DELETE',
    });
  } catch (error) {
    log.error({ err: error }, 'deleteAppRegistration failed');
    throw new Error('Unable to delete the Entra application registration');
  }
};

export const getAppRegistration = async (appName: string): Promise<Application | null> => {
  try {
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications?$filter=displayName eq '${appName}'`,
      {
        method: 'GET',
      },
    );
    return response.value?.find((application: Application) => application.displayName === appName) ?? null;
  } catch (error) {
    log.error({ err: error }, 'getAppRegistration failed');
    throw new Error('Unable to retrieve the Entra application registration');
  }
};

export const getAppRegistrationByAppId = async (appId: string): Promise<Application | null> => {
  try {
    // Alternate-key addressing returns the entity itself, not an OData collection.
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications?$filter=appId eq '${appId}'`,
      {
        method: 'GET',
      },
    );
    return response.value && response.value.length > 0 ? response.value[0] : null;
  } catch (error) {
    log.error({ err: error }, 'getAppRegistrationByAppId failed');
    throw new Error('Unable to retrieve the Entra application registration by appId ' + appId);
  }
};

export const createServicePrincipal = async (
  appId: string,
  notes: string,
  homepage: string,
): Promise<ServicePrincipal> => {
  try {
    return await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals`, {
      method: 'POST',
      data: {
        appId,
        notes,
        homepage,
        tags: ['WindowsAzureActiveDirectoryIntegratedApp'],
        appRoleAssignmentRequired: true,
      },
    });
  } catch (error) {
    log.error({ err: error }, 'createServicePrincipal failed');
    throw new Error('Unable to create the Entra service principal');
  }
};

export const updateServicePrincipal = async (
  servicePrincipalId: string,
  servicePrincipal: ServicePrincipal,
): Promise<void> => {
  if (!servicePrincipalId) {
    throw new Error('Unable to update the Entra service principal: object ID is missing');
  }

  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalId}`, {
      method: 'PATCH',
      data: servicePrincipal,
    });
  } catch (error) {
    const graphError = getGraphErrorDetails(error);
    log.error({ err: error, servicePrincipalId, ...graphError }, 'updateServicePrincipal failed');
    const detail = describeGraphError(error);
    throw new Error(`Unable to update the Entra service principal${detail ? `: ${detail}` : ''}`, { cause: error });
  }
};

export const getServicePrincipal = async (appId: string): Promise<ServicePrincipal | null> => {
  try {
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals?$filter=appId eq '${appId}'`,
      {
        method: 'GET',
      },
    );
    return response.value && response.value.length > 0 ? response.value[0] : null;
  } catch (error) {
    log.error({ err: error }, 'getServicePrincipal failed');
    throw new Error('Unable to retrieve the Entra service principal');
  }
};

export const deleteServicePrincipal = async (servicePrincipalId: string): Promise<void> => {
  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalId}`, {
      method: 'DELETE',
    });
  } catch (error) {
    log.error({ err: error }, 'deleteServicePrincipal failed');
    throw new Error('Unable to delete the Entra service principal with id ' + servicePrincipalId);
  }
};

export const addServicePrincipalOwners = async (servicePrincipalId: string, ownerIds: string[]): Promise<void> => {
  try {
    await Promise.all(
      ownerIds.map((ownerId) =>
        callAzureGraphApi(
          `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalId}/owners/$ref`,
          {
            method: 'POST',
            data: {
              '@odata.id': `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/directoryObjects/${ownerId}`,
            },
          },
        ),
      ),
    );
  } catch (error) {
    log.error({ err: error }, 'addServicePrincipalOwners failed');
    throw new Error(`Unable to add owners to the service principal with ID: ${servicePrincipalId}`);
  }
};

export const getAssignedClaimMappingPolicies = async (servicePrincipalId: string): Promise<ClaimsMappingPolicy[]> => {
  try {
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalId}/claimsMappingPolicies`,
      {
        method: 'GET',
      },
    );
    return response.value || [];
  } catch (error) {
    log.error({ err: error }, 'getAssignedClaimMappingPolicies failed');
    throw new Error(
      `Unable to retrieve the assigned claim mapping policies for the service principal with ID: ${servicePrincipalId}`,
    );
  }
};

export const assignClaimMappingPolicy = async (servicePrincipalId: string, policyId: string) => {
  try {
    await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalId}/claimsMappingPolicies/$ref`,
      {
        method: 'POST',
        data: {
          '@odata.id': `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/policies/claimsMappingPolicies/${policyId}`,
        },
      },
    );
  } catch (error) {
    log.error({ err: error }, 'assignClaimMappingPolicy failed');
    throw new Error(
      `Unable to assign the claim mapping policy with ID: ${policyId} to the service principal with ID: ${servicePrincipalId}`,
    );
  }
};

export async function addKeyCredential(
  appReg: Application,
  certPem: string,
  certRawBase64: string,
  keycloakKid: string,
): Promise<KeyCredential> {
  if (!appReg) {
    throw new Error(`Application registration object is required`);
  }
  try {
    const newCredential = buildKeyCredential(appReg.displayName as string, certPem, certRawBase64, keycloakKid);

    if ((appReg.keyCredentials ?? []).length > 0) {
      throw new Error(
        'Cannot safely add a key credential to an application with existing credentials; replace the full credential set with certificate bytes instead',
      );
    }

    await updateAppRegistration(appReg.id!, {
      keyCredentials: [newCredential],
    });
    await waitForGraphCondition(
      () => getAppRegistrationByAppId(appReg.appId as string),
      (updatedAppReg) =>
        updatedAppReg?.keyCredentials?.some(
          (credential) => credential.customKeyIdentifier === newCredential.customKeyIdentifier,
        ) === true,
    );
    return newCredential;
  } catch (error) {
    log.error({ err: error }, 'addKeyCredential failed');
    throw new Error(`Unable to upload the certificate to the application with objectId: ${appReg.id}`);
  }
}

/**
 * Overwrites the key credential collection outright. Graph returns `key: null` for existing credentials,
 * so callers that hold the certificate bytes must send the full desired state rather than round-trip a GET.
 */
export const replaceKeyCredentials = async (appReg: Application, credentials: KeyCredential[]): Promise<void> => {
  if (!appReg) {
    throw new Error(`Application registration object is required`);
  }
  try {
    await updateAppRegistration(appReg.id!, { keyCredentials: credentials });
  } catch (error) {
    log.error({ err: error }, 'replaceKeyCredentials failed');
    throw new Error(`Unable to replace the key credentials on the application with objectId: ${appReg.id}`);
  }
};

export const removeKeyCredential = async (appReg: Application, thumbprint: string): Promise<void> => {
  if (!appReg) {
    throw new Error(`Application registration object is required`);
  }
  try {
    const existingCreds: KeyCredential[] = (appReg.keyCredentials ?? []).filter(
      (kc: any) => kc.customKeyIdentifier !== thumbprint,
    );

    await updateAppRegistration(appReg.id!, {
      keyCredentials: existingCreds,
    });
  } catch (error) {
    log.error({ err: error }, 'removeKeyCredential failed');
    throw new Error(
      `Unable to remove the key credential with thumbprint: ${thumbprint} from the application with objectId: ${appReg.id}`,
    );
  }
};

export const addApplicationOwner = async (id: string, owner: { id: string }): Promise<void> => {
  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications/${id}/owners/$ref`, {
      method: 'POST',
      data: {
        '@odata.id': `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/directoryObjects/${owner.id}`,
      },
    });
  } catch (error) {
    log.error({ err: error }, 'addApplicationOwner failed');
    throw new Error(`Unable to add application owner to the application with objectId: ${id}`);
  }
};

export const getApplicationOwners = async (id: string): Promise<{ id: string }[]> => {
  try {
    const response = await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/applications/${id}/owners`);
    return response.value;
  } catch (error) {
    log.error({ err: error }, 'getApplicationOwners failed');
    throw new Error(`Unable to get application owners for the application with objectId: ${id}`);
  }
};

export const grantAppRoleAssignment = async (
  appId: string,
  resourceId: string,
  principalId: string,
  appRoleId: string,
): Promise<void> => {
  try {
    await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals(appId='${appId}')/appRoleAssignedTo`,
      {
        method: 'POST',
        data: {
          principalId,
          resourceId,
          appRoleId,
        },
      },
    );
  } catch (error) {
    log.error({ err: error }, 'grantAppRoleAssignment failed');
    throw new Error(`Unable to grant app role assignment for application with objectId: ${appId}`);
  }
};

export const getAppRoleAssignments = async (appId: string): Promise<AppRoleAssignment[]> => {
  try {
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals(appId='${appId}')/appRoleAssignedTo`,
      {
        method: 'GET',
      },
    );
    return response.value ?? [];
  } catch (error) {
    log.error({ err: error }, 'getAppRoleAssignments failed');
    throw new Error(`Unable to get app role assignments for application with objectId: ${appId}`);
  }
};

export const removeAppRoleAssignment = async (appId: string, id: string): Promise<void> => {
  try {
    await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals(appId='${appId}')/appRoleAssignedTo/${id}`,
      {
        method: 'DELETE',
      },
    );
  } catch (error) {
    log.error({ err: error }, 'removeAppRoleAssignment failed');
    throw new Error(`Unable to remove app role assignment for application with objectId: ${appId}`);
  }
};

export const grantScopePermissions = async (servicePrincipalOid: string, resourceId: string, scope: string) => {
  try {
    await callAzureGraphApi(`${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/oauth2PermissionGrants`, {
      method: 'POST',
      data: {
        clientId: servicePrincipalOid,
        consentType: 'AllPrincipals',
        resourceId: resourceId,
        scope,
      },
    });
  } catch (error) {
    log.error({ err: error }, 'grantScopePermissions failed');
    throw new Error(`Unable to grant scope permissions for service principal with objectId: ${servicePrincipalOid}`);
  }
};

export const getGrantedScopePermissions = async (servicePrincipalOid: string): Promise<any[]> => {
  try {
    const response = await callAzureGraphApi(
      `${MS_GRAPH_URL}/${MS_GRAPH_API_VERSION}/servicePrincipals/${servicePrincipalOid}/oauth2PermissionGrants`,
      {
        method: 'GET',
      },
    );
    return response.value ?? [];
  } catch (error) {
    log.error({ err: error }, 'getGrantedScopePermissions failed');
    throw new Error(
      `Unable to get granted scope permissions for service principal with objectId: ${servicePrincipalOid}`,
    );
  }
};
