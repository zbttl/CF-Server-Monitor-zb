import test from 'node:test'
import assert from 'node:assert/strict'
import { validatePingNode } from '../src/frontend/utils/pingNode.js'
import { INTERNATIONAL_PRESETS, resolveInternationalPreset } from '../src/frontend/utils/internationalPresets.js'

test('international preset destinations are unique explicit TLS monitoring targets', () => {
  assert.ok(INTERNATIONAL_PRESETS.length >= 3)
  assert.equal(new Set(INTERNATIONAL_PRESETS.map(({ id }) => id)).size, INTERNATIONAL_PRESETS.length)
  assert.equal(new Set(INTERNATIONAL_PRESETS.map(({ address }) => address)).size, INTERNATIONAL_PRESETS.length)
  for (const preset of INTERNATIONAL_PRESETS) {
    assert.match(preset.address, /^[a-z0-9.-]+:443$/)
    assert.deepEqual(validatePingNode(preset.address), { valid: true, value: preset.address })
    assert.deepEqual(resolveInternationalPreset(preset.id), preset)
    assert.ok(preset.label && preset.labelZh)
  }
})

test('unset and invalid preset IDs do not resolve into a destination', () => {
  for (const id of ['', null, undefined, 'constructor', '__proto__', 'arbitrary.example:443']) {
    assert.equal(resolveInternationalPreset(id), null)
  }
})
