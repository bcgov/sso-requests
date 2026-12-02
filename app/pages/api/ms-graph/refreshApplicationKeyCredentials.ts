import type { NextApiRequest, NextApiResponse } from 'next';
import axios from 'axios';
import { Application, KeyCredential } from '@microsoft/microsoft-graph-types';
import { handleError, withApiLogging } from '@app/utils/api';
import { audit } from '@app/queries/event';
import { fetchAllEntraClients } from '@app/queries/entra-client';
import { getAppRegistrationByAppId, replaceKeyCredentials } from '@app/utils/graph-api';
import { buildKeyCredential, computeThumbprint } from '@app/utils/entra-helpers';
import { KC_ENTRA_IDP_REALM, KC_PS256_KEY_PROVIDER_ID } from '@app/utils/constants';
import {
  createPS256Key,
  getActivePS256KeyProvider,
  getKeyCertByProviderId,
  removeRealmKey,
  updateRealmKeyProvider,
  RealmKeyCert,
} from '@app/keycloak/keys';
import { systemActor, withActor } from '@sso/audit/server';

import { logger } from '@app/utils/logger';

const log = logger.child({ module: 'api/ms-graph/refreshApplicationKeyCredentials' });

const ENVIRONMENTS = ['dev', 'test', 'prod'];

// Keycloak signs client assertions with the highest priority key, so these values order the cutover:
// the incoming key sits below the live one until every Entra app trusts it, then jumps above it.
const ACTIVE_KEY_PRIORITY = 100;
const STANDBY_KEY_PRIORITY = 0;
const CUTOVER_KEY_PRIORITY = 200;

interface RotationFailure {
  appId: string;
  message: string;
}

interface RotationResult {
  environment: string;
  rotated: boolean;
  clients: number;
  message?: string;
  cleanupFailures: RotationFailure[];
}

