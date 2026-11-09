// Sakuna v2: the two Q-17 privacy settings are off by default and parse strictly (anything but on/off stops start-up).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/config/env.ts';

describe('Sakuna v2 privacy settings', () => {
  it('default to off', () => {
    const c = parseConfig({});
    assert.equal(c.INCIDENT_REPORTER_CONTACT, 'off');
    assert.equal(c.SAKUNA_EXPORT_PERSONAL, 'off');
  });
  it('accept only on or off', () => {
    assert.equal(parseConfig({ INCIDENT_REPORTER_CONTACT: 'on' }).INCIDENT_REPORTER_CONTACT, 'on');
    for (const bad of ['true', 'yes', 'ON', '1', '']) {
      assert.throws(() => parseConfig({ INCIDENT_REPORTER_CONTACT: bad }), Error, bad);
      assert.throws(() => parseConfig({ SAKUNA_EXPORT_PERSONAL: bad }), Error, bad);
    }
  });
});
