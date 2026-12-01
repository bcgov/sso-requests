import type { Session } from '@app/shared/interfaces';
import { instance } from './axios';

export const listP2pResourceServers = async (session: Session) => {
  try {
    const result = await instance.get('/p2p-resource-servers').then((res) => res.data);
    return [result, null];
  } catch (err) {
    return [null, err];
  }
};

export const getP2pAllowedAccessForClient = async (session: Session, requestId: number, status: string) => {
  try {
    const result = await instance
      .get(`/requests/${requestId}/p2p-allowed-access?status=${status}`)
      .then((res) => res.data);
    return [result, null];
  } catch (err) {
    return [null, err];
  }
};

export const getP2pSubsytemStatus = async (requestId: number) => {
  try {
    const result = await instance.get(`/requests/${requestId}/p2p-status`).then((res) => res.data);
    return [result, null];
  } catch (err) {
    return [null, err];
  }
};