class RotationCleanupError extends Error {
  constructor(readonly result: RotationResult) {
    super(
      `Entra key rotation completed with ${result.cleanupFailures.length} cleanup failures in ${result.environment}`,
    );
  }
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const credentialsFor = (displayName: string, certs: RealmKeyCert[]): KeyCredential[] => {
  const thumbprints = new Set<string>();
  return certs.flatMap((cert) => {
    const credential = buildKeyCredential(displayName, cert.certificatePem, cert.certificateRawBase64, cert.kid);
    if (thumbprints.has(credential.customKeyIdentifier!)) return [];
    thumbprints.add(credential.customKeyIdentifier!);
    return [credential];
  });
};

/**
 * Rotates the PS256 key that Keycloak uses to sign `private_key_jwt` client assertions for Entra.
 *
 * Both certificates are trusted by Entra during the overlap, so no login window is lost. Any failure
 * before the cutover aborts the environment and leaves the existing key signing.
 */
const rotateEnvironment = async (environment: string): Promise<RotationResult> => {
  const currentProvider = await getActivePS256KeyProvider(environment, KC_ENTRA_IDP_REALM, KC_PS256_KEY_PROVIDER_ID);

  if (!currentProvider) {
    throw new Error(`no PS256 key provider named ${KC_PS256_KEY_PROVIDER_ID}* exists in ${environment}`);
  }

  // Normalize first so the standby provider created below can never outrank the live key.
  // The one with the highest priority value (e.g., 100) is used to generate new signatures
  // Any other key provider marked as Active but assigned a lower priority number (e.g., 0) automatically acts as a passive key
  if (currentProvider.priority !== ACTIVE_KEY_PRIORITY) {
    await updateRealmKeyProvider(environment, KC_ENTRA_IDP_REALM, currentProvider.id, {
      priority: ACTIVE_KEY_PRIORITY,
    });
  }

  const currentCert = await getKeyCertByProviderId(currentProvider.id, environment, KC_ENTRA_IDP_REALM);
  if (!currentCert) {
    throw new Error(`Keycloak did not expose a certificate for the active PS256 key in ${environment}`);
  }

  const updated: { appId: string; displayName: string; objectId: string }[] = [];
  let newProvider: { id: string } | undefined;
  let newCert: RealmKeyCert | null | undefined;
  let clients: Awaited<ReturnType<typeof fetchAllEntraClients>> = [];
  let cutoverStarted = false;

  try {
    newProvider = await createPS256Key(
      `${KC_PS256_KEY_PROVIDER_ID}-${Date.now()}`,
      environment,
      KC_ENTRA_IDP_REALM,
      STANDBY_KEY_PRIORITY,
    );

    newCert = await getKeyCertByProviderId(newProvider.id, environment, KC_ENTRA_IDP_REALM);
    if (!newCert) {
      throw new Error(`Keycloak did not expose a certificate for the new PS256 key in ${environment}`);
    }

    const newThumbprint = computeThumbprint(newCert.certificateRawBase64);
    clients = await fetchAllEntraClients(environment);

    for (const client of clients) {
      const appReg = await getAppRegistrationByAppId(client.appId);
      if (!appReg) {
        throw new Error(`Entra application registration not found for appId ${client.appId}`);
      }

      const displayName = appReg.displayName as string;
      updated.push({ appId: client.appId, displayName, objectId: appReg.id as string });
      // The full desired state is sent because Graph replaces the collection outright and never
      // returns the bytes of the credentials it already holds.
      await replaceKeyCredentials(appReg, credentialsFor(displayName, [currentCert, newCert]));

      // due to eventual consistency, verify with retries
      let verified: Application | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        verified = await getAppRegistrationByAppId(client.appId);
        if (verified?.keyCredentials?.some((credential) => credential.customKeyIdentifier === newThumbprint)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      if (!verified?.keyCredentials?.some((credential) => credential.customKeyIdentifier === newThumbprint)) {
        throw new Error(`Entra did not persist the new key credential for appId ${client.appId}`);
      }
    }

    cutoverStarted = true;
    await updateRealmKeyProvider(environment, KC_ENTRA_IDP_REALM, newProvider.id, {
      priority: CUTOVER_KEY_PRIORITY,
    });
  } catch (err) {
    log.error({ err, environment, cutoverStarted }, 'Failed before Entra key rotation cutover completed');
    if (cutoverStarted) {
      throw err;
    }

    const rollbackFailures: RotationFailure[] = [];
    await Promise.all(
      [...updated].reverse().map(async (target) => {
        try {
          await replaceKeyCredentials(
            { id: target.objectId } as never,
            credentialsFor(target.displayName, [currentCert]),
          );
        } catch (rollbackErr) {
          log.error({ err: rollbackErr }, `Failed to roll back the new key credential on appId ${target.appId}`);
          rollbackFailures.push({ appId: target.appId, message: errorMessage(rollbackErr) });
        }
      }),
    );

    if (newProvider) {
      await removeRealmKey(environment, newProvider.id, KC_ENTRA_IDP_REALM).catch((removeErr) => {
        log.error({ err: removeErr }, `Failed to remove the standby PS256 key provider in ${environment}`);
        rollbackFailures.push({ appId: newProvider!.id, message: errorMessage(removeErr) });
      });
    }

    if (rollbackFailures.length > 0) {
      throw new Error(`${errorMessage(err)}; rollback failures: ${JSON.stringify(rollbackFailures)}`);
    }
    throw err;
  }

  if (!newProvider || !newCert) {
    throw new Error(`Unable to complete Entra key rotation in ${environment}`);
  }
  const currentThumbprint = computeThumbprint(currentCert.certificateRawBase64);
  const newThumbprint = computeThumbprint(newCert.certificateRawBase64);

  // Past this point the new key is live, so cleanup problems are reported but never fail the rotation.
  const cleanupFailures: RotationFailure[] = [];

  await Promise.all(
    clients.map(async (client: any) => {
      const target = updated.find((candidate) => candidate.appId === client.appId)!;

      try {
        if (currentThumbprint !== newThumbprint) {
          await replaceKeyCredentials({ id: target.objectId } as never, credentialsFor(target.displayName, [newCert]));
        }

        client.keyThumbprint = newThumbprint;
        await client.save();
      } catch (err) {
        log.error({ err }, `Failed to clean up the previous key credential on appId ${client.appId}`);
        cleanupFailures.push({ appId: client.appId, message: errorMessage(err) });
      }
    }),
  );

  try {
    await removeRealmKey(environment, currentProvider.id, KC_ENTRA_IDP_REALM);
    // Reclaim the canonical name only once the old provider is gone, so the two never collide.
    await updateRealmKeyProvider(environment, KC_ENTRA_IDP_REALM, newProvider.id, {
      name: KC_PS256_KEY_PROVIDER_ID,
      priority: ACTIVE_KEY_PRIORITY,
    });
  } catch (err) {
    log.error({ err }, `Failed to retire the previous PS256 key provider in ${environment}`);
    cleanupFailures.push({ appId: currentProvider.name, message: errorMessage(err) });
  }

  return { environment, rotated: true, clients: clients.length, cleanupFailures };
};

const notifyRotationFailure = async (results: RotationResult[]) => {
  const webhook = process.env.RC_SSO_OPS_WEBHOOK;
  if (!webhook) return;

  try {
    await axios.post(
      webhook,
      {
        projectName: 'entra-key-rotation',
        message: `Entra key rotation failed:\n${results
          .filter((result) => !result.rotated || result.cleanupFailures.length > 0)
          .map((result) => {
            const cleanup = result.cleanupFailures.map((failure) => `${failure.appId}: ${failure.message}`).join('; ');
            return `${result.environment}: ${result.message || cleanup}`;
          })
          .join('\n')}`,
        statusCode: 'ERROR',
      },
      { headers: { Accept: 'application/json' } },
    );
  } catch (err) {
    log.error({ err }, 'Failed to publish Entra key rotation alert');
  }
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'POST') {
      await handleRotation(req, res);
    } else {
      res.setHeader('Allow', ['POST']);
      res.status(405).end(`Method ${req.method} Not Allowed`);
    }
  } catch (error) {
    handleError(res, error);
  }
}

