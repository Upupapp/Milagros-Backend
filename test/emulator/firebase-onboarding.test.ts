import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, mock } from 'node:test';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { buildTestApp } from '../helpers.ts';
import { MemoryEngine, type ChangedCollection } from '../../src/adapters/data/memory/engine.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { C } from '../../src/data/collections.ts';
import { IdentityService } from '../../src/modules/identity/service.ts';

class FaultProjection extends MemoryEngine {
  protected override readonly persistsRows = true;
  failOccupation: string | null = null;
  protected override async persist(changed: Map<string, ChangedCollection>) {
    if (
      this.failOccupation &&
      changed
        .get(C.individuals.name)
        ?.rows()
        .some((r) => (r as unknown as { occupation: string }).occupation === this.failOccupation)
    ) {
      this.failOccupation = null;
      throw new Error('SYNTHETIC_FILE_PERSIST_FAILURE');
    }
  }
}

it(
  'actual loopback SDK onboarding: stable owner recovery, cloud profile authority, assigned registry and unchanged support',
  { skip: process.env['MILAGROS_FIREBASE_EMULATOR_TEST'] !== 'true', timeout: 90000 },
  async () => {
    for (const key of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST'])
      assert.match(process.env[key] ?? '', /^127\.0\.0\.1:\d+$/);
    const suffix = randomUUID(),
      password = 'Synthetic-Pass1';
    const allowlist = ['onboarding', 'rightful', 'unrelated', 'fresh', 'concurrent']
      .map((prefix) => `${prefix}-${suffix}@example.test`)
      .join(',');
    const project = 'demo-milagros-onboarding',
      clock = new ManualClock(),
      ids = new SequentialIdGen(),
      store = new FaultProjection(clock, ids);
    const app = await buildTestApp(
      {
        AUTH_PROVIDER: 'firebase',
        FIREBASE_PROJECT_ID: project,
        FIREBASE_WEB_API_KEY: 'local',
        FIREBASE_CITIZEN_ONBOARDING: 'true',
        FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: allowlist,
      },
      { store, clock, ids },
    );
    const sdk = getApps().find((a) => a.name === `milagros-${project}`)!,
      db = getFirestore(sdk),
      auth = getAuth(sdk);
    const body = {
      client_uuid: randomUUID(),
      first_name: 'Synthetic',
      last_name: 'Onboarding',
      birthdate: '2009-01-01',
      sex: 'Prefer not' as const,
      mobile: '09900001234',
      email: `onboarding-${suffix}@example.test`,
      barangay: 'Tawad',
      password,
      terms_accepted: true as const,
    };
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, token?: string) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        ...(payload ? { payload } : {}),
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      });
    const originalFetch = globalThis.fetch;
    let signupCalls = 0,
      providerCalls = 0;
    const fetchSpy = mock.method(globalThis, 'fetch', (async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('identitytoolkit')) providerCalls++;
      if (String(args[0]).includes('accounts:signUp?')) signupCalls++;
      return originalFetch(...args);
    }) as typeof fetch);
    try {
      let cloudDispatches = 0;
      const cloudGuard = mock.method(app.deps.onboarding as unknown as { db(): unknown }, 'db', () => {
        cloudDispatches++;
        throw new Error('OUTSIDE_COHORT_CLOUD_DISPATCH');
      });
      try {
        const outside = await call('POST', '/citizen/register', { ...body, email: `outside-${suffix}@example.test` });
        assert.equal(outside.statusCode, 503);
        assert.equal(outside.json().error.code, 'ONBOARDING_UNAVAILABLE');
        const outsideWithStaleSession = await call(
          'POST',
          '/citizen/register',
          { ...body, email: `outside-${suffix}@example.test` },
          'stale-session',
        );
        assert.equal(outsideWithStaleSession.statusCode, 503);
        assert.equal(outsideWithStaleSession.json().error.code, 'ONBOARDING_UNAVAILABLE');
        assert.equal(cloudDispatches, 0);
        assert.equal(providerCalls, 0);
      } finally {
        cloudGuard.mock.restore();
      }
      const rightful = await auth.createUser({ email: `rightful-${suffix}@example.test`, password });
      const unprovenBody = {
        ...body,
        client_uuid: randomUUID(),
        email: rightful.email!,
        mobile: '09900001231',
        password: 'Wrong-Pass1',
      };
      const unproven = await call('POST', '/citizen/register', unprovenBody);
      assert.ok([409, 503].includes(unproven.statusCode));
      const rightfulAttempt = await call('POST', '/citizen/register', {
        ...unprovenBody,
        client_uuid: randomUUID(),
        mobile: '09900001232',
        password,
      });
      assert.equal(
        rightfulAttempt.statusCode,
        201,
        'wrong-password attempt must not reserve the rightful email: ' + `HTTP ${rightfulAttempt.statusCode}; body omitted`,
      );
      const unrelated = await call('POST', '/citizen/register', {
        ...body,
        client_uuid: randomUUID(),
        email: `unrelated-${suffix}@example.test`,
        mobile: unprovenBody.mobile,
      });
      assert.equal(
        unrelated.statusCode,
        201,
        'unproven attempt must not reserve an unrelated mobile: ' + `HTTP ${unrelated.statusCode}; body omitted`,
      );
      signupCalls = 0;
      const legacy = await auth.createUser({ email: `legacy-${suffix}@example.test`, password });
      const seeded = await new IdentityService(app.deps).register(
        { ...body, mobile: '09900001230', email: legacy.email! },
        { identity: { uid: legacy.uid, email: legacy.email!, phone: null }, user: null },
      );
      await db
        .collection('milagros_user_mappings')
        .doc(legacy.uid)
        .set({ firebase_uid: legacy.uid, canonical_user_id: seeded.me.user!.id, enabled: true });
      const legacyLogin = await call('POST', '/auth/sign-in', { method: 'password', identifier: legacy.email!, password });
      assert.equal(legacyLogin.statusCode, 200);
      const legacyReport = await call(
        'POST',
        '/citizen/problem-reports',
        { client_uuid: randomUUID(), category: 'App issue', text: 'Preserved pre-existing support record.' },
        legacyLogin.json().token,
      );
      assert.equal(legacyReport.statusCode, 201);
      const legacyBefore = (await call('GET', '/citizen/problem-reports', undefined, legacyLogin.json().token)).json();
      const invalid = await call('POST', '/citizen/register', { ...body, birthdate: '2099-01-01' });
      assert.equal(invalid.statusCode, 400, `HTTP ${invalid.statusCode}; body omitted`);
      assert.equal(signupCalls, 0);
      const unknownBarangay = await call('POST', '/citizen/register', { ...body, barangay: 'Not a barangay' });
      assert.equal(unknownBarangay.statusCode, 400);
      assert.equal(signupCalls, 0);
      // Cloud canonical commit succeeds but local projection fails once: no fake success or second signup.
      const projectRows = store.projectAuthority.bind(store);
      let failProjection = true;
      const fail = mock.method(store, 'projectAuthority', async (...args: Parameters<typeof store.projectAuthority>) => {
        if (failProjection && args[0].has(C.users.name)) {
          failProjection = false;
          throw new Error('SYNTHETIC_PROJECTION_FAILURE');
        }
        return projectRows(...args);
      });
      const uncertain = await call('POST', '/citizen/register', body);
      assert.equal(uncertain.statusCode, 503, `HTTP ${uncertain.statusCode}; body omitted`);
      assert.equal(uncertain.json().error.code, 'REGISTRATION_PENDING');
      fail.mock.restore();
      assert.equal(signupCalls, 1);
      const recovered = await call('POST', '/citizen/register', body);
      assert.equal(recovered.statusCode, 200, `HTTP ${recovered.statusCode}; body omitted`);
      const session = recovered.json(),
        accountId = session.me.account.id,
        userId = session.me.user.id;
      assert.notEqual(accountId, userId);
      assert.equal(session.me.status, 'Unverified');
      assert.equal(signupCalls, 1);
      const changed = await call('POST', '/citizen/register', { ...body, last_name: 'Changed' });
      assert.equal(changed.statusCode, 409);
      assert.equal(changed.json().error.code, 'REGISTRATION_CONFLICT');
      const duplicate = await call('POST', '/citizen/register', { ...body, client_uuid: randomUUID() });
      assert.equal(duplicate.statusCode, 409);
      assert.equal(signupCalls, 1);
      const wrongOwner = await call('POST', '/citizen/register', { ...body, password: 'Wrong-Pass1' });
      assert.equal(wrongOwner.statusCode, 503);
      assert.equal(signupCalls, 1);
      const uid = (await auth.getUserByEmail(body.email)).uid;
      const canonical = (await db.collection('milagros_citizens').doc(uid).get()).data()!;
      assert.equal(canonical['account'].id, accountId);
      assert.equal(canonical['user'].id, userId);
      const registrationEvents = (await store.repo(C.outboxEvents).all()).filter(
        (event) => event.type === 'account.registered' && event.entity_id === accountId,
      );
      assert.equal(registrationEvents.length, 1);
      const eventId = registrationEvents[0]!.id;
      assert.equal(canonical['registrationEvent'].id, eventId);
      // Simulate missing initial projection, then two refreshes racing normal event dispatch.
      await store.repo(C.outboxEvents).delete(eventId);
      const importRows = store.projectAuthority.bind(store);
      let holdEventImport = true,
        enteredEvent!: () => void,
        releaseEvent!: () => void;
      const eventEntered = new Promise<void>((resolve) => {
        enteredEvent = resolve;
      });
      const eventBarrier = new Promise<void>((resolve) => {
        releaseEvent = resolve;
      });
      const eventRace = mock.method(store, 'projectAuthority', async (...args: Parameters<typeof store.projectAuthority>) => {
        if (holdEventImport && args[0].has(C.outboxEvents.name)) {
          holdEventImport = false;
          enteredEvent();
          await eventBarrier;
        }
        return importRows(...args);
      });
      let dispatchedEvent;
      try {
        const firstRead = Promise.resolve(call('GET', '/citizen/profile', undefined, session.token));
        await eventEntered;
        assert.equal((await call('GET', '/citizen/profile', undefined, session.token)).statusCode, 200);
        await app.deps.events.dispatch(clock.now());
        dispatchedEvent = await store.repo(C.outboxEvents).require(eventId);
        assert.ok(dispatchedEvent.dispatched_at);
        releaseEvent();
        assert.equal((await firstRead).statusCode, 200);
        assert.deepEqual(
          await store.repo(C.outboxEvents).require(eventId),
          dispatchedEvent,
          'late hydration must not rewind dispatched state',
        );
      } finally {
        releaseEvent();
        eventRace.mock.restore();
      }
      await app.deps.background.drain();
      const welcomeJob = await store.repo(C.jobs).findOne({ key: `${eventId}:notify-welcome` });
      const duplicateJob = await store.repo(C.jobs).findOne({ key: `${eventId}:duplicates-match` });
      assert.equal(welcomeJob?.status, 'done');
      assert.equal(duplicateJob?.status, 'done');
      assert.ok(
        (await store.repo(C.duplicateCandidates).all()).some(
          (candidate) =>
            candidate.detected_by === 'register' && (candidate.a_account_id === accountId || candidate.b_account_id === accountId),
        ),
      );
      const notices = (await store.repo(C.notifications).all({ user_id: userId })).filter((notice) => notice.kind === 'account.welcome');
      assert.equal(notices.length, 1);
      const sameRegistration = await call('POST', '/citizen/register', body);
      assert.equal(sameRegistration.statusCode, 200);
      assert.equal(
        (await store.repo(C.outboxEvents).all()).filter((event) => event.type === 'account.registered' && event.entity_id === accountId)
          .length,
        1,
      );
      assert.deepEqual(await store.repo(C.outboxEvents).require(eventId), dispatchedEvent);
      await app.deps.background.drain();
      assert.equal(
        (await store.repo(C.notifications).all({ user_id: userId })).filter((notice) => notice.kind === 'account.welcome').length,
        1,
      );
      assert.equal((await store.repo(C.households).all()).length, 0);
      assert.equal((await store.repo(C.families).all()).length, 0);
      const profile = await call('GET', '/citizen/profile', undefined, session.token);
      assert.equal(profile.statusCode, 200, `HTTP ${profile.statusCode}; body omitted`);
      const saved = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Synthetic occupation' }, expected_version: profile.json().version },
        session.token,
      );
      assert.equal(saved.statusCode, 200, `HTTP ${saved.statusCode}; body omitted`);
      assert.equal(saved.json().profile.personal.occupation, 'Synthetic occupation');
      const stale = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Stale' }, expected_version: profile.json().version },
        session.token,
      );
      assert.equal(stale.statusCode, 409);
      assert.equal((await db.collection('milagros_citizens').doc(uid).get()).data()?.['individual'].occupation, 'Synthetic occupation');
      const transaction = db.runTransaction.bind(db);
      const deniedWrite = mock.method(db, 'runTransaction', async () => {
        throw new Error('SYNTHETIC_IAM_DENIAL');
      });
      const denied = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Must not commit' }, expected_version: saved.json().version },
        session.token,
      );
      assert.equal(denied.statusCode, 503, `HTTP ${denied.statusCode}; body omitted`);
      assert.equal(denied.json().error.code, 'PROFILE_UNAVAILABLE');
      deniedWrite.mock.restore();
      assert.equal((await store.repo(C.individuals).findOne({ account_id: accountId }))!.occupation, 'Synthetic occupation');
      assert.equal((await db.collection('milagros_citizens').doc(uid).get()).data()?.['individual'].occupation, 'Synthetic occupation');
      assert.equal(typeof transaction, 'function');
      // Deliberately stale local projection must be replaced by cloud authority on the next own request.
      const localIndividual = (await store.repo(C.individuals).findOne({ account_id: accountId }))!;
      await store.projectAuthority(new Map([[C.individuals.name, [{ ...localIndividual, occupation: 'Wrong local projection' }]]]));
      const reread = await call('GET', '/citizen/profile', undefined, session.token);
      assert.equal(reread.json().profile.personal.occupation, 'Synthetic occupation');
      store.failOccupation = 'Cloud committed despite file failure';
      const fileFailure = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: store.failOccupation }, expected_version: reread.json().version },
        session.token,
      );
      assert.equal(fileFailure.statusCode, 500, `HTTP ${fileFailure.statusCode}; body omitted`);
      assert.equal((await store.repo(C.individuals).findOne({ account_id: accountId }))!.occupation, 'Synthetic occupation');
      assert.equal(
        (await db.collection('milagros_citizens').doc(uid).get()).data()?.['individual'].occupation,
        'Cloud committed despite file failure',
      );
      const rehydrated = await call('GET', '/citizen/profile', undefined, session.token);
      assert.equal(rehydrated.json().profile.personal.occupation, 'Cloud committed despite file failure');
      const restored = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Synthetic occupation' }, expected_version: rehydrated.json().version },
        session.token,
      );
      assert.equal(restored.statusCode, 200, `HTTP ${restored.statusCode}; body omitted`);
      // B already passed hydration when A commits cloud but fails local persistence.
      const realHydrate = app.deps.onboarding!.refresh.bind(app.deps.onboarding!);
      let holdHydrated = true,
        releaseHydrated!: () => void,
        enteredHydrated!: () => void;
      const hydratedBarrier = new Promise<void>((resolve) => {
        releaseHydrated = resolve;
      });
      const hydratedEntered = new Promise<void>((resolve) => {
        enteredHydrated = resolve;
      });
      const heldHydrate = mock.method(app.deps.onboarding!, 'refresh', async (requestedUid: string) => {
        await realHydrate(requestedUid);
        if (requestedUid === uid && holdHydrated) {
          holdHydrated = false;
          enteredHydrated();
          await hydratedBarrier;
        }
      });
      try {
        const staleWrite = Promise.resolve(
          call(
            'PATCH',
            '/citizen/profile',
            { personal: { civil_status: 'Single' }, expected_version: restored.json().version },
            session.token,
          ),
        );
        await hydratedEntered;
        store.failOccupation = 'Inflight cloud must survive';
        const failedProjection = await call(
          'PATCH',
          '/citizen/profile',
          { personal: { occupation: store.failOccupation }, expected_version: restored.json().version },
          session.token,
        );
        assert.equal(failedProjection.statusCode, 500);
        const committedBeforeLegacy = (await db.collection('milagros_citizens').doc(uid).get()).data()!;
        const legacyProfile = await call('GET', '/citizen/profile', undefined, legacyLogin.json().token);
        const legacySave = await call(
          'PATCH',
          '/citizen/profile',
          { personal: { occupation: 'Independent legacy change' }, expected_version: legacyProfile.json().version },
          legacyLogin.json().token,
        );
        assert.equal(legacySave.statusCode, 200, `HTTP ${legacySave.statusCode}; body omitted`);
        const legacyRefresh = await call('POST', '/auth/refresh', { refresh_token: legacyLogin.json().refresh_token });
        assert.equal(legacyRefresh.statusCode, 200);
        assert.deepEqual(
          (await db.collection('milagros_citizens').doc(uid).get()).data(),
          committedBeforeLegacy,
          'unrelated legacy profile/session changes cannot republish stale cloud fields/history',
        );
        releaseHydrated();
        assert.equal((await staleWrite).statusCode, 409);
        assert.deepEqual((await db.collection('milagros_citizens').doc(uid).get()).data(), committedBeforeLegacy);
      } finally {
        releaseHydrated();
        heldHydrate.mock.restore();
      }
      const recoveredInflight = await call('GET', '/citizen/profile', undefined, session.token);
      assert.equal(recoveredInflight.json().profile.personal.occupation, 'Inflight cloud must survive');
      const recoveredSave = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Synthetic occupation' }, expected_version: recoveredInflight.json().version },
        session.token,
      );
      assert.equal(recoveredSave.statusCode, 200);
      const onboarding = app.deps.onboarding!;
      const oldCloud = (await db.collection('milagros_citizens').doc(uid).get()).data();
      const realRefresh = onboarding.refresh.bind(onboarding);
      let firstRefresh = true;
      let release!: () => void, entered!: () => void;
      const barrier = new Promise<void>((resolve) => {
          release = resolve;
        }),
        inFlight = new Promise<void>((resolve) => {
          entered = resolve;
        });
      const delayed = mock.method(onboarding, 'refresh', async (requestedUid: string) => {
        if (requestedUid === uid && firstRefresh) {
          firstRefresh = false;
          entered();
          await barrier;
          await (onboarding as unknown as { projectBundle(uid: string, data: unknown): Promise<void> }).projectBundle(uid, oldCloud);
        } else await realRefresh(requestedUid);
      });
      try {
        const lateRead = call('GET', '/citizen/profile', undefined, session.token);
        // Fastify inject is lazy until consumed.
        const runningRead = Promise.resolve(lateRead);
        await inFlight;
        const newer = await call(
          'PATCH',
          '/citizen/profile',
          { personal: { occupation: 'Newer profile' }, expected_version: recoveredSave.json().version },
          session.token,
        );
        assert.equal(newer.statusCode, 200, `HTTP ${newer.statusCode}; body omitted`);
        release();
        assert.equal((await runningRead).statusCode, 409);
      } finally {
        release();
        delayed.mock.restore();
      }
      const latest = await call('GET', '/citizen/profile', undefined, session.token);
      assert.equal(latest.json().profile.personal.occupation, 'Newer profile');
      const finalProfile = await call(
        'PATCH',
        '/citizen/profile',
        { personal: { occupation: 'Synthetic occupation' }, expected_version: latest.json().version },
        session.token,
      );
      assert.equal(finalProfile.statusCode, 200, `HTTP ${finalProfile.statusCode}; body omitted`);
      const staffIdentity = await auth.createUser({ email: `staff-${suffix}@example.test`, password });
      const staff = await store.repo(C.users).insert({
        auth_uid: staffIdentity.uid,
        kind: 'staff',
        email: staffIdentity.email!,
        mobile: null,
        display_name: 'Explicit synthetic staff',
        person_id: 'assigned-staff',
        disabled_at: null,
        token_version: 0,
        demo: false,
      });
      const staffProfile = await store.repo(C.staffProfiles).insert({
        user_id: staff.id,
        person_id: 'assigned-staff',
        display_name: staff.display_name,
        role_title: 'Staff',
        role_key: null,
        super_admin: false,
        scope: ['Tawad'],
      });
      await store.repo(C.staffGrants).insert({ staff_id: staffProfile.id, tab: 'residents', subs: ['resident-registry'], items: {} });
      await db
        .collection('milagros_user_mappings')
        .doc(staffIdentity.uid)
        .set({ firebase_uid: staffIdentity.uid, canonical_user_id: staff.id, enabled: true });
      const login = await call('POST', '/auth/sign-in', { method: 'password', identifier: staffIdentity.email!, password });
      assert.equal(login.statusCode, 200, `HTTP ${login.statusCode}; body omitted`);
      const detail = await call('GET', `/staff/residents/${accountId}`, undefined, login.json().token);
      assert.equal(detail.statusCode, 200, `HTTP ${detail.statusCode}; body omitted`);
      assert.equal(detail.json().id, accountId);
      assert.equal(detail.json().occupation, 'Synthetic occupation');
      assert.equal((await call('GET', '/staff/residents', undefined, session.token)).statusCode, 403);
      assert.equal((await call('GET', '/citizen/profile', undefined, login.json().token)).statusCode, 403);
      assert.equal((await call('GET', '/citizen/profile')).statusCode, 401);
      const report = await call(
        'POST',
        '/citizen/problem-reports',
        { client_uuid: randomUUID(), category: 'App issue', text: 'Synthetic onboarding support regression.' },
        session.token,
      );
      assert.equal(report.statusCode, 201, `HTTP ${report.statusCode}; body omitted`);
      assert.equal((await call('GET', '/citizen/problem-reports', undefined, session.token)).json().items.length, 1);
      const refresh = await call('POST', '/auth/refresh', { refresh_token: session.refresh_token });
      assert.equal(refresh.statusCode, 200, `HTTP ${refresh.statusCode}; body omitted`);
      const logout = await call('POST', '/auth/sign-out', { refresh_token: refresh.json().refresh_token }, refresh.json().token);
      assert.equal(logout.json().signed_out, 'session');
      assert.equal((await call('GET', '/auth/me', undefined, refresh.json().token)).statusCode, 401);
      assert.equal(signupCalls, 1);
      // Definitive new attempt: simulate signUp accepted with its HTTP response lost, then reconcile by UID/password.
      fetchSpy.mock.restore();
      let lostOnce = true;
      let additionalSignups = 0;
      const lost = mock.method(globalThis, 'fetch', (async (...args: Parameters<typeof fetch>) => {
        const response = await originalFetch(...args);
        if (String(args[0]).includes('accounts:signUp?')) {
          additionalSignups++;
          if (lostOnce) {
            lostOnce = false;
            throw new Error('SYNTHETIC_SIGNUP_RESPONSE_LOST');
          }
        }
        return response;
      }) as typeof fetch);
      try {
        const freshBody = { ...body, client_uuid: randomUUID(), mobile: '09900001235', email: `fresh-${suffix}@example.test` };
        const fresh = await call('POST', '/citizen/register', freshBody);
        assert.equal(fresh.statusCode, 201, `HTTP ${fresh.statusCode}; body omitted`);
        const repeated = await call('POST', '/citizen/register', freshBody);
        assert.equal(repeated.statusCode, 200, `HTTP ${repeated.statusCode}; body omitted`);
        assert.equal(repeated.json().me.account.id, fresh.json().me.account.id);
        assert.equal(additionalSignups, 1);
        assert.equal(
          (await store.repo(C.outboxEvents).all()).filter(
            (event) => event.type === 'account.registered' && event.entity_id === fresh.json().me.account.id,
          ).length,
          1,
        );
        assert.equal((await store.repo(C.households).all()).length, 0);
        const concurrentBody = { ...body, client_uuid: randomUUID(), mobile: '09900001236', email: `concurrent-${suffix}@example.test` };
        const concurrent = await Promise.all([
          call('POST', '/citizen/register', concurrentBody),
          call('POST', '/citizen/register', concurrentBody),
        ]);
        assert.ok(
          concurrent.some((r) => r.statusCode === 201 || r.statusCode === 200),
          concurrent.map((r) => `HTTP ${r.statusCode}; body omitted`).join('\n'),
        );
        for (const response of concurrent)
          assert.ok([200, 201, 503].includes(response.statusCode), `HTTP ${response.statusCode}; body omitted`);
        const converged = await call('POST', '/citizen/register', concurrentBody);
        assert.equal(converged.statusCode, 200, `HTTP ${converged.statusCode}; body omitted`);
        assert.equal(additionalSignups, 2, 'one signup dispatch per new operation, including concurrent submissions');
      } finally {
        lost.mock.restore();
      }
      // New process-equivalent empty local projection reads the committed cloud canonical identity/profile.
      const freshStore = new MemoryEngine(clock, new SequentialIdGen());
      const reopened = await buildTestApp(
        {
          AUTH_PROVIDER: 'firebase',
          FIREBASE_PROJECT_ID: project,
          FIREBASE_WEB_API_KEY: 'local',
          FIREBASE_CITIZEN_ONBOARDING: 'true',
          FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: allowlist,
        },
        { store: freshStore, clock },
      );
      try {
        const signin = await reopened.inject({
          method: 'POST',
          url: '/api/v1/auth/sign-in',
          payload: { method: 'password', identifier: body.email, password },
        });
        assert.equal(signin.statusCode, 200, `HTTP ${signin.statusCode}; body omitted`);
        assert.equal(signin.json().user.id, userId);
        const current = await reopened.inject({
          method: 'GET',
          url: '/api/v1/citizen/profile',
          headers: { authorization: `Bearer ${signin.json().token}` },
        });
        assert.equal(current.statusCode, 200, `HTTP ${current.statusCode}; body omitted`);
        assert.equal(current.json().account.id, accountId);
        assert.equal(current.json().profile.personal.occupation, 'Synthetic occupation');
        assert.equal((await freshStore.repo(C.households).all()).length, 0);
      } finally {
        await reopened.close();
        await freshStore.close();
      }
      assert.deepEqual((await call('GET', '/citizen/problem-reports', undefined, legacyLogin.json().token)).json(), legacyBefore);
      assert.equal(
        (await db.collection('milagros_citizens').doc(legacy.uid).get()).exists,
        false,
        'legacy support user was never migrated',
      );
    } finally {
      fetchSpy.mock.restore();
      await app.close();
      await store.close();
      await deleteApp(sdk);
    }
  },
);
