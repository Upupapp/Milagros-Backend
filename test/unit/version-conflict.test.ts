/** Portal batch (25 Dec 2026): a VERSION_CONFLICT says which record changed, and nothing the person did not already have. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { conflictDetails } from '../../src/lib/version-conflict.ts';
import { VersionConflictError } from '../../src/ports/repository.ts';

const id = '6f0c3b52-3a53-4d0e-9a6f-0f4f3c1b2a11';
const req = (part: { params?: unknown; query?: unknown; body?: unknown }) => ({ params: {}, query: {}, body: undefined, ...part });

it('names the record by its id only when the request named it: in the address, the query, or the body, keys too', () => {
  const err = new VersionConflictError('command_resources', id, 2, 3, 'Sample team');
  const all = { expected: 2, actual: 3, record: { type: 'resource', id, name: 'Sample team' } };
  assert.deepEqual(conflictDetails(err, req({ params: { id } })), all);
  assert.deepEqual(conflictDetails(err, req({ query: { id } })), all);
  assert.deepEqual(conflictDetails(err, req({ body: { resources: [{ resource_id: id }] } })), all);
  assert.deepEqual(conflictDetails(err, req({ body: { resource_versions: { [id]: 2 } } })), all);
  assert.deepEqual(conflictDetails(err, req({ body: { note: 'x' + id } })), { ...all, record: { type: 'resource', name: 'Sample team' } });
});

it('an internal record, or a request that is not plain JSON, adds nothing', () => {
  const lock = new VersionConflictError('command_person_reservations', id, 1, 2);
  assert.deepEqual(conflictDetails(lock, req({ body: { client_uuid: 'other' } })), { expected: 1, actual: 2 });
  const loop: Record<string, unknown> = {};
  loop['self'] = loop;
  const incident = new VersionConflictError('command_cases', id, 1, 2);
  assert.deepEqual(conflictDetails(incident, req({ body: loop })), { expected: 1, actual: 2, record: { type: 'incident' } });
});
