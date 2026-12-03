import assert from 'node:assert/strict'
import test from 'node:test'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import {
  assertHarnessCompatibility,
  SUPPORTED_HARNESS_BASE,
  TESTED_HARNESS_VERSION,
} from '../src/runtime-compatibility.ts'

test('verifies the actual official Harness boot package', () => {
  assert.equal(getDshRuntimeVersion(), TESTED_HARNESS_VERSION)
  assert.deepEqual(assertHarnessCompatibility(), { version: TESTED_HARNESS_VERSION, tested: true })
})

test('accepts other prereleases of the supported base and reports them as untested', () => {
  for (const version of ['0.2.2-rc.2', '0.2.2-rc.5', '0.2.2']) {
    assert.deepEqual(assertHarnessCompatibility(version), { version, tested: false })
  }
})

test('refuses a different base version, a foreign package version and an empty value', () => {
  for (const version of ['0.2.1-alpha.2', '0.1.9', '0.3.0', '0.2.3-rc.1', '4.1.0', '']) {
    assert.throws(
      () => assertHarnessCompatibility(version),
      new RegExp(`supports DeepSeek Harness ${SUPPORTED_HARNESS_BASE.replaceAll('.', '\\.')}`),
    )
  }
})
