// Writes a first draft of a model for tables that don't have one.
//
// It looks at the data: a column whose values never repeat can be a key, and a column whose
// values are found in another table's key probably points at it. That is a guess, so the
// file says so at the top and a person should read it.
import { SPEC_VERSION } from './model.ts'
import { isRegular, written } from './names.ts'
import { inExpression } from './parser.ts'
import { sqlName } from './print.ts'
import { execute, type Database } from './run.ts'

interface Column {
  name: string
  type: string
  distinct: number
  nulls: number
}

interface Table {
  name: string
  rows: number
  columns: Column[]
  key?: Column
}

const NUMBER = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|U\w*INT\w*|FLOAT|DOUBLE|DECIMAL.*)$/
// Adding these up means nothing: twelve prices, or three percentages.
const NOT_A_SUM = /(^|_)(rate|ratio|percent|pct|avg|average|mean|price|age|rating|score|latitude|longitude|lat|lng|lon)(_|$)/i
const NOT_A_MEASURE = /(^|_)(id|key|code|zip|pin|pincode|postcode|phone|year|month|day|week|quarter|number|no|version|index|rank)(_|$)/i

/** order_id, orderId and "Order ID", but not paid. */
const isId = (name: string) => /(^|[_ ])id$/i.test(name) || /[a-z]I[dD]$/.test(name)

const singular = (name: string) => name.toLowerCase().replace(/ies$/, 'y').replace(/([^su])s$/, '$1')

export async function guessModel(db: Database, names: string[], modelName = 'my_model'): Promise<string> {
  const tables: Table[] = []
  for (const name of names) tables.push(await describe(db, name))
  for (const table of tables) table.key = findKey(table)

  const links: string[] = []
  const linked = new Set<string>()
  for (const from of tables) {
    for (const column of from.columns) {
      for (const to of tables) {
        if (to === from || !to.key || !pointsAt(column, from, to)) continue
        if (linked.has([to.name, from.name].join('\n')) && column === from.key) continue
        if (!(await mostlyFound(db, from, column, to))) continue
        const oneToOne = column === from.key
        linked.add([from.name, to.name].join('\n'))
        links.push(
          [
            `  - name: ${text(`${from.name}_to_${to.name}${links.some((l) => l.includes(`name: ${text(`${from.name}_to_${to.name}`)}\n`)) ? `_by_${column.name}` : ''}`)}`,
            `    from: ${text(from.name)}`,
            `    to: ${text(to.name)}`,
            `    from_columns: [${text(column.name)}]`,
            `    to_columns: [${text(to.key.name)}]`,
            ...(oneToOne ? ['    cardinality: OneToOne'] : []),
          ].join('\n'),
        )
      }
    }
  }

  return [
    '# Count Once wrote this by looking at your data. Read it before you trust it:',
    '# - is each primary_key really unique, or only so far?',
    '# - does each relationship connect the right columns?',
    '# - does it make sense to add up each metric?',
    `version: ${SPEC_VERSION}`,
    `name: ${text(modelName)}`,
    'datasets:',
    ...tables.map(datasetYaml),
    ...(links.length ? ['relationships:', ...links] : []),
    '',
  ].join('\n')
}

async function describe(db: Database, name: string): Promise<Table> {
  const columns = (await db.rows(`DESCRIBE SELECT * FROM ${sqlName(name)}`)).map((row) => ({ name: String(row[0]), type: String(row[1]) }))
  const counts = columns.flatMap(({ name: c }) => [`COUNT(DISTINCT ${sqlName(c)})`, `COUNT(*) - COUNT(${sqlName(c)})`])
  const [row] = (await execute(db, `SELECT COUNT(*), ${counts.join(', ')} FROM ${sqlName(name)}`)).rows as number[][]
  return { name, rows: row[0], columns: columns.map((c, i) => ({ ...c, distinct: row[1 + 2 * i], nulls: row[2 + 2 * i] })) }
}

function findKey(table: Table): Column | undefined {
  const own = singular(table.name)
  const unique = table.columns.filter((c) => table.rows > 0 && c.distinct === table.rows && c.nulls === 0)
  const named = (test: (name: string) => boolean) => unique.find((c) => test(c.name.toLowerCase()))
  return (
    named((n) => n === 'id' || n === `${own}_id` || n === `${own}id`) ??
    named((n) => /(^|_)(id|key|code|no|number)$/.test(n)) ??
    // A date can identify a day in a calendar, but a price that happens not to repeat identifies nothing.
    unique.find((c) => c === table.columns[0] && !/^(DOUBLE|FLOAT|DECIMAL)/.test(c.type))
  )
}

