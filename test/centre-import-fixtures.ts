import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { columns, type CsvFields } from '../src/modules/centres/csv.ts';
import { centreFixture } from './centre-fixtures.ts';
export function csv(rows: Array<Partial<CsvFields>>) {
  const quote = (s: string) => (/[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s);
  return columns.join(',') + '\n' + rows.map((row) => columns.map((k) => quote(row[k] ?? '')).join(',')).join('\n');
}
export async function importFixture(app: FastifyInstance) {
  const f = await centreFixture(app);
  const fields = {
    name: 'Synthetic CSV ' + randomUUID(),
    barangay: f.bars[0]!.name,
    address: 'Synthetic CSV public address',
    manager: 'Synthetic CSV private manager',
    contact: 'Synthetic CSV private contact',
    capacity: '',
    status: 'Standby',
    latitude: '',
    longitude: '',
    location_source: '',
  };
  const preview = async (rows: Array<Partial<CsvFields>> = [fields], headers = f.sa, jobId = randomUUID()) => {
    const r = await f.call('POST', '/staff/centre-import-preview', headers, { job_id: jobId, csv: csv(rows) });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const commit = async (
    p: ReturnType<typeof JSON.parse>,
    index = 0,
    decision = 'Create',
    uuid = randomUUID(),
    headers = f.sa,
    confirmed = false,
  ) => {
    const row = p.rows[index];
    return f.call('POST', '/staff/centre-imports/' + p.job_id + '/rows/' + row.key, headers, {
      client_uuid: uuid,
      row_token: row.row_token,
      decision,
      confirmed_update: confirmed,
    });
  };
  return { ...f, fields, preview, commit };
}
