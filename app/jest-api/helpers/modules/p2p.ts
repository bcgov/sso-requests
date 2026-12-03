import { testClient } from '../test-client';
import { API_BASE_PATH } from '../constants';
import p2pResourceServersHandler from '@app/pages/api/p2p-resource-servers';
import p2pAllowedAccessHandler from '@app/pages/api/requests/[id]/p2p-allowed-access';
import { P2PAccessRequest } from '@app/shared/interfaces';

export const getP2pResourceServers = async () => {
  return await testClient(p2pResourceServersHandler)
    .get(`${API_BASE_PATH}/p2p-resource-servers`)
    .set('Accept', 'application/json');
};

export const postP2pResourceServers = async () => {
  return await testClient(p2pResourceServersHandler)
    .post(`${API_BASE_PATH}/p2p-resource-servers`)
    .set('Accept', 'application/json');
};

export const getP2pAllowedAccess = async (integrationId: number, status?: string) => {
  const query = status ? `?status=${status}` : '';
  return await testClient(p2pAllowedAccessHandler)
    .get(`${API_BASE_PATH}/requests/${integrationId}/p2p-allowed-access${query}`)
    .set('Accept', 'application/json');
};

// The route params are inferred from the url, so an unmatched url leaves the integration id out.
export const getP2pAllowedAccessWithoutId = async () => {
  return await testClient(p2pAllowedAccessHandler)
    .get(`${API_BASE_PATH}/requests/p2p-allowed-access`)
    .set('Accept', 'application/json');
};

export const putP2pAllowedAccess = async (
  integrationId: number,
  data: Partial<P2PAccessRequest>,
  bearerToken?: string,
) => {
  const client = testClient(p2pAllowedAccessHandler)
    .put(`${API_BASE_PATH}/requests/${integrationId}/p2p-allowed-access`)
    .set('Accept', 'application/json');

  if (bearerToken !== undefined) client.set('Authorization', `Bearer ${bearerToken}`);

  return await client.type('json').send(data as object);
};

export const putP2pAllowedAccessWithRawAuthorization = async (
  integrationId: number,
  data: Partial<P2PAccessRequest>,
  authorization: string,
) => {
  return await testClient(p2pAllowedAccessHandler)
    .put(`${API_BASE_PATH}/requests/${integrationId}/p2p-allowed-access`)
    .set('Accept', 'application/json')
    .set('Authorization', authorization)
    .type('json')
    .send(data as object);
};

export const deleteP2pAllowedAccess = async (integrationId: number) => {
  return await testClient(p2pAllowedAccessHandler)
    .delete(`${API_BASE_PATH}/requests/${integrationId}/p2p-allowed-access`)
    .set('Accept', 'application/json');
};
