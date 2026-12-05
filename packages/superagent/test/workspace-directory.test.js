import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { localTaskSubmission } from '../src/app/local-tasks.ts'
import { requestedWorkspace, ticketExecution } from '../src/executor/dsh.ts'

const STATE = join(tmpdir(), 'profile', 'dsh-llsa', 'superagent')
const TARGET = join(tmpdir(), 'DSH-LLSA', 'experiments', '实验三')
const settings = { executor: { directory: '' }, policy: { rules: [] } }
const ticket = (triggerId = 'local-1') => ({ id: 'ticket-1', mandate: { strength: 'explicit', basis: {} },
  origin: { triggerId, triggerIds: [triggerId] }, assignments: [] })
const accepted = { kind: 'accept', name: 'task' }

// A person who submits from `experiments\实验三` expects the files there; without this they land in the executor's
// shared folder and the folder they are looking at stays empty.
test('a requested directory becomes the ticket workspace', () => {
  const execution = ticketExecution(ticket(), accepted, settings, STATE, true, TARGET)
  assert.equal(execution.directory, TARGET)
  assert.equal(isAbsolute(execution.directory), true)
})

test('without a request the shared root and per-ticket directories keep their behaviour', () => {
  assert.equal(ticketExecution(ticket(), accepted, settings, STATE, true).directory, join(STATE, 'work'))
  assert.equal(ticketExecution(ticket(), accepted, settings, STATE, false).directory, join(STATE, 'work', 'task-ticket-1'))
})

test('a submission carries its directory and refuses a relative one', () => {
  const store = { triggers: { get: () => undefined } }
  const submitted = localTaskSubmission({ requestId: 'dir-check-1', prompt: 'write files', directRoute: true,
    directory: TARGET + '/.' }, store, false)
  assert.equal(submitted.trigger.meta.workspaceDirectory, TARGET)

  assert.throws(() => localTaskSubmission({ requestId: 'dir-check-2', prompt: 'write files', directRoute: true,
    directory: join('experiments', '实验三') }, store, false), /absolute/)
})

test('the declared directory is read back from the origin trigger', () => {
  const host = (meta) => ({ store: { triggers: { get: () => ({ meta }) } } })
  assert.equal(requestedWorkspace(host({ workspaceDirectory: TARGET }), ticket()), TARGET)
  assert.equal(requestedWorkspace(host({ workspaceDirectory: '   ' }), ticket()), undefined)
  assert.equal(requestedWorkspace(host({}), ticket()), undefined)
})
