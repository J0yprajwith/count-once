// A model makes promises about its data: "each order matches at most one customer", "order_id
// is unique". Nothing in the file proves them. This checks them against the actual rows.
import { Graph, stepId, type Step } from './graph.ts'
import type { Dataset, Field, Model } from './model.ts'
import { toSql } from './print.ts'
import type { Database, Value } from './run.ts'
import { execute } from './run.ts'
import { Aliases, sourceSql } from './sql.ts'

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
    const id = [dataset.key, ...fields.map((f) => f.key).sort()].join('\n')
    if (!answers.has(id)) answers.set(id, repeats(db, dataset, fields))
    return answers.get(id)!
  }
  for (const step of new Graph(model).allSteps()) {
    const fields = step.pairs.map(([, to]) => to)
    const found = await repeatsOnce(step.to, fields)
    if (found === 'unknown') continue
    if (found) broken.push({ kind: 'relationship', dataset: step.to, fields, step, ...found })
    else proven.add(stepId(step))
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

async function repeats(db: Database, dataset: Dataset, fields: Field[]) {
  if (fields.some((f) => !f.expr)) return 'unknown' as const
  const aliases = new Aliases()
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
}
