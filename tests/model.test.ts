// Mistakes in a model file, and what a person is told about them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadModel } from '../src/core/model.ts'

const GOOD = `version: 0.3.0.dev0
name: shop
datasets:
  - name: orders
    source: orders
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {sql: order_id}}
      - {name: customer_id, expression: {sql: customer_id}}
      - {name: amount, expression: {sql: amount}}
    metrics:
      - {name: total, expression: {sql: SUM(amount)}}
  - name: customers
    source: customers
    fields:
      - {name: customer_id, expression: {sql: id}}
relationships:
  - {name: r, from: orders, to: customers, from_columns: [customer_id], to_columns: [customer_id]}
metrics:
  - {name: average, expression: {sql: SUM(orders.amount) / COUNT(customers.customer_id)}}
`

test('a good model has no problems', () => assert.deepEqual(loadModel(GOOD).problems, []))

/** Each mistake: what to change in the good model, the line it is on, and what the message must say. */
const MISTAKES: [string, string, string, number, RegExp][] = [
  ['old version', 'version: 0.3.0.dev0', 'version: 0.2.0', 1, /version 0\.2\.0 .* reads 0\.3\.0\.dev0/],
  ['old shape', 'name: shop\n', 'name: shop\nsemantic_model: []\n', 1, /older shape/],
  ['missing name', 'name: shop\n', '', 1, /needs a name/],
  ['number for a name', 'name: shop', 'name: 7', 2, /must be text/],
  ['misspelled key', 'primary_key', 'primry_key', 6, /Did you mean primary_key/],
  ['unknown key field', '[order_id]', '[order_idd]', 6, /isn’t a field of orders.*order_id\?/],
  ['key named twice', '[order_id]', '[order_id, ORDER_ID]', 6, /twice/],
  ['two datasets of one name', 'name: customers', 'name: Orders', 13, /two datasets called Orders/],
  ['field and metric of one name', 'name: total', 'name: Amount', 12, /uses the name Amount twice/],
  ['expression without sql', 'expression: {sql: amount}', 'expression: {}', 10, /needs sql/],
  ['expression as text', 'expression: {sql: amount}', 'expression: amount', 10, /needs an expression with sql/],
  ['broken expression', '{sql: SUM(amount)}', '{sql: "SUM(amount"}', 12, /expected "\)", found the end, at character 11/],
  ['total in a field', '{sql: amount}', '{sql: SUM(amount)}', 10, /uses SUM.*belongs in metrics/],
  ['metric without a total', '{sql: SUM(amount)}', '{sql: amount}', 12, /doesn’t add anything up/],
  ['loose field', '{sql: SUM(amount)}', '{sql: SUM(amount) / amount}', 12, /uses amount outside a total/],
  ['total in a total', '{sql: SUM(amount)}', '{sql: SUM(MAX(amount))}', 12, /total inside another total/],
  ['total in a filter of a total', '{sql: SUM(amount)}', '{sql: SUM(amount) FILTER (WHERE SUM(amount) > 1)}', 12, /total inside another total/],
  ['total in the order of a total', '{sql: SUM(amount)}', '{sql: PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(amount))}', 12, /total inside another total/],
  ['column instead of field', '{sql: SUM(amount)}', '{sql: SUM(amnt)}', 12, /isn’t a field of orders\. Did you mean amount/],
  ['another dataset’s field', '{sql: SUM(amount)}', '{sql: SUM(customers.customer_id)}', 12, /belongs in the model’s own metrics/],
  ['unqualified field in a model metric', 'SUM(orders.amount)', 'SUM(amount)', 20, /names the dataset too/],
  ['metric used directly', 'SUM(orders.amount)', 'SUM(orders.total)', 20, /Write AGG\(orders\.total\)/],
  ['AGG of a field', 'SUM(orders.amount)', 'AGG(orders.amount)', 20, /AGG can only take one metric/],
  ['METRIC', '{sql: SUM(amount)}', '{sql: METRIC(SUM(amount))}', 12, /reserved/],
  ['unknown dataset', 'to: customers', 'to: customer', 18, /no dataset called that\. Did you mean customers/],
  ['uneven columns', 'to_columns: [customer_id]', 'to_columns: [customer_id, customer_id]', 18, /1 from_columns and 2 to_columns|twice/],
  ['many to many', 'to_columns: [customer_id]}', 'to_columns: [customer_id], cardinality: ManyToMany}', 18, /ManyToOne, OneToMany, OneToOne/],
  ['not YAML', 'name: shop', 'name: "shop', 2, /isn’t valid YAML/],
  ['source that is neither', 'source: orders\n', 'source: "DROP TABLE x"\n', 5, /neither a table name nor a query/],
]
for (const [name, from, to, line, message] of MISTAKES) {
  test(`mistake: ${name}`, () => {
    assert.ok(GOOD.includes(from))
    const { model, problems } = loadModel(GOOD.replace(from, to))
    assert.equal(model, undefined)
    const found = problems.find((p) => message.test(p.message))
    assert.ok(found, JSON.stringify(problems))
    if (name !== 'not YAML') assert.equal(found.line, line)
  })
}

test('every mistake is reported, not only the first', () => {
  const { problems } = loadModel(GOOD.replace('[order_id]', '[nope]').replace('SUM(amount)', 'SUM(nope)').replace('to: customers', 'to: nope'))
  assert.deepEqual(problems.filter((p) => p.severity === 'error').map((p) => p.line), [6, 12, 18])
})

test('something Count Once can’t use is a warning, and the rest of the model still works', () => {
  const { model, problems } = loadModel(GOOD.replace('{sql: amount}', '{sql: MY_FUNCTION(amount)}'))
  assert.ok(model)
  assert.deepEqual(problems.map((p) => [p.severity, p.line]), [['warning', 10]])
  assert.match(problems[0].message, /MY_FUNCTION isn’t a function/)
})

test('YAML anchors, JSON and quoted names all load', () => {
  const anchored = GOOD.replace('expression: {sql: amount}', 'expression: &a {sql: amount}').replace('- {name: customer_id, expression: {sql: id}}', '- {name: customer_id, expression: *a}')
  assert.ok(loadModel(anchored).model)
  assert.ok(loadModel('{"version": "0.3.0.dev0", "name": "m", "datasets": [{"name": "Order Lines", "source": "t"}]}').model)
})

test('strange files get a message instead of a crash', () => {
  for (const text of ['', 'null', '[]', 'just text', '- a\n- b', 'a: &x [*x]', 'version: 0.3.0.dev0\nname: m\ndatasets: 5', 'version: 0.3.0.dev0\nname: m\ndatasets:\n  - 5', 'version: 0.3.0.dev0\nname: m\ndatasets:\n  - name: a\n    source: {kind: view}\n    fields: {}\n    primary_key: 5']) {
    const { model, problems } = loadModel(text)
    assert.equal(model, undefined, text)
    assert.ok(problems.length > 0, text)
  }
})
