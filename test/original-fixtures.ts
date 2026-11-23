import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { FastifyInstance } from 'fastify';
import { configurationFixture } from './configuration-fixtures.ts';
import { multipart } from './helpers.ts';
export async function originalFixture(app: FastifyInstance) {
  const f = await configurationFixture(app),
    bytes = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#124' } })
      .withExif({ IFD0: { Copyright: 'Synthetic original' } })
      .png()
      .toBuffer(),
    uuid = randomUUID(),
    declaration = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), original_name: 'Synthetic original.png' },
    body = { client_uuid: uuid, expected_version: 1, expected_configuration_version: 3, profile_revision: 1, declaration },
    root = f.configPath + '/evidence/' + f.evidenceId + '/originals';
  const reserve = () => f.call('POST', root + '/intents', f.sa, body),
    transfer = async (data = bytes) => {
      const mp = multipart({}, { data, filename: 'Synthetic original.png', contentType: 'image/png' });
      return app.inject({
        method: 'POST',
        url: '/api/v1' + root + '/intents/' + uuid + '/transfer',
        headers: { ...f.sa, ...mp.headers },
        payload: mp.payload,
      });
    };
  const upload = async () => {
    const reserved = await reserve();
    assert.equal(reserved.statusCode, 200, reserved.body);
    const saved = await transfer();
    assert.equal(saved.statusCode, 200, saved.body);
    return saved.json().file_id as string;
  };
  return { ...f, root, bytes, uuid, body, reserve, transfer, upload };
}
