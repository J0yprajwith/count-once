// Writes a plan as one DuckDB query.
import { substitute, type Expr } from './ast.ts'
import { stepId, type Step } from './graph.ts'
import { references, type Dataset, type Field } from './model.ts'
import { FreshNames } from './names.ts'
import { emptyValue, target, type Branch, type Component, type Plan, type Question } from './plan.ts'
import { sqlName, toSql } from './print.ts'

/** A column added to a dataset to tell its rows apart. */
export const ROW = 'count_once_row'

export interface SqlOptions {
  /**
   * Steps (by `stepId`) that the data is known to keep to: no row matches twice. A branch
   * whose steps are all here is written as a plain join. Without it, repeats are removed.
   */
  proven?: ReadonlySet<string>
}

const indent = (text: string, by = '  ') => text.replaceAll('\n', `\n${by}`)

/** Gives each dataset its name in the query, and turns the model's fields into columns. */
export class Aliases {
  private fresh = new FreshNames()
  private names = new Map<Dataset, string>()

  of(dataset: Dataset): string {
    let name = this.names.get(dataset)
    if (!name) this.names.set(dataset, (name = this.fresh.take(dataset.name)))
    return sqlName(name)
  }

  column(dataset: Dataset, column: string): string {
    return `${this.of(dataset)}.${sqlName(column)}`
  }

  /** A field, as an expression over the columns of its source. */
  field(field: Field): Expr {
    const expr = substitute(field.expr!, (e) =>
      e.kind === 'ref' ? { kind: 'sql', text: this.column(field.dataset, e.parts[0].name) } : undefined,
    )
    return expr.kind === 'sql' && field.datatype === 'Date' ? { ...expr, isDate: true } : expr
  }

  component(component: Component): Expr {
    return substitute(component.expr, (e) => {
      if (e.kind !== 'ref') return undefined
      const to = target(component, e)
      return 'column' in to ? { kind: 'sql', text: this.column(component.home, to.column) } : this.field(to)
    })
  }

  filter({ filter }: Question): string | undefined {
    if (!filter) return undefined
    return toSql(substitute(filter.expr, (e) => (e.kind === 'ref' ? this.field(filter.dataset!.fields.get(e.parts[1].key)!) : undefined)))
  }

  join(step: Step, table = sourceSql(step.to)): string {
    const on = step.pairs.map(([from, to]) => toSql({ kind: 'compare', op: '=', left: this.field(from), right: this.field(to) }))
    return `LEFT JOIN ${table} AS ${this.of(step.to)}\n  ON ${on.join('\n  AND ')}`
  }
}

/** The table or query a dataset reads. */
export function sourceSql({ source }: Dataset): string {
  // The query goes on lines of its own, so a comment at its end can't swallow the bracket.
  return source.kind === 'table' ? source.parts.map(sqlName).join('.') : `(\n  ${indent(source.sql.replace(/;\s*$/, ''))}\n)`
}

/** Columns of the home dataset that a branch's totals read. */
function columnsRead(components: Component[]): string[] {
  const columns = new Map<string, string>()
  const add = (name: string) => columns.set(name.toLowerCase(), name)
  for (const component of components) {
    for (const ref of references(component.expr)) {
      const to = target(component, ref)
      if ('column' in to) add(to.column)
      else for (const column of references(to.expr!)) add(column.parts[0].name)
    }
  }
  return [...columns.values()]
}

interface Written {
  /** Everything before SELECT's columns stays the same, so a branch can add its own. */
  select: (columns: string[]) => string
  aliases: Aliases
}

function writeBranch(plan: Plan, branch: Branch, keys: string[], options: SqlOptions): Written {
  const aliases = new Aliases()
  const home = aliases.of(branch.home)
  const dimensions = plan.dimensions.map(({ field }, i) => `${toSql(aliases.field(field))} AS ${sqlName(keys[i])}`)
  const joins = branch.steps.map((step) => aliases.join(step))
  const filter = aliases.filter(plan)
  const where = filter ? [`WHERE ${filter}`] : []
  // Grouping by position, because GROUP BY ALL returns a row over no rows when every dimension is a constant.
  const groupBy = keys.length ? [`GROUP BY ${keys.map((_, i) => i + 1).join(', ')}`] : []

  const safe = branch.steps.every((step) => options.proven?.has(stepId(step)))
  if (safe || branch.components.length === 0) {
    const from = [`FROM ${sourceSql(branch.home)} AS ${home}`, ...joins, ...where, ...groupBy]
    return { aliases, select: (columns) => [`SELECT\n  ${indent([...dimensions, ...columns].join(',\n'))}`, ...from].join('\n') }
  }

  // The model says each row matches at most once, but nobody has checked. Number the rows
  // of the home dataset first and keep one of each per group, whatever the joins do.
  const read = columnsRead(branch.components).map((column) => aliases.column(branch.home, column))
  const inner = [
    `SELECT DISTINCT\n  ${indent([...dimensions, `${home}.${ROW}`, ...read].join(',\n'))}`,
    `FROM (SELECT *, row_number() OVER () AS ${ROW} FROM ${indent(sourceSql(branch.home))}) AS ${home}`,
    ...joins,
    ...where,
  ].join('\n')
  return {
    aliases,
    select: (columns) =>
      [`SELECT\n  ${indent([...keys.map(sqlName), ...columns].join(',\n'))}`, `FROM (\n  ${indent(inner)}\n) AS ${home}`, ...groupBy].join('\n'),
  }
}

