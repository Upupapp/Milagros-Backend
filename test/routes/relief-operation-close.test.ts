// Relief plan 4.1 (owner's decisions, 18 Dec 2026): relief operations are regular or for a disaster, and are closed with
// a reason. A closed operation takes no new requests; packs approved in it can still be handed out. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { RULES } from '../../src/modules/relief-rules/schemas.ts';
import { key } from '../relief-rules-fixtures.ts';

type Json = Record<string, unknown> & { id: string; version: number };
/** The data part of an operation as read: what a client sends back in an edit. */
const strip = (row: Record<string, unknown>) => {
  const {
    id: _i,
    version: _v,
    created_at: _c,
    updated_at: _u,
    status: _s,
    closed_at: _ca,
    closed_by_user_id: _cb,
    close_reason: _cr,
    ...data
  } = row;
  return data;
};

it('creates regular and disaster operations, counts who closing affects, and closes one with a reason', async () => {
  const app = await buildDemoApp();
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const now = app.deps.clock.now();
    const provenance = {
      source: 'SYNTHETIC operation',
      checked_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 86400000).toISOString(),
    };
    const data = (kind: 'regular' | 'disaster', event_id: string | null) => ({
      office_id: f.office.id,
      code: randomUUID(),
      name: 'SYNTHETIC ' + kind + ' relief',
      opens_at: now.toISOString(),
      closes_at: provenance.expires_at,
      event_id,
      active: true,
      provenance,
      kind,
    });
    const regular = await f.okay('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: data('regular', null) });
    assert.equal(regular.kind, 'regular');
    const noEvent = await f.call('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: data('disaster', null) });
    assert.equal(noEvent.statusCode, 422);
    assert.equal(noEvent.json().error.code, 'RELIEF_OPERATION_EVENT_REQUIRED');

    // One approved and one in review in the fixture's operation.
    const approved = await f.approved();
    const reviewing = await f.intake();
    await f.okay('POST', '/staff/relief-operations/' + reviewing + '/mapping', f.reviewer, f.mapBody(await f.operation(reviewing)));
    const impact = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer);
    assert.deepEqual([impact.open, impact.approved, impact.under_review, impact.waiting], [true, 1, 1, 0]);
    assert.deepEqual(
      impact.programs.map((p: { key: string }) => p.key),
      [f.svc.key],
    );

    // Closing needs Manage relief catalogue and a reason.
    const cycle = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa);
    const viewer = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.reviewer, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: 'SYNTHETIC: the flood response ended',
    });
    assert.equal(viewer.statusCode, 403);
    const blank = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: ' ',
    });
    assert.equal(blank.statusCode, 400);
    const body = { client_uuid: randomUUID(), expected_version: cycle.version, reason: 'SYNTHETIC: the flood response ended' };
    const closed = await f.okay('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, body);
    assert.equal(closed.active, false);
    assert.equal(closed.close_reason, 'SYNTHETIC: the flood response ended');
    assert.ok(closed.closed_at);
    // An exact retry answers with the record; closing again is refused.
    assert.equal((await f.okay('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, body)).version, closed.version);
    const again = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, {
      ...body,
      client_uuid: randomUUID(),
      expected_version: closed.version,
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'RELIEF_OPERATION_CLOSED');
    assert.equal((await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer)).open, false);

    // No new request can be put into it; the approved pack can still be handed out.
    const later = await f.operation(await f.intake());
    assert.equal(
      later.programs.some((p: { program: { key: string } }) => p.program.key === f.svc.key),
      false,
    );
    // Portal batch (25 Dec 2026): until the family has it, the pack counts as approved, and is also named as released.
    const counted = async () => {
      const n = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer);
      return [n.approved, n.released];
    };
    await f.reserve(approved.id);
    assert.deepEqual(await counted(), [1, 0]);
    await f.release(approved.id);
    assert.deepEqual(await counted(), [1, 1]);
    await f.okay('POST', '/staff/relief-operations/' + approved.id + '/receipts', f.reviewer, await f.receiveBody(approved.id));
    assert.deepEqual(await counted(), [0, 0]);
  } finally {
    await app.close();
  }
});

