// The query most people would write by hand: join everything, then add up.
//
// It is here to be compared with the real answer, so it is written the careful way: it
// counts a key instead of COUNT(*), and it starts from a table that loses as little as
// possible. When it is still wrong, that is because of the join and nothing else.
import { substitute, type Expr } from './ast.ts'
import type { Step } from './graph.ts'
import { isAggregate, type Dataset, type Field } from './model.ts'
import { outputNames, ROW, sourceSql, Aliases } from './sql.ts'
import type { Component, Plan, Question } from './plan.ts'
import { sqlName, toSql, Unsupported } from './print.ts'

export interface OrdinaryJoin {
  root: Dataset
  steps: Step[]
}

/** How somebody would join the tables a question needs, or undefined if they aren't connected. */
export function ordinaryJoin(question: Question): OrdinaryJoin | undefined {
  const { graph, dimensions, measures, filter } = question
  const homes = [...new Set(measures.flatMap((m) => m.components.map((c) => c.home)))]
  const split = dimensions.map((d) => d.field.dataset)
  const needed = new Set([...homes, ...split, ...(filter?.dataset ? [filter.dataset] : [])])
  const reaches = (from: Dataset, all: Iterable<Dataset>) => {
    const reachable = graph.reachable(from)
    return [...all].every((dataset) => reachable.has(dataset))
  }
  const root =
    // One table that leads to all the others: sales to orders to customers.
    homes.find((home) => reaches(home, needed)) ??
    // Otherwise the table they share, so that no side is dropped: customers, with orders and refunds.
    [...split, ...question.model.datasets.values()].find((shared) => homes.every((home) => graph.reachable(home).has(shared))) ??
    homes[0] ??
    split[0]
  const steps = root && graph.handJoin(root, needed)
  return steps && { root, steps }
}

/** The ordinary query, or undefined if the tables aren't connected or a part can't be written. */
export function ordinarySql(question: Question): string | undefined {
  const join = ordinaryJoin(question)
  if (!join) return undefined
  try {
    const aliases = new Aliases()
    const names = outputNames(question)
    const total = (component: Component): Expr => {
      const key = component.home === join.root ? undefined : keyField(component.home, join)
      return substitute(aliases.component(component), (e) =>
        key && e.kind === 'call' && e.star && isAggregate(e)
          ? { ...e, star: false, args: [aliases.field(key)], filter: e.filter }
          : undefined,
      )
    }
    const columns = [
      ...question.dimensions.map(({ field }) => toSql(aliases.field(field))),
      ...question.measures.map((m) => toSql(m.combine(total))),
    ].map((sql, i) => `${sql} AS ${sqlName(names[i])}`)
    return [
      `SELECT\n  ${columns.join(',\n  ')}`,
      `FROM ${sourceSql(join.root)} AS ${aliases.of(join.root)}`,
      ...tail(question, join.steps, aliases),
      ...(question.dimensions.length ? [`GROUP BY ${question.dimensions.map((_, i) => i + 1).join(', ')}`] : []),
    ].join('\n')
  } catch (problem) {
    if (problem instanceof Unsupported) return undefined
    throw problem
  }
}

function tail(question: Question, steps: Step[], aliases: Aliases): string[] {
  const filter = aliases.filter(question)
  return [...steps.map((step) => aliases.join(step)), ...(filter ? [`WHERE ${filter}`] : [])]
}

/** A field that is there on every real row, for counting rows without counting the gaps a LEFT JOIN leaves. */
function keyField(dataset: Dataset, join: OrdinaryJoin): Field | undefined {
  return dataset.primaryKey[0] ?? join.steps.find((step) => step.to === dataset)?.pairs[0][1] ?? [...dataset.fields.values()].find((f) => f.expr)
}

/**
 * How many times the ordinary join counts each row of one dataset. A row that should count
 * and isn't there at all has 0 copies.
 *
 * Returns one row for each row of the dataset: its copies, then the values of `show`.
 */
export function copiesSql(question: Question, home: Dataset, show: Field[], plan?: Plan): string | undefined {
  const join = ordinaryJoin(question)
  if (!join || ![join.root, ...join.steps.map((s) => s.to)].includes(home)) return undefined
  try {
    // The numbered rows are read twice, and must have the same numbers both times.
    const numbered = `numbered AS MATERIALIZED (\n  SELECT *, row_number() OVER () AS ${ROW} FROM ${sourceSql(home).replaceAll('\n', '\n  ')}\n)`
    const table = (dataset: Dataset) => (dataset === home ? 'numbered' : sourceSql(dataset))

    const right = new Aliases()
    const steps = plan?.branches.find((b) => b.home === home)?.steps ?? []
    const filterApplies = question.filter && (!question.filter.dataset || question.filter.dataset === home || steps.some((s) => s.to === question.filter!.dataset))
    const wanted = [
      `SELECT DISTINCT ${right.of(home)}.${ROW}`,
      `FROM numbered AS ${right.of(home)}`,
      ...steps.map((step) => right.join(step)),
      ...(filterApplies ? [`WHERE ${right.filter(question)}`] : []),
    ].join('\n  ')

    const hand = new Aliases()
    const row = `${hand.of(home)}.${ROW}`
    const filter = hand.filter(question)
    const joined = [
      `SELECT ${row}, COUNT(*) AS copies`,
      `FROM ${table(join.root)} AS ${hand.of(join.root)}`,
      ...join.steps.map((step) => hand.join(step, table(step.to))),
      `WHERE ${row} IS NOT NULL${filter ? ` AND (${filter})` : ''}`,
      'GROUP BY 1',
    ].join('\n  ')

    const last = new Aliases()
    const values = show.map((field, i) => `${toSql(last.field(field))} AS v${i + 1}`)
    return [
      `WITH ${numbered},\nwanted AS (\n  ${wanted}\n),\njoined AS (\n  ${joined}\n)`,
      `SELECT\n  ${['COALESCE(joined.copies, 0) AS copies', ...values].join(',\n  ')}`,
      `FROM numbered AS ${last.of(home)}`,
      `JOIN wanted ON wanted.${ROW} = ${last.of(home)}.${ROW}`,
      `LEFT JOIN joined ON joined.${ROW} = ${last.of(home)}.${ROW}`,
      `ORDER BY ${last.of(home)}.${ROW}`,
    ].join('\n')
  } catch (problem) {
    if (problem instanceof Unsupported) return undefined
    throw problem
  }
}
