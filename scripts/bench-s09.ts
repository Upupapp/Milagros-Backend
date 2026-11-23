// Repeatable local synthetic API benchmark; not a production capacity claim.
import { randomUUID } from 'node:crypto';
import { buildDemoApp, bearer, signIn } from '../test/helpers.ts';
import { reportFixture } from '../test/report-fixtures.ts';
import { C } from '../src/data/collections.ts';
const app = await buildDemoApp();
try {
  const headers = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const f = await reportFixture(app, headers, { families: 0, people: 2 });
  const row = await app.deps.store.repo(C.disasterReports).require(f.report.id);
  await app.deps.store.run(async (tx) => {
    for (let n = 0; n < 1000; n++) {
      const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = row;
      await tx.repo(C.disasterReports).insert({ ...data, client_uuid: randomUUID() });
    }
  });
  const samples: Record<string, number[]> = { library: [], generate: [], json_export: [], csv_export: [] };
  let maxBytes = 0;
  for (let n = 0; n < 10; n++) {
    for (const kind of Object.keys(samples)) {
      const start = performance.now();
      const url =
        kind === 'library'
          ? `/staff/disaster-reports?event_id=${f.body.event_id}&office_ids=${f.body.office_ids}&barangay_ids=${f.body.barangay_ids}&limit=25`
          : kind === 'generate'
            ? '/staff/disaster-reports'
            : `/staff/disaster-reports/${f.report.id}/export?format=${kind === 'json_export' ? 'json' : 'csv'}`;
      const r = await app.inject({
        method: kind === 'generate' ? 'POST' : 'GET',
        url: '/api/v1' + url,
        headers,
        ...(kind === 'generate' ? { payload: { ...f.body, client_uuid: randomUUID() } } : {}),
      });
      if (r.statusCode >= 300) throw new Error(r.body);
      samples[kind]!.push(performance.now() - start);
      maxBytes = Math.max(maxBytes, r.rawPayload.length);
    }
  }
  const result = Object.fromEntries(
    Object.entries(samples).map(([key, values]) => {
      values.sort((a, b) => a - b);
      return [key, { p50_ms: Number(values[4]!.toFixed(2)), p95_ms: Number(values[9]!.toFixed(2)) }];
    }),
  );
  console.log(
    JSON.stringify(
      {
        local_only: true,
        saved_reports: 1011,
        barangays: 1,
        offices: 1,
        source_assessments: 1,
        iterations: 10,
        max_response_bytes: maxBytes,
        ...result,
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
}
