import assert from 'node:assert/strict'
import { createHash, randomUUID, webcrypto } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { LOCAL_PANEL_SCRIPT } from '../src/app/local-panel-client.ts'
import { localTaskSubmission } from '../src/app/local-tasks.ts'

function tab() {
  const data = new Map()
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key), records: () => JSON.parse([...data.values()][0] ?? '[]') }
}

const lost = () => { throw new Error('Response lost') }
const accepted = () => Response.json({ triggerId: 'accepted' })

// New script context, same sessionStorage, just as after a reload. All requests stay in memory.
function panel(sessionStorage, post = lost, globals = {}) {
  const posts = []
  const elements = new Map()
  const createElement = tag => ({ tag, children: [], value: '', checked: false, append(node) { this.children.push(node) },
    replaceChildren() { this.children = [] }, setAttribute() {}, focus() {} })
  const element = id => {
    if (!elements.has(id)) elements.set(id, createElement(id))
    return elements.get(id)
  }
  const context = {
    document: { getElementById: element, createElement }, setInterval() {},
    crypto: webcrypto, TextEncoder, TextDecoder, sessionStorage, ...globals,
    async fetch(path, options) {
      if (options.method === 'GET') return Response.json({ tickets: [], replies: [] })
      const body = JSON.parse(options.body)
      posts.push({ path, body })
      return post(body)
    },
  }
  runInNewContext(LOCAL_PANEL_SCRIPT, context)
  return { element, posts, select: context.selectTicket,
    async submit(prompt) {
      const previous = posts.length
      element('prompt').value = prompt
      await element('submit').onclick()
      assert.equal(posts.length, previous + 1, element('error').textContent)
      return posts.at(-1).body.requestId
    } }
}

test('a lost receipt survives a reload, and a confirmed submission permits a new identical task', async () => {
  const storage = tab()
  const triggers = new Map()
  const results = []
  const admit = body => {
    const { trigger, reused } = localTaskSubmission(body, { triggers }, false)
    triggers.set(trigger.id, trigger)
    results.push({ reused, savedBeforePost: storage.records().some(record => record.requestId === body.requestId) })
    return results.length === 1 ? lost() : Response.json({ triggerId: trigger.id, reused })
  }
  const first = panel(storage, admit)
  const id = await first.submit('  私密要求  ')
  assert.match(first.element('error').textContent, /lost/)
  const page = panel(storage, admit)
  assert.equal(await page.submit('私密要求'), id)
  assert.deepEqual(storage.records(), [])
  assert.notEqual(await panel(storage, admit).submit('私密要求'), id)
  assert.deepEqual(results.map(result => result.reused), [false, true, false])
  assert.ok(results.every(result => result.savedBeforePost))
  assert.equal(triggers.size, 2)
})

test('the submit lock covers hashing and the request uses an immutable snapshot without clearing later edits', async () => {
  const page = panel(tab(), accepted)
  const submit = page.element('submit')
  const first = page.submit('original')
  assert.equal(submit.disabled, true)
  const second = submit.onclick()
  page.select({ id: 'other-ticket' })
  page.element('prompt').value = 'edited'
  await Promise.all([first, second])
  assert.equal(page.posts.length, 1)
  assert.equal(page.posts[0].path, '/orchestrator/api/local/tasks')
  assert.equal(page.posts[0].body.prompt, 'original')
  assert.equal(page.element('prompt').value, 'edited')
  assert.equal(submit.disabled, false)
})

