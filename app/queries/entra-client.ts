import { models } from '@app/shared/sequelize/models/models';

export const getEntraClientByRequestId = async (
  data: { integrationId: number; environment: string },
  options: { plain?: boolean } = {},
) => {
  return await models.entraClient.findAll({
    where: {
      requestId: data.integrationId,
      environment: data.environment,
    },
    ...(options.plain ? { plain: true } : {}),
  });
};

export const getEntraApplicationNames = async (requestId: number) => {
  const environmentOrder = ['dev', 'test', 'prod'];
  const clients = (await models.entraClient.findAll({
    where: { requestId },
    attributes: ['appName', 'environment'],
    raw: true,
  })) as Array<{ appName: string | null; environment: string }>;

  return clients
    .filter((client) => !!client.appName)
    .sort((left, right) => environmentOrder.indexOf(left.environment) - environmentOrder.indexOf(right.environment))
    .map((client) => client.appName as string);
};

export const saveEntraClient = async (
  data: {
    appName: string;
    appId: string;
    keyThumbprint: string | null;
    servicePrincipalId: string;
    environment: string;
    requestId: number;
  },
  options: { plain?: boolean } = {},
) => {
  return await models.entraClient.create(data, options);
};

export const fetchAllEntraClients = async (environment: string, options: { plain?: boolean } = {}) => {
  return await models.entraClient.findAll({
    where: {
      environment,
    },
    ...(options.plain ? { plain: true } : {}),
  });
};
