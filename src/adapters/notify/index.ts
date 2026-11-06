import type { Config } from '../../config/env.ts';
import type { NotificationChannel } from '../../ports/notify.ts';
import { createFcmChannel } from './fcm.ts';
import { MockChannel } from './mock.ts';

export function createChannel(config: Config): NotificationChannel {
  if (config.NOTIFY === 'fcm') return createFcmChannel(config.FIREBASE_PROJECT_ID!);
  return new MockChannel();
}
