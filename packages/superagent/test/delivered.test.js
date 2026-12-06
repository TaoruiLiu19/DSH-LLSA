import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { archiveLeftovers, archiveWorkspace, deliveredFiles } from '../src/app/delivered.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'llsa-delivered-'))
  const shared = join(root, 'work')
  const target = join(root, 'delivered', 'ticket-1')
  mkdirSync(shared)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, shared, target, manifest: () => JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')) }
}

test('a finished ticket leaves an empty shared directory and a complete delivery', t => {
  const f = fixture(t)
  writeFileSync(join(f.shared, 'plan.md'), '# plan\n')
  mkdirSync(join(f.shared, 'day'))
  writeFileSync(join(f.shared, 'day', 'day1.md'), 'x'.repeat(40))

  const { target, files } = archiveWorkspace(f.shared, f.target, 'ticket-1', '2026-12-04T07:20:10.000Z')
  assert.equal(target, f.target)
  // The shared directory is empty, so the next work order cannot inherit these drafts.
  assert.deepEqual(readdirSync(f.shared), [])
  assert.deepEqual(files.map(file => file.path).sort(), ['day/day1.md', 'plan.md'])
  assert.equal(files.find(file => file.path === 'day/day1.md').bytes, 40)
  assert.equal(readFileSync(join(f.target, 'plan.md'), 'utf8'), '# plan\n')
  assert.equal(f.manifest().ticketId, 'ticket-1')
  assert.equal(f.manifest().files.length, 2)
})

test('archiving again is a no-op and keeps the recorded delivery', t => {
  const f = fixture(t)
  writeFileSync(join(f.shared, 'plan.md'), '# plan\n')
  archiveWorkspace(f.shared, f.target, 'ticket-1', 'a')
  const first = readFileSync(join(f.target, 'manifest.json'), 'utf8')

  assert.deepEqual(archiveWorkspace(f.shared, f.target, 'ticket-1', 'b').files.map(file => file.path), ['plan.md'])
  assert.equal(readFileSync(join(f.target, 'manifest.json'), 'utf8'), first)
})

test('a retried archive adds the remaining files without losing the earlier ones', t => {
  const f = fixture(t)
  // Simulate a run that moved one file and died before writing the rest.
  mkdirSync(f.target, { recursive: true })
  writeFileSync(join(f.target, 'plan.md'), '# plan\n')
  writeFileSync(join(f.target, 'manifest.json'), JSON.stringify({ ticketId: 'ticket-1', at: 'a', from: f.shared,
    files: [{ path: 'plan.md', bytes: 7 }] }))
  writeFileSync(join(f.shared, 'day1.md'), 'day one\n')

  const { files } = archiveWorkspace(f.shared, f.target, 'ticket-1', 'c')
  assert.deepEqual(files.map(file => file.path), ['day1.md', 'plan.md'])
  assert.deepEqual(readdirSync(f.shared), [])
})

test('a reused file name keeps both deliveries instead of overwriting', t => {
  const f = fixture(t)
  mkdirSync(f.target, { recursive: true })
  writeFileSync(join(f.target, 'plan.md'), 'earlier\n')
  writeFileSync(join(f.shared, 'plan.md'), 'later\n')

  archiveWorkspace(f.shared, f.target, 'ticket-1', 'd')
  assert.equal(readFileSync(join(f.target, 'plan.md'), 'utf8'), 'earlier\n')
  assert.equal(readFileSync(join(f.target, 'plan.md.2'), 'utf8'), 'later\n')
})

test('an absent or empty workspace archives nothing', t => {
  const f = fixture(t)
  assert.deepEqual(archiveWorkspace(join(f.root, 'missing'), f.target, 'ticket-1', 'e').files, [])
  assert.deepEqual(archiveWorkspace(f.shared, f.target, 'ticket-1', 'f').files, [])
  assert.equal(existsSync(f.target), false)
})

// A worker that opens a shared directory and finds finished documents reports work it never did, so the directory is
// emptied before the assignment starts, not only after one ends.
test('a shared directory is emptied before the next assignment starts', t => {
  const f = fixture(t)
  writeFileSync(join(f.shared, 'plan.md'), 'previous work\n')
  writeFileSync(join(f.shared, 'day1.md'), 'previous day\n')

  const archived = archiveLeftovers(f.root, f.shared, '2026-12-04T08:04:22.493Z')
  assert.deepEqual(readdirSync(f.shared), [])
  assert.match(archived.target, /_leftover/)
  assert.deepEqual(archived.files.map(file => file.path).sort(), ['day1.md', 'plan.md'])
  // Nothing left to archive: the caller can start the worker immediately.
  assert.equal(archiveLeftovers(f.root, f.shared, '2026-12-04T08:05:00.000Z'), undefined)
})
test('a delivered ticket reports the files the status read lists', t => {
  const f = fixture(t)
  assert.equal(deliveredFiles(f.root, 'ticket-1'), undefined)
  writeFileSync(join(f.shared, 'plan.md'), '# plan\n')
  archiveWorkspace(f.shared, f.target, 'ticket-1', 'g')

  const delivered = deliveredFiles(f.root, 'ticket-1')
  assert.equal(delivered.directory, join(f.root, 'delivered', 'ticket-1'))
  assert.deepEqual(delivered.files.map(file => file.path), ['plan.md'])
  // A different ticket has its own delivery, not this one's.
  assert.equal(deliveredFiles(f.root, 'ticket-2'), undefined)
})

test('a retry reconstructs the hash manifest after every file moved but before commit', t => {
  const f = fixture(t)
  mkdirSync(f.target, { recursive: true })
  writeFileSync(join(f.target, 'plan.md'), 'original\n')
  const archived = archiveWorkspace(f.shared, f.target, 'ticket-1', 'a')
  assert.equal(archived.files[0].sha256.length, 64)
  assert.deepEqual(f.manifest().files, archived.files)
  writeFileSync(join(f.target, 'plan.md'), 'tampered\n')
  assert.equal(deliveredFiles(f.root, 'ticket-1'), undefined)
})

test('a retry discovers entries moved after the previous manifest was committed', t => {
  const f = fixture(t)
  writeFileSync(join(f.shared, 'prior.md'), 'prior')
  archiveWorkspace(f.shared, f.target, 'ticket-1', 'a')
  writeFileSync(join(f.target, 'late.md'), 'moved before interruption')
  assert.deepEqual(archiveWorkspace(f.shared, f.target, 'ticket-1', 'b').files.map(file => file.path), ['late.md', 'prior.md'])
  assert.deepEqual(deliveredFiles(f.root, 'ticket-1').files.map(file => file.path), ['late.md', 'prior.md'])
})

test('an output called manifest.json is preserved beside the archive manifest', t => {
  const f = fixture(t)
  writeFileSync(join(f.shared, 'manifest.json'), 'user output')
  const archived = archiveWorkspace(f.shared, f.target, 'ticket-1', 'a')
  assert.deepEqual(archived.files.map(file => file.path), ['manifest.json.2'])
  assert.equal(readFileSync(join(f.target, 'manifest.json.2'), 'utf8'), 'user output')
})
