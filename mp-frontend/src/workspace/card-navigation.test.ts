import { expect, it } from 'vitest'
import { cardRoutes, linkedCard } from './card-navigation'

const key = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const service = (object: string) => object === 'Task'
const task = { object: 'Task', section: 'record', key }
const person = { object: 'Person', section: 'record', key }

it('keeps task lists and creation drafts behind nested records without copying unrelated history state', () => {
  const draft = linkedCard('taskList', { pathname: '/crm/tasks/inbox', state: { unsaved: 'local' } })
  const next = linkedCard('relation', { pathname: '/crm/Task/draft/' + key, state: draft })
  const { page, cards } = cardRoutes(person, next, service, true)
  expect(page).toMatchObject({ object: 'tasks', section: 'inbox' })
  expect(page).not.toHaveProperty('unsaved')
  expect(cards).toMatchObject([{ ...task, section: 'draft', cardSource: 'taskList' }, person])
  expect(cardRoutes(task, draft, service, true)).toMatchObject({ page, cards: [task] })
})

it('keeps a search source mounted and gives direct service records a task screen', () => {
  const search = linkedCard('search', { pathname: '/crm/Order', state: null })
  expect(cardRoutes(person, search, service, true)).toMatchObject({ page: { object: 'Order' }, cards: [person] })
  expect(cardRoutes(task, null, service, true)).toMatchObject({ page: { object: 'tasks', section: 'all' }, cards: [task] })
  expect(cardRoutes(person, null, service, true)).toEqual({ page: person, cards: [] })
})
