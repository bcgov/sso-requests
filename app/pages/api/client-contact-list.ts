import type { NextApiRequest, NextApiResponse } from 'next';
import { getClientContactList } from '@app/controllers/client-contact-list';
import { handleError, withApiLogging } from '@app/utils/api';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method !== 'GET') {
      res.setHeader('Allow', ['GET']);
      res.status(405).end(`Method ${req.method} Not Allowed`);
      return;
    }

    const { Authorization, authorization } = req.headers || {};
    const authHeader = Authorization || authorization;
    if (!process.env.API_AUTH_SECRET || authHeader !== process.env.API_AUTH_SECRET) {
      res.status(401).json({ success: false, message: 'not authorized' });
      return;
    }

    const data = await getClientContactList();
    res.status(200).json({ success: true, data });
  } catch (error) {
    handleError(res, error);
  }
}

export default withApiLogging(handler);
