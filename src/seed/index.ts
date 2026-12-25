import type { AuthProvider } from '../ports/auth.ts';
import type { DataStore } from '../ports/repository.ts';
import { seedDemoUsers } from './demo.ts';
import { seedDemoRequests } from './demo-requests.ts';
import { seedDemoChats } from './demo-chats.ts';
import { seedDemoHouseholds } from './demo-households.ts';
import { scanAll } from '../modules/duplicates/matcher.ts';
import { backfillResidentIds } from '../modules/residentid/service.ts';
import { seedSakuna } from '../modules/sakuna/service.ts';
import { seedLguHotlines } from '../modules/coordination/seed.ts';
import { seedContent } from '../modules/content/service.ts';
import { seedAppContent } from '../modules/appcontent/service.ts';
import { seedDirectory } from '../modules/directory/service.ts';
import { seedTemplates } from '../modules/notifications/service.ts';
import { seedFaq } from '../modules/support/service.ts';
import { systemClock } from '../ports/clock.ts';
import { seedReference } from './reference.ts';
import { applyRoleRulings } from '../modules/access/role-rulings.ts';
import { normaliseRetiredSubs } from '../modules/access/retired-subs.ts';
import { applyCaseNoticeRulings } from '../modules/notifications/case-notice-rulings.ts';
import { seedCatalog } from '../modules/catalog/service.ts';
import { applyDokyuTwoServices, fillAppDescriptions, markTemplateSamples } from '../modules/catalog/dokyu-offer.ts';

/** Everything `npm run seed` loads. Synthetic data only. Later sprints add demo users, catalogue, content, … */
export async function seedAll(store: DataStore, auth: AuthProvider) {
  return {
    reference: await seedReference(store),
    retired_subs: await normaliseRetiredSubs(store),
    role_rulings: (await applyRoleRulings(store, systemClock)).filter((r) => r !== null).length,
    case_notice_rulings: (await applyCaseNoticeRulings(store, systemClock)).filter((r) => r !== null).length,
    catalog: await seedCatalog(store),
    dokyu_switched_off: (await applyDokyuTwoServices(store, systemClock))?.length ?? 0,
    template_samples_marked: (await markTemplateSamples(store, systemClock))?.length ?? 0,
    descriptions_filled: (await fillAppDescriptions(store, systemClock))?.length ?? 0,
    sakuna: await seedSakuna(store),
    lgu_hotlines: await seedLguHotlines(store),
    content: await seedContent(store, { samples: true, now: systemClock.now() }),
    app_content: await seedAppContent(store),
    directory: await seedDirectory(store),
    templates: await seedTemplates(store),
    faq: await seedFaq(store),
    demo_users: await seedDemoUsers(store, auth),
    demo_households: await seedDemoHouseholds(store),
    demo_duplicates: await scanAll(store, systemClock),
    demo_resident_ids: await store.run((tx) => backfillResidentIds(tx, systemClock, 3)),
    demo_requests: await seedDemoRequests(store, systemClock),
    demo_chats: await seedDemoChats(store, systemClock),
  };
}
