import nodeCron from 'node-cron';
import * as dotenv from 'dotenv';

dotenv.config();

export default function main() {
  console.info(
    'Task 1: Request workflow recovery tick every minute (picks up workflows abandoned by a crashed pod or waiting on a retry backoff)',
  );
  nodeCron.schedule('*/1 * * * *', async () => {
    fetch(`${process.env.APP_URL}/api/processRequestQueue`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${process.env.API_AUTH_SECRET}`,
      },
    }).catch((error) => {
      console.error(
        `Error calling ${process.env.APP_URL}/api/processRequestQueue`,
        error,
      );
    });
  });

  console.info('Task 2: List of missing Keycloak clients daily once at 5 am');
  nodeCron.schedule('0 5 * * *', async () => {
    fetch(`${process.env.APP_URL}/api/missingKeycloakClients`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${process.env.API_AUTH_SECRET}`,
      },
    }).catch((error) => {
      console.error(
        `Error calling ${process.env.APP_URL}/api/missingKeycloakClients`,
        error,
      );
    });
  });

  console.info('Task 3: Cleanup CSS API Usage old data daily once at 4 am');
  nodeCron.schedule('0 4 * * *', async () => {
    fetch(`${process.env.APP_URL}/api/cleanupCssApiUsage`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${process.env.API_AUTH_SECRET}`,
      },
    }).catch((error) => {
      console.error(
        `Error calling ${process.env.APP_URL}/api/cleanupCssApiUsage`,
        error,
      );
    });
  });

  console.info(
    'Task 4: Rotate entra app registration key credentials every six months',
  );
  let entraRotationRunning = false;
  nodeCron.schedule('0 6 1 1,7 *', async () => {
    if (entraRotationRunning) {
      console.warn(
        'Skipping Entra key rotation because the previous invocation is still running',
      );
      return;
    }

    entraRotationRunning = true;
    try {
      const response = await fetch(
        `${process.env.APP_URL}/api/ms-graph/refreshApplicationKeyCredentials`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `${process.env.API_AUTH_SECRET}`,
          },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(20 * 60 * 1000),
        },
      );
      const body = (await response.json()) as {
        success?: boolean;
        message?: string;
        results?: unknown[];
      };

      if (!response.ok || !body.success) {
        throw new Error(
          `Rotation returned HTTP ${response.status}: ${
            body.message || JSON.stringify(body.results || body)
          }`,
        );
      }

      console.info('Entra key rotation completed successfully', body.results);
    } catch (error) {
      console.error(
        `Error calling ${process.env.APP_URL}/api/ms-graph/refreshApplicationKeyCredentials`,
        error,
      );
    } finally {
      entraRotationRunning = false;
    }
  });

  console.info(
    'Task 5: Email the Keycloak vulnerability report every three hours',
  );
  let keycloakVulnerabilityReportRunning = false;
  nodeCron.schedule('0 */3 * * *', async () => {
    if (process.env.APP_ENV === 'production') {
      console.info(
        'Skipping Keycloak vulnerability report because APP_ENV is production',
      );
      return;
    }

    if (keycloakVulnerabilityReportRunning) {
      console.warn(
        'Skipping Keycloak vulnerability report because the previous invocation is still running',
      );
      return;
    }

    keycloakVulnerabilityReportRunning = true;
    try {
      const response = await fetch(
        `${process.env.APP_URL}/api/reports/keycloak-vulnerabilities`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `${process.env.API_AUTH_SECRET}`,
          },
          signal: AbortSignal.timeout(5 * 60 * 1000),
        },
      );
      const body = (await response.json()) as {
        success?: boolean;
        message?: string;
        vulnerabilityCount?: number;
      };

      if (!response.ok || !body.success) {
        throw new Error(
          `Report returned HTTP ${response.status}: ${
            body.message || JSON.stringify(body)
          }`,
        );
      }

      console.info(
        `Keycloak vulnerability report completed successfully with ${
          body.vulnerabilityCount ?? 0
        } matches`,
      );
    } catch (error) {
      console.error(
        `Error calling ${process.env.APP_URL}/api/reports/keycloak-vulnerabilities`,
        error,
      );
    } finally {
      keycloakVulnerabilityReportRunning = false;
    }
  });
}

main();