/** The names of the answer's columns (section 3.8.1): the alias, or the last part of the name. */
export const outputNames = (question: Question): string[] => [
  ...question.dimensions.map(({ entry, field }) => entry.alias?.name ?? field.name),
  ...question.measures.map(({ entry, metric }) => entry.alias?.name ?? metric.name),
]

export function planToSql(plan: Plan, options: SqlOptions = {}): string {
  const { dimensions, measures, branches } = plan
  const names = outputNames(plan)
  const metricNames = names.slice(dimensions.length)

  // Inside the query, every key and total needs a name that isn't also a column it reads.
  const inside = new FreshNames([ROW, 'present', ...branches.flatMap((b) => columnsRead(b.components))])
  const keys = dimensions.map(({ field }) => inside.take(field.name))

  if (branches.length === 1) {
    const { select, aliases } = writeBranch(plan, branches[0], keys, options)
    const columns = measures.map((m, i) => `${toSql(m.combine((c) => aliases.component(c)))} AS ${sqlName(metricNames[i])}`)
    const sql = select(columns)
    // The names of the keys may have been changed to keep them apart. Put the right ones back.
    if (keys.every((key, i) => key === names[i])) return sql
    const all = names.map((_, i) => `c${i + 1}`)
    return `SELECT\n  ${all.map((c, i) => `${c} AS ${sqlName(names[i])}`).join(',\n  ')}\nFROM (\n  ${indent(sql)}\n) AS answer(${all.join(', ')})`
  }

  const tables = branches.flatMap((b) => [b.home, ...b.steps.map((s) => s.to)])
  const taken = tables.flatMap(({ source }) => (source.kind === 'table' ? source.parts : (source.sql.match(/[\p{L}\p{N}_$]+/gu) ?? [])))
  const ctes = new FreshNames(taken)
  const named = branches.map((branch) => ({ branch, name: ctes.take(`by_${branch.home.name.replace(/\W+/g, '_')}`) }))
  const columnOf = new Map<Component, string>()
  for (const { branch } of named) for (const c of branch.components) columnOf.set(c, inside.take(c.name))

  const values = new Map<Component, Expr>()
  const parts = named.map(({ branch, name }) => {
    const { select, aliases } = writeBranch(plan, branch, keys, options)
    const columns = branch.components.map((c) => `${toSql(aliases.component(c))} AS ${sqlName(columnOf.get(c)!)}`)
    let marksPresence = false
    for (const c of branch.components) {
      const column: Expr = { kind: 'sql', text: `${name}.${sqlName(columnOf.get(c)!)}` }
      const empty = emptyValue(c)
      // With no dimensions every branch has its one row, so nothing can be missing.
      if (empty.kind === 'null' || keys.length === 0) values.set(c, column)
      else if (empty.kind === 'number') values.set(c, { kind: 'sql', text: `COALESCE(${column.text}, ${empty.text})` })
      else {
        // The total can be NULL over real rows too, so a missing row needs a marker of its own.
        marksPresence = true
        const missing: Expr = { kind: 'isNull', not: false, of: { kind: 'sql', text: `${name}.present` } }
        values.set(c, { kind: 'case', whens: [{ when: missing, then: empty }], otherwise: column })
      }
    }
    return `${name} AS (\n  ${indent(select(marksPresence ? [...columns, '1 AS present'] : columns))}\n)`
  })

  const metricColumns = measures.map((m, i) => `${toSql(m.combine((c) => values.get(c)!))} AS ${sqlName(metricNames[i])}`)
  if (keys.length === 0) {
    const from = named.map(({ name }, i) => (i ? `CROSS JOIN ${name}` : `FROM ${name}`))
    return `WITH ${parts.join(',\n')}\nSELECT\n  ${metricColumns.join(',\n  ')}\n${from.join('\n')}`
  }

  const groups = ctes.take('groups')
  const keyList = keys.map(sqlName).join(', ')
  parts.push(`${groups} AS (\n  ${named.map(({ name }) => `SELECT ${keyList} FROM ${name}`).join('\n  UNION\n  ')}\n)`)
  const keyColumns = keys.map((key, i) => `${groups}.${sqlName(key)} AS ${sqlName(names[i])}`)
  const joins = named.map(({ name }) => {
    const on = keys.map((key) => `${name}.${sqlName(key)} IS NOT DISTINCT FROM ${groups}.${sqlName(key)}`)
    return `LEFT JOIN ${name}\n  ON ${on.join('\n  AND ')}`
  })
  return `WITH ${parts.join(',\n')}\nSELECT\n  ${[...keyColumns, ...metricColumns].join(',\n  ')}\nFROM ${groups}\n${joins.join('\n')}`
}
