import type { NextApiRequest, NextApiResponse } from 'next';
import createHttpError from 'http-errors';
import { EMAILS } from '@app/shared/enums';
import { fetchKeycloakVulnerabilityReport } from '@app/services/nvd';
import { getUnsentVulnerabilities, markVulnerabilitiesSent } from '@app/services/keycloak-vulnerability-state';
import { sendTemplateOrThrow } from '@app/shared/templates';
import { handleError, withApiLogging } from '@app/utils/api';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method !== 'GET') {
      res.setHeader('Allow', ['GET']);
      return res.status(405).end(`Method ${req.method} Not Allowed`);
    }

    const { Authorization, authorization } = req.headers || {};
    const authHeader = Authorization || authorization;
    if (!process.env.API_AUTH_SECRET || authHeader !== process.env.API_AUTH_SECRET) {
      return res.status(401).json({ success: false, message: 'not authorized' });
    }

    const report = await fetchKeycloakVulnerabilityReport();
    const unsentVulnerabilities = await getUnsentVulnerabilities(report.vulnerabilities);

    if (unsentVulnerabilities.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No new Keycloak vulnerabilities found',
        emailSent: false,
        vulnerabilityCount: report.vulnerabilities.length,
        vulnerabilityIds: report.vulnerabilities.map(({ id }) => id),
        newVulnerabilityCount: 0,
        newVulnerabilityIds: [],
      });
    }

    const unsentReport = {
      ...report,
      totalResults: unsentVulnerabilities.length,
      vulnerabilities: unsentVulnerabilities,
      countLabel: unsentVulnerabilities.length === 1 ? 'vulnerability' : 'vulnerabilities',
    };

    try {
      await sendTemplateOrThrow(EMAILS.KEYCLOAK_VULNERABILITY_REPORT, unsentReport);
    } catch (error) {
      const emailError = new createHttpError.BadGateway('Unable to send the Keycloak vulnerability report');
      Object.defineProperty(emailError, 'cause', { value: error, enumerable: true });
      throw emailError;
    }

    await markVulnerabilitiesSent(unsentVulnerabilities);
    return res.status(200).json({
      success: true,
      message: 'Keycloak vulnerability report sent',
      emailSent: true,
      vulnerabilityCount: report.vulnerabilities.length,
      vulnerabilityIds: report.vulnerabilities.map(({ id }) => id),
      newVulnerabilityCount: unsentVulnerabilities.length,
      newVulnerabilityIds: unsentVulnerabilities.map(({ id }) => id),
    });
  } catch (error) {
    handleError(res, error);
  }
}

export default withApiLogging(handler);
