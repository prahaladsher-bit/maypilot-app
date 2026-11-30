import { Queue } from 'bullmq';
import IORedis from 'ioredis';
export const connection = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379',{maxRetriesPerRequest:null});
export const publishQueue = new Queue('telegram-publish',{connection});
export const publishJobOptions = {
  attempts: 3,
  backoff: { type: 'maypilot-staggered', delay: 60000 },
  removeOnComplete: 500,
  removeOnFail: 1000
};