async function handleRotation(req: NextApiRequest, res: NextApiResponse) {
  try {
    const { Authorization, authorization } = req.headers || {};
    const authHeader = Authorization || authorization;
    if (!process.env.API_AUTH_SECRET || authHeader !== process.env.API_AUTH_SECRET) {
      return res.status(401).json({ success: false, message: 'not authorized' });
    }

    const { environment } = (req.body || {}) as { environment?: string };
    if (environment && !ENVIRONMENTS.includes(environment)) {
      return res.status(400).json({ success: false, message: `environment must be one of ${ENVIRONMENTS.join(', ')}` });
    }

    const results: RotationResult[] = [];

    await withActor(systemActor('entra-key-rotation'), async () => {
      // Environments are isolated: a failed rotation in one leaves the others untouched and still rotating.
      const environmentResults = await Promise.all(
        (environment ? [environment] : ENVIRONMENTS).map(async (env) => {
          try {
            const result = await audit.runAuditedOperation(
              {
                action: 'entra-key-rotate',
                environment: env as 'dev' | 'test' | 'prod',
                details: {},
              },
              async () => {
                const rotated = await rotateEnvironment(env);
                if (rotated.cleanupFailures.length > 0) throw new RotationCleanupError(rotated);
                return rotated;
              },
              {
                successDetails: (rotated) => ({
                  clientCount: rotated.clients,
                  cleanupFailures: rotated.cleanupFailures.length,
                }),
              },
            );
            return result;
          } catch (err) {
            log.error({ err, environment: env }, 'Failed to rotate the Entra key credentials');
            return err instanceof RotationCleanupError
              ? err.result
              : { environment: env, rotated: false, clients: 0, message: errorMessage(err), cleanupFailures: [] };
          }
        }),
      );
      results.push(...environmentResults);
    });

    const success = results.every((result) => result.rotated && result.cleanupFailures.length === 0);
    if (!success) {
      await notifyRotationFailure(results);
    }

    return res.status(success ? 200 : 500).json({
      success,
      message: 'Request processed successfully',
      results,
    });
  } catch (error) {
    handleError(res, error);
  }
}

export default withApiLogging(handler);
