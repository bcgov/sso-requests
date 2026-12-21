import type { NextApiRequest, NextApiResponse } from 'next';
import createHttpError from 'http-errors';
import { EMAILS } from '@app/shared/enums';
import { fetchKeycloakVulnerabilityReport } from '@app/services/nvd';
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
    try {
      await sendTemplateOrThrow(EMAILS.KEYCLOAK_VULNERABILITY_REPORT, report);
    } catch (error) {
      const emailError = new createHttpError.BadGateway('Unable to send the Keycloak vulnerability report');
      Object.defineProperty(emailError, 'cause', { value: error, enumerable: true });
      throw emailError;
    }

    return res.status(200).json({
      success: true,
      message: 'Keycloak vulnerability report sent',
      vulnerabilityCount: report.vulnerabilities.length,
      vulnerabilityIds: report.vulnerabilities.map(({ id }) => id),
    });
  } catch (error) {
    handleError(res, error);
  }
}

export default withApiLogging(handler);
