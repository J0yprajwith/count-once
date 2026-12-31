// What a person is told when a question is refused, beyond the code that the standard asks for.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Refusal, type RefusalCode } from '../src/core/errors.ts'
import { loadModel } from '../src/core/model.ts'
import { makePlan } from '../src/core/plan.ts'
import { readQuery, readQueryText } from '../src/core/query.ts'
import { SHOP_MODEL } from '../src/data/shop.ts'

const model = loadModel(SHOP_MODEL).model!
const refusal = (query: unknown): Refusal => {
  try {
    makePlan(readQuery(query), model)
  } catch (problem) {
    if (problem instanceof Refusal) return problem
    throw problem
  }
  throw new Error('not refused')
}

const CASES: [string, unknown, RefusalCode, RegExp][] = [
  ['a list instead of an object', [], 'E_INVALID_QUERY', /object/],
  ['text instead of a list', { metrics: 'order_lines.sales' }, 'E_INVALID_QUERY', /must be a list/],
  ['a limit', { metrics: ['order_lines.sales'], limit: 5 }, 'E_INVALID_QUERY', /can’t have "limit".*cut the answer afterwards/],
  ['something that isn’t a name', { metrics: ['SUM(x)'] }, 'E_INVALID_QUERY', /isn’t a name/],
  ['a bad alias', { metrics: [{ metric: 'order_lines.sales', alias: 'my sales' }] }, 'E_INVALID_QUERY', /double quotes/],
  ['an unknown setting on an item', { metrics: [{ metric: 'order_lines.sales', as: 'x' }] }, 'E_INVALID_QUERY', /"as"/],
  ['a filter that doesn’t parse', { metrics: ['order_lines.sales'], filters: ['a ='] }, 'E_INVALID_QUERY', /at character 4/],
  ['a filter that is a number', { metrics: ['order_lines.sales'], filters: ['orders.delivery_fee'] }, 'E_INVALID_QUERY', /is an Integer/],
  ['a filter with a query in it', { metrics: ['order_lines.sales'], filters: ['orders.order_id IN (SELECT 1)'] }, 'E_INVALID_QUERY', /doesn’t parse/],
  ['a typo', { metrics: ['order_lines.sale'] }, 'E_NAME_NOT_FOUND', /Did you mean order_lines\.sales\?/],
  ['a missing dataset name', { dimensions: ['city'] }, 'E_NAME_NOT_FOUND', /Did you mean customers\.city\?/],
  ['quotes that make a name exact', { dimensions: ['customers."city"'] }, 'E_NAME_NOT_FOUND', /no customers\."city".*Write customers\.city/],
  ['a typo in a filter', { metrics: ['order_lines.sales'], filters: ["customers.cty = 'Pune'"] }, 'E_NAME_NOT_FOUND', /customers\.city/],
  ['a field as a metric', { metrics: ['order_lines.amount'] }, 'E_FIELD_IN_METRICS', /Did you mean order_lines\.sales\?/],
  ['a metric in the filter', { metrics: ['order_lines.sales'], filters: ['order_lines.sales > 100'] }, 'E_AGGREGATE_IN_WHERE', /the metric order_lines\.sales/],
  ['two filters', { metrics: ['order_lines.sales'], filters: ['TRUE', 'TRUE'] }, 'E_DEFERRED_MULTIPLE_FILTERS', /AND in one filter/],
  ['a split that repeats rows', { metrics: ['calls.call_minutes'], dimensions: ['books.genre'] }, 'E_NO_PATH', /One row of customers can match many rows of orders.*order_lines\.sales and order_lines\.books_sold/],
  ['a split that only some can have', { metrics: ['order_lines.sales', 'refunds.refunded'], dimensions: ['books.genre'] }, 'E_PARTIAL_DIMENSION_REACHABILITY', /order_lines\.sales can be split by books\.genre, but refunds\.refunded can’t/],
  ['two routes', { metrics: ['refunds.refunded'], dimensions: ['calendar.month'] }, 'E_AMBIGUOUS_PATH', /two ways/],
  ['a filter that misses a total', { metrics: ['order_lines.sales', 'refunds.refunded'], filters: ["books.genre = 'maths'"] }, 'E_UNSUPPORTED_FILTER_PATH', /refunds\.refunded can’t be connected/],
  ['an unknown function in a filter', { metrics: ['order_lines.sales'], filters: ["SOUNDEX(customers.city) = 'P500'"] }, 'E_UNSUPPORTED_QUERY', /SOUNDEX/],
]
for (const [name, query, code, message] of CASES) {
  test(`${code}: ${name}`, () => {
    const problem = refusal(query)
    assert.equal(problem.code, code)
    assert.match(`${problem.message} ${problem.remedy ?? ''}`, message)
  })
}

test('a key written twice in JSON is refused, because JSON.parse would drop one', () => {
  assert.throws(() => readQueryText('{"metrics": ["order_lines.sales"], "metrics": []}'), /"metrics" twice/)
  assert.doesNotThrow(() => readQueryText('{"metrics": [{"metric": "a.b", "alias": "x"}, {"metric": "a.c", "alias": "y"}]}'))
  assert.throws(() => readQueryText('{'), /isn’t valid JSON/)
})
