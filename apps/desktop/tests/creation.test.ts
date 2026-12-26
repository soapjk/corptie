import { strict as assert } from 'node:assert'
import test from 'node:test'
import { chooseHost, chooseProject, chooseRole, resolveRole } from '../src/client/creation'

const a = { id: 'a/project', name: 'A' }
const b = { id: 'b/project', name: 'B' }
const catalog = { agents: [{ id: 'first', name: 'First' }, { id: 'main', name: 'Main' }],
  providers: [], models: [], defaultRoleId: 'main' }

test('changing projects reselects the project default even on the same device', () => {
  const from = { scope: 'a', project: a, roleId: 'first' }
  const chat = { scope: 'a', roleId: 'first' }
  assert.equal(resolveRole(chooseProject(chat, a), catalog), 'main')
  assert.equal(resolveRole(chooseProject(chooseRole(chat, 'a/first'), a), catalog), 'first')
  const next = chooseProject(from, { id: 'a/other', name: 'Other' })
  assert.equal(resolveRole(next, catalog), 'main')
  assert.equal(resolveRole(next, { ...catalog, defaultRoleId: null }), undefined)
  assert.equal(resolveRole(chooseRole(next, 'a/missing'), catalog), undefined)
  assert.equal(resolveRole({ ...from, project: b }, catalog), undefined)
})
test('a foreign BOT does not turn a task into a chat or inherit the other project', () => {
  const from = { scope: 'a', project: a, roleId: 'main' }
  const pending = chooseRole(from, 'b/first')
  assert.deepEqual(pending, { scope: 'b', awaitingProject: true, roleId: 'first' })
  assert.equal(resolveRole(pending, catalog), undefined)
  assert.equal(resolveRole(chooseProject(pending, b), catalog), 'first')
  assert.equal(resolveRole(chooseProject(pending, a), catalog), 'main')
  assert.deepEqual(chooseHost(pending, 'c'), { scope: 'c', awaitingProject: true })
  assert.deepEqual(chooseHost({ scope: 'a', roleId: 'first' }, 'b'), { scope: 'b' })
})