// Archive (22 Dec 2026): a closed operation is put away from the working lists and can be brought back. While archived it
// is not edited or closed, and no rule is saved or published for it.
it('archives only a closed operation, refuses edits, close and rules while archived, filters the list and unarchives', async () => {
  const app = await buildDemoApp();
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const now = app.deps.clock.now();
    const provenance = {
      source: 'SYNTHETIC operation',
      checked_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 86400000).toISOString(),
    };
    const make = async (extra: Record<string, unknown> = {}) =>
      (await f.okay('POST', '/staff/relief-cycles', f.sa, {
        client_uuid: randomUUID(),
        data: {
          office_id: f.office.id,
          code: randomUUID(),
          name: 'SYNTHETIC archive operation',
          opens_at: now.toISOString(),
          closes_at: provenance.expires_at,
          event_id: null,
          active: true,
          provenance,
          ...extra,
        },
      })) as Json;
    const post = (op: Json, action: string, h = f.sa, body: Record<string, unknown> = {}) =>
      f.call('POST', `/staff/relief-cycles/${op.id}/${action}`, h, {
        client_uuid: randomUUID(),
        expected_version: op.version,
        ...(action === 'close' ? { reason: 'SYNTHETIC: done' } : {}),
        ...body,
      });
    const edit = (op: Json, data: Record<string, unknown>) =>
      f.call('PATCH', '/staff/relief-cycles/' + op.id, f.sa, { client_uuid: randomUUID(), expected_version: op.version, data });
    const code = (r: Awaited<ReturnType<typeof post>>, status: number) => {
      assert.equal(r.statusCode, status, r.body);
      return r.json().error.code;
    };

    const op = await make();
    assert.equal(op.archived_at, null, 'always present, null when not archived');
    // Not closed yet; only Manage relief catalogue; a strict body.
    assert.equal(code(await post(op, 'archive'), 409), 'RELIEF_OPERATION_NOT_CLOSED');
    assert.equal((await post(op, 'archive', f.reviewer)).statusCode, 403);
    assert.equal((await post(op, 'archive', f.sa, { reason: 'extra' })).statusCode, 400);
    assert.equal(code(await post(op, 'unarchive'), 409), 'RELIEF_OPERATION_NOT_ARCHIVED');

    // An old client edit without archived_at still works; archived_at sent back is ignored (only archive sets it).
    const { archived_at: _a, ...legacy } = strip(op);
    const renamed = await edit(op, { ...legacy, name: 'SYNTHETIC renamed' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const echoed = await edit(renamed.json(), { ...strip(renamed.json()), archived_at: now.toISOString() });
    assert.equal(echoed.statusCode, 200, echoed.body);
    assert.deepEqual([echoed.json().archived_at, echoed.json().status, echoed.json().version], [null, 'open', renamed.json().version]);

    const closed = (await post(renamed.json(), 'close')).json() as Json;
    assert.equal(closed.status, 'closed');
    const body = { client_uuid: randomUUID(), expected_version: closed.version };
    const archived = await f.okay('POST', `/staff/relief-cycles/${op.id}/archive`, f.sa, body);
    assert.equal(archived.status, 'archived');
    assert.ok(archived.archived_at);
    assert.equal((await f.okay('GET', '/staff/relief-cycles/' + op.id, f.sa)).status, 'archived');
    // An exact retry answers with the record; archiving again is refused.
    assert.equal((await f.okay('POST', `/staff/relief-cycles/${op.id}/archive`, f.sa, body)).version, archived.version);
    assert.equal(code(await post(archived, 'archive'), 409), 'RELIEF_OPERATION_ARCHIVED');
    assert.equal(code(await post(archived, 'archive', f.sa, { expected_version: closed.version }), 409), 'VERSION_CONFLICT');

    // While archived: no edit, no close, no rule saved or published for it.
    assert.equal(code(await edit(archived, strip(archived)), 409), 'RELIEF_OPERATION_ARCHIVED');
    assert.equal(code(await post(archived, 'close'), 409), 'RELIEF_OPERATION_ARCHIVED');
    const rules = await f.okay('GET', f.path + '?contract=' + RULES, f.reviewer);
    const saved = await f.call('PUT', f.path + '/draft', f.reviewer, f.saveBody(rules, { ...f.form, cycle_id: op.id }));
    assert.equal(code(saved, 409), 'RELIEF_OPERATION_ARCHIVED');

    // The list: include (the default) keeps it, exclude leaves it out, only lists archived ones; paging stays whole.
    const all = async (archivedFilter?: string) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = `/staff/relief-cycles?limit=1${archivedFilter ? '&archived=' + archivedFilter : ''}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
        const page = await f.okay('GET', q, f.sa);
        ids.push(...page.items.map((c: Json) => c.id));
        cursor = page.next_cursor;
      } while (cursor);
      return ids;
    };
    const everything = await all();
    assert.deepEqual(await all('include'), everything);
    assert.ok(everything.includes(op.id));
    assert.deepEqual(await all('only'), [op.id]);
    assert.deepEqual(
      await all('exclude'),
      everything.filter((id) => id !== op.id),
    );
    assert.equal((await f.call('GET', '/staff/relief-cycles?archived=maybe', f.sa)).statusCode, 400);

    // Unarchived, it reads closed again and can be edited.
    const back = await f.okay('POST', `/staff/relief-cycles/${op.id}/unarchive`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: archived.version,
    });
    assert.deepEqual([back.status, back.archived_at], ['closed', null]);
    assert.deepEqual(await all('only'), []);
    assert.equal(code(await post(back, 'unarchive'), 409), 'RELIEF_OPERATION_NOT_ARCHIVED');
    assert.equal((await edit(back, { ...strip(back), name: 'SYNTHETIC after archive' })).statusCode, 200);

    // A rule draft saved before the archive is shown as archived and not published.
    const later = await make({ name: 'SYNTHETIC later operation' });
    await f.save({ ...f.form, cycle_id: later.id });
    const shut = (await post(later, 'close')).json() as Json;
    await f.okay('POST', `/staff/relief-cycles/${later.id}/archive`, f.sa, { client_uuid: randomUUID(), expected_version: shut.version });
    const context = await f.okay('GET', f.path + '?contract=' + RULES, f.reviewer);
    assert.deepEqual(
      context.head.draft.preview.issues.filter((i: { field: string }) => i.field === 'cycle_id').map((i: { code: string }) => i.code),
      ['RELIEF_OPERATION_ARCHIVED'],
    );
    const publish = await f.call('POST', f.path + '/publish', f.reviewer, {
      ...key(),
      expected_record_version: context.head.version,
      expected_draft_version: context.head.draft.version,
      expected_active_revision: context.head.active?.revision ?? null,
      reviewed_form_hash: context.head.draft.form_hash,
      reviewed_material_hash: 'a'.repeat(64),
    });
    assert.equal(code(publish, 409), 'RELIEF_OPERATION_ARCHIVED');

    // A closed draft counts as closed; so does one made inactive once started.
    const draft = await make({ draft: true });
    assert.equal(code(await post(draft, 'archive'), 409), 'RELIEF_OPERATION_NOT_CLOSED');
    const shelved = (await post(draft, 'close')).json() as Json;
    assert.equal((await post(shelved, 'archive')).json().status, 'archived');
    const stopped = await make();
    const inactive = await edit(stopped, { ...strip(stopped), active: false });
    assert.equal(inactive.json().status, 'closed');
    assert.equal((await post(inactive.json(), 'archive')).json().status, 'archived');
  } finally {
    await app.close();
  }
});

it('Sakuna review (23 Dec 2026): lists one disaster’s operations, or those for no disaster', async () => {
  const app = await buildDemoApp();
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const now = app.deps.clock.now();
    const provenance = {
      source: 'SYNTHETIC operation',
      checked_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 86400000).toISOString(),
    };
    const event = async (name: string) =>
      (
        await f.call('POST', '/staff/damage-events', f.sa, {
          client_uuid: randomUUID(),
          name,
          started_on: now.toISOString().slice(0, 10),
          hazard: 'typhoon',
        })
      ).json().id as string;
    const ben = await event('SYNTHETIC typhoon Ben'),
      ada = await event('SYNTHETIC typhoon Ada');
    const start = async (event_id: string | null) =>
      (
        await f.okay('POST', '/staff/relief-cycles', f.sa, {
          client_uuid: randomUUID(),
          data: {
            office_id: f.office.id,
            code: randomUUID(),
            name: 'SYNTHETIC relief',
            opens_at: now.toISOString(),
            closes_at: provenance.expires_at,
            event_id,
            active: true,
            provenance,
            kind: event_id ? 'disaster' : 'regular',
          },
        })
      ).id as string;
    const forBen = await start(ben),
      forAda = await start(ada),
      regular = await start(null);
    const ids = async (q: string) => ((await f.okay('GET', '/staff/relief-cycles?limit=50' + q, f.sa)).items as Json[]).map((c) => c.id);
    assert.deepEqual(await ids('&event_id=' + ben), [forBen]);
    assert.deepEqual(await ids('&event_id=' + ada), [forAda]);
    const none = await ids('&event_id=none');
    assert.ok(none.includes(regular) && !none.includes(forBen) && !none.includes(forAda));
    const all = await ids('');
    assert.ok([forBen, forAda, regular].every((id) => all.includes(id)));
    assert.equal((await f.call('GET', '/staff/relief-cycles?event_id=ben', f.sa)).statusCode, 400);
  } finally {
    await app.close();
  }
});
