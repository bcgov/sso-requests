import RedisClient from 'ioredis';
import createHttpError from 'http-errors';

let redisClient: RedisClient | null = null;

export const getRedisClient = (): RedisClient => {
  if (redisClient) return redisClient;

  if (!process.env.REDIS_HOST) {
    throw new createHttpError.ServiceUnavailable('Redis is not configured');
  }

  redisClient = new RedisClient({
    role: 'master',
    name: 'mymaster',
    sentinels: [{ host: process.env.REDIS_HOST, port: 26379 }],
  });

  return redisClient;
};
