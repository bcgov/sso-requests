import { models } from '@app/shared/sequelize/models/models';
import type { Transaction } from 'sequelize';
import { P2PAccessRequest } from '@app/shared/interfaces';

export const createP2pAccessRequest = async (
  submissionId: string,
  userDisplayName: string,
  requestId: number,
  p2pRequestData: P2PAccessRequest,
  transaction?: Transaction,
) => {
  return await models.P2pRequest.create(
    {
      request_id: requestId,
      submission_id: submissionId,
      requester: userDisplayName,
      access_request: p2pRequestData,
    },
    { transaction },
  );
};
