import type { Config } from '../../config/env.ts';
import type { Deps } from '../../container.ts';
import { cleanupOrphans } from '../files/service.ts';

/** Domain event → notification wiring, plus recurring jobs. Later sprints add their handlers here. */
export function registerDomainHandlers(deps: Deps, config: Config): void {
  const { events, notifier, store, jobs } = deps;

  events.on('account.registered', 'notify-welcome', async (e) => {
    const userId = String(e.payload['user_id']);
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId, category: 'account', kind: 'account.welcome', level: 'info', event_id: e.id,
        title: 'Welcome to Milagros',
        body: `Your account ${String(e.payload['resident_no'])} is ready. Verify your identity to request Dokyu documents and Tulong assistance.`,
        deep_link: 'milagros://verification',
        data: { resident_no: String(e.payload['resident_no']) },
      }),
    );
  });

  events.on('resident.transferred', 'notify-transfer', async (e) => {
    const userId = e.payload['user_id'];
    if (typeof userId !== 'string') return;
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId, category: 'account', kind: 'resident.transferred', level: 'info', event_id: e.id,
        title: 'Your barangay was updated',
        body: `The LGU moved your record from ${String(e.payload['from'])} to ${String(e.payload['to'])}.`,
        deep_link: 'milagros://profile',
      }),
    );
  });

  jobs.register('files.cleanup', async () => {
    await cleanupOrphans(deps, config.FILES_ORPHAN_HOURS);
  });
  jobs.every('files.cleanup', 3600_000);
}