function pointsAt(column: Column, from: Table, to: Table): boolean {
  const [name, key, target] = [column.name.toLowerCase(), to.key!.name.toLowerCase(), singular(to.name)]
  if (key === 'id') return name === `${target}_id` || name === `${target}id`
  if (name !== key && !name.endsWith(`_${key}`)) return false
  // Two tables with an "id"-like first column of the same name are only linked if it is the same thing.
  return column !== from.key || name === key
}

async function mostlyFound(db: Database, from: Table, column: Column, to: Table): Promise<boolean> {
  const [a, b] = [sqlName(column.name), sqlName(to.key!.name)]
  const { rows } = await execute(
    db,
    `SELECT COUNT(*), COUNT(*) FILTER (WHERE CAST(${a} AS VARCHAR) IN (SELECT CAST(${b} AS VARCHAR) FROM ${sqlName(to.name)})) FROM (SELECT DISTINCT ${a} FROM ${sqlName(from.name)} WHERE ${a} IS NOT NULL)`,
  )
  const [all, found] = rows[0] as number[]
  return all > 0 && found / all >= 0.5 && column.type === to.key!.type
}

function datasetYaml(table: Table): string {
  const fields = table.columns.map((c) => {
    // Ids are for joining. They stay usable by name, but nobody wants them in a list of choices.
    const hidden = isId(c.name) ? ', extended_metadata: {hidden: true}' : ''
    return `      - {name: ${text(c.name)}, datatype: ${dataType(c.type)}, expression: {sql: ${text(inExpression(c.name))}}${hidden}}`
  })
  const taken = new Set(table.columns.map((c) => c.name.toLowerCase()))
  const metric = (name: string, sql: string) => {
    if (taken.has(name.toLowerCase())) return []
    taken.add(name.toLowerCase())
    return [`      - {name: ${text(name)}, expression: {sql: ${text(sql)}}}`]
  }
  const metrics = [
    ...metric(`${singular(table.name).replace(/\W+/g, '_')}_count`, 'COUNT(*)'),
    ...table.columns
      .filter((c) => NUMBER.test(c.type) && c !== table.key && !NOT_A_MEASURE.test(c.name))
      .flatMap((c) => (NOT_A_SUM.test(c.name) ? metric(`average_${c.name}`, `AVG(${inExpression(c.name)})`) : metric(`total_${c.name}`, `SUM(${inExpression(c.name)})`))),
  ]
  // A table whose own id repeats is worth pointing out: nothing can be joined to it safely.
  const own = singular(table.name)
  const almost = table.key ? undefined : table.columns.find((c) => ['id', `${own}_id`, `${own}id`].includes(c.name.toLowerCase()))
  return [
    ...(almost ? [`  # ${JSON.stringify(almost.name)} looks like the key of ${JSON.stringify(table.name)}, but it isn't unique: ${table.rows} rows, ${almost.distinct} different values.`] : []),
    `  - name: ${text(table.name)}`,
    `    source: ${text(written(table.name))}`,
    ...(table.key ? [`    primary_key: [${text(table.key.name)}]`] : []),
    '    fields:',
    ...fields,
    '    metrics:',
    ...metrics,
  ].join('\n')
}

function dataType(type: string): string {
  if (/INT/.test(type)) return 'Integer'
  if (type.startsWith('DECIMAL')) return 'Decimal'
  if (type === 'DOUBLE' || type === 'FLOAT') return 'Float'
  if (type === 'BOOLEAN') return 'Boolean'
  if (type === 'DATE') return 'Date'
  if (type === 'TIME') return 'Time'
  if (type === 'TIMESTAMP WITH TIME ZONE') return 'DateTimeTz'
  if (type.startsWith('TIMESTAMP')) return 'DateTime'
  return type === 'VARCHAR' ? 'String' : 'Opaque'
}

/** Text for YAML: plain when it is a simple word, otherwise in quotes. */
const text = (value: string) => (isRegular(value) && !/^(true|false|null|yes|no|on|off|y|n|~)$/i.test(value) ? value : JSON.stringify(value))