test('unconfirmed tasks survive switching prompts, formats, tickets and predecessor replies', async () => {
  const storage = tab()
  const page = panel(storage)
  const original = await page.submit('same')
  const changed = await page.submit('changed')
  page.element('json-output').checked = true
  const json = await page.submit('same')
  page.select({ id: 'ticket-a' })
  const a = await page.submit('same')
  page.select({ id: 'ticket-b' })
  const b = await page.submit('same')
  page.select({ id: 'ticket-a', afterReplyId: 'issued-1' })
  const issued = await page.submit('same')
  page.select({ id: 'ticket-a', afterReplyId: 'issued-2' })
  const latest = await page.submit('same')
  assert.equal(new Set([original, changed, json, a, b, issued, latest]).size, 7)
  const retry = panel(storage, accepted)
  retry.select({ id: 'ticket-a', afterReplyId: 'issued-1' })
  assert.equal(await retry.submit('same'), issued)
  assert.equal(await retry.submit('same'), original)
  retry.select({ id: 'ticket-b' })
  assert.equal(await retry.submit('same'), b)
  assert.equal(storage.records().length, 4)
})

test('a scoped revision only reuses an ID for the same selected outputs', async () => {
  const storage = tab()
  const revise = async index => {
    const page = panel(storage)
    page.select({ id: 'ticket-a', outputPaths: ['one.txt', 'two.txt'] })
    page.element('revision-options').children[index].children[0].checked = true
    return page.submit('same')
  }
  const first = await revise(0)
  assert.notEqual(await revise(1), first)
  assert.equal(await revise(0), first)
})

test('file retries bind the full payload and keep only a digest, request ID and timestamp in the tab', async () => {
  const storage = tab()
  const upload = async (text, name = 'private.txt', output = 'out.md', editable = false) => {
    const page = panel(storage)
    page.element('mode-files').onclick()
    page.element('artifact-files').value = output
    const picker = page.element('file-picker')
    picker.files = [new File([text], name)]
    await picker.onchange()
    const check = page.element('uploads').children[0].children[1].children[0]
    check.checked = editable
    check.onchange()
    await page.submit('私密要求')
    return page.posts[0].body
  }
  const { requestId, ...fields } = await upload('机密-A')
  const digest = createHash('sha256').update(JSON.stringify(['local/tasks', fields])).digest('hex')
  const [{ createdAt }] = storage.records()
  assert.deepEqual(storage.records(), [{ digest, requestId, createdAt }])
  assert.notEqual((await upload('机密-B')).requestId, requestId)
  assert.notEqual((await upload('机密-A', 'other.txt')).requestId, requestId)
  assert.notEqual((await upload('机密-A', 'private.txt', 'other.md')).requestId, requestId)
  assert.notEqual((await upload('机密-A', 'private.txt', 'out.md', true)).requestId, requestId)
  assert.equal((await upload('机密-A')).requestId, requestId)
  assert.doesNotMatch(JSON.stringify([...storage.data]), /机密|私密|private|out\.md|other/)
})

test('invalid receipts, blocked or malformed storage and missing digests do not prevent in-page retries', async () => {
  const denied = () => { throw new Error('Storage denied') }
  const blocked = { getItem: denied, setItem: denied, removeItem: denied }
  const malformed = tab()
  malformed.getItem = () => '{'
  const memory = tab()
  for (const [storage, globals] of [[blocked], [malformed], [memory, { crypto: { randomUUID } }]]) {
    const page = panel(storage, () => Response.json({}), globals)
    const id = await page.submit('private')
    assert.ok(page.element('error').textContent)
    assert.equal(await page.submit('private'), id)
  }
  assert.equal(memory.data.size, 0)
})

test('the tab retains at most 16 unconfirmed requests for 24 hours from the first attempt', async () => {
  let now = Date.now()
  const storage = tab()
  const reload = () => panel(storage, lost, { Date: { now: () => now } })
  const page = reload()
  const oldest = await page.submit('oldest')
  for (let i = 0; i < 15; ++i) await page.submit(String(i))
  const last = await page.submit('last')
  assert.equal(storage.records().length, 16)
  assert.notEqual(await reload().submit('oldest'), oldest)
  now += 24 * 60 * 60 * 1000 - 1
  const restored = reload()
  assert.equal(await restored.submit('last'), last)
  now++
  assert.notEqual(await restored.submit('last'), last)
  assert.equal(storage.records().length, 1)
})
