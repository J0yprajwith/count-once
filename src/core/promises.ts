// A model makes promises about its data: "each order matches at most one customer", "order_id
// is unique". Nothing in the file proves them. This checks them against the actual rows.
import { Refusal } from './errors.ts'
import { Graph, stepId, type Step } from './graph.ts'
import { referenceTo, type Dataset, type Field, type Model } from './model.ts'
import { makePlan } from './plan.ts'
import { toSql } from './print.ts'
import { readQuery } from './query.ts'
import { databaseMessage, execute, type Database, type Value } from './run.ts'
import { Aliases, planToSql, sourceSql } from './sql.ts'

export interface Broken {
  kind: 'key' | 'relationship'
  dataset: Dataset
  fields: Field[]
  /** For a relationship: the step that can repeat rows. */
  step?: Step
  /** How many different values are on more than one row, and the worst of them. */
  repeated: number
  example: Value[]
  exampleRows: number
}

export interface Checked {
  /** Steps that hold on this data, so a plain join is safe (`stepId`). */
  proven: Set<string>
  broken: Broken[]
}

export async function checkPromises(db: Database, model: Model): Promise<Checked> {
  const proven = new Set<string>()
  const broken: Broken[] = []
  const answers = new Map<string, ReturnType<typeof repeats>>()
  /** Several promises are often about the same fields. */
  const repeatsOnce = (dataset: Dataset, fields: Field[]) => {
    const id = JSON.stringify([dataset.key, ...fields.map((f) => f.key)])
    if (!answers.has(id)) answers.set(id, repeats(db, dataset, fields))
    return answers.get(id)!
  }
  for (const step of new Graph(model).allSteps()) {
    const fields = step.pairs.map(([, to]) => to)
    const found = await repeatsOnce(step.to, fields)
    if (found === 'unknown') continue
    if (found) broken.push({ kind: 'relationship', dataset: step.to, fields, step, ...found })
    else if (await comparesAsIs(db, step)) proven.add(stepId(step))
  }
  for (const dataset of model.datasets.values()) {
    for (const fields of [dataset.primaryKey, ...dataset.uniqueKeys]) {
      if (fields.length === 0) continue
      const found = await repeatsOnce(dataset, fields)
      if (found && found !== 'unknown') broken.push({ kind: 'key', dataset, fields, ...found })
    }
  }
  return { proven, broken }
}

const WHOLE = /^U?(TINYINT|SMALLINT|INTEGER|BIGINT)$/

/**
 * Do both sides of a step have one type? If not, the database changes one of them to compare,
 * and values that are different can become equal: '7' and '007' are two ids as text and one as
 * a number. Then a key that never repeats can still match twice.
 */
async function comparesAsIs(db: Database, { from, to, pairs }: Step): Promise<boolean> {
  const types = async (dataset: Dataset, fields: Field[]) => {
    const aliases = new Aliases(dataset)
    const columns = fields.map((field, i) => `${toSql(aliases.field(field))} AS k${i + 1}`)
    return (await db.rows(`DESCRIBE SELECT ${columns.join(', ')} FROM ${sourceSql(dataset)} AS ${aliases.of(dataset)}`)).map((row) => String(row[1]))
  }
  try {
    const [left, right] = [await types(from, pairs.map(([a]) => a)), await types(to, pairs.map(([, b]) => b))]
    return left.every((type, i) => type === right[i] || (WHOLE.test(type) && WHOLE.test(right[i])))
  } catch {
    return false
  }
}

/** The values that are on more than one row, or 'unknown' if the fields can't be read. Then nothing is proven. */
async function repeats(db: Database, dataset: Dataset, fields: Field[]) {
  try {
    const aliases = new Aliases(dataset)
    const columns = fields.map((field) => toSql(aliases.field(field)))
    const names = columns.map((_, i) => `k${i + 1}`)
    // A NULL never matches in a join, so repeated NULLs do no harm.
    const { rows } = await execute(
      db,
      [
        `SELECT COUNT(*) OVER () AS repeated, copies, ${names.join(', ')}`,
        `FROM (SELECT ${columns.map((c, i) => `${c} AS ${names[i]}`).join(', ')}, COUNT(*) AS copies FROM ${sourceSql(dataset)} AS ${aliases.of(dataset)} GROUP BY ${columns.map((_, i) => i + 1).join(', ')})`,
        `WHERE copies > 1 AND ${names.map((n) => `${n} IS NOT NULL`).join(' AND ')}`,
        `ORDER BY copies DESC, ${names.join(', ')} LIMIT 1`,
      ].join('\n'),
    )
    if (rows.length === 0) return undefined
    const [repeated, exampleRows, ...example] = rows[0]
    return { repeated: repeated as number, exampleRows: exampleRows as number, example }
  } catch {
    return 'unknown' as const
  }
}

/** The fields and metrics that don't work on this data, such as one that names a column that isn't there. */
export async function findUnreadable(db: Database, model: Model): Promise<{ name: string; message: string }[]> {
  const unreadable: { name: string; message: string }[] = []
  const fields = [...model.datasets.values()].flatMap((d) => [...d.fields.values()])
  const metrics = [...[...model.datasets.values()].flatMap((d) => [...d.metrics.values()]), ...model.metrics.values()]
  const questions = [...fields.map((f) => ({ name: referenceTo(f), dimensions: [referenceTo(f)] })), ...metrics.map((m) => ({ name: referenceTo(m), metrics: [referenceTo(m)] }))]
  for (const { name, ...question } of questions) {
    try {
      await db.rows(`DESCRIBE ${planToSql(makePlan(readQuery(question), model))}`)
    } catch (problem) {
      // A refusal is about the model, and loading the model has already warned about it.
      if (!(problem instanceof Refusal)) unreadable.push({ name, message: databaseMessage(problem) })
    }
  }
  return unreadable
}
