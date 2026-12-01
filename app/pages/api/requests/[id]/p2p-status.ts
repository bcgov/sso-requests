import type { NextApiRequest, NextApiResponse } from 'next';
import { authenticate } from '@app/utils/authenticate';
import { Session } from '@app/shared/interfaces';
import { handleError, withApiLogging } from '@app/utils/api';
import { processUserSession } from '@app/controllers/user';
import { getP2pSubsystemStatus } from '@app/controllers/p2p-services';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'GET') {
      const userSession = await authenticate(req.headers);
      if (!userSession) return res.status(401).json({ success: false, message: 'not authorized' });
      await processUserSession(userSession as Session);

      if (process.env.NEXT_PUBLIC_INCLUDE_P2P_SERVICES !== 'true') {
        return res.status(403).json({ success: false, message: 'P2P services not enabled' });
      }

      const { id } = req.query || {};
      const data = await getP2pSubsystemStatus(Number(id));
      return res.status(200).json(data);
    } else {
      res.setHeader('Allow', ['GET']);
      res.status(405).end(`Method ${req.method} Not Allowed`);
    }
  } catch (error) {
    handleError(res, error);
  }
}

export default withApiLogging(handler);
