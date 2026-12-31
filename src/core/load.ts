// Puts tables where a model expects to find them.
import type { Model } from './model.ts'
import { sqlName, sqlString } from './print.ts'
import type { Database } from './run.ts'

/** Makes the schema (and database) that a table name such as sales.public.orders needs. */
export async function makeRoomFor(db: Database, parts: string[]): Promise<void> {
  if (parts.length > 3) throw new Error(`${parts.join('.')} has more parts than DuckDB allows (database, schema, table).`)
  if (parts.length === 3) await db.run(`ATTACH IF NOT EXISTS ':memory:' AS ${sqlName(parts[0])}`)
  if (parts.length > 1) await db.run(`CREATE SCHEMA IF NOT EXISTS ${parts.slice(0, -1).map(sqlName).join('.')}`)
}

/** The text of a file. Windows PowerShell writes UTF-16 when a command's output goes to a file with >. */
export const textOf = (bytes: Uint8Array): string => new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8').decode(bytes)

const READERS: Record<string, string> = { csv: 'read_csv', tsv: 'read_csv', parquet: 'read_parquet', json: 'read_json' }

export const tableNameOf = (file: string): string => file.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '')

export const canRead = (file: string): boolean => Object.hasOwn(READERS, extension(file))
const extension = (file: string) => /\.(\w+)$/.exec(file)?.[1].toLowerCase() ?? ''

export async function loadFile(db: Database, parts: string[], file: string): Promise<void> {
  await makeRoomFor(db, parts)
  const table = parts.map(sqlName).join('.')
  try {
    await db.run(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM ${READERS[extension(file)]}(${sqlString(file)})`)
  } catch (problem) {
    // Excel's plain "CSV" does this as soon as there is an é or a ₹ in the file.
    if (/not utf-8 encoded/i.test((problem as Error).message)) throw new Error(`${file} isn’t saved as UTF-8. In Excel, save it again as “CSV UTF-8”.`)
    throw problem
  }
  // Times with a time zone become UTC times. Otherwise the month of an order placed at midnight
  // would depend on whose computer this is.
  for (const [column, type] of await db.rows(`DESCRIBE ${table}`)) {
    if (type !== 'TIMESTAMP WITH TIME ZONE') continue
    const name = sqlName(String(column))
    await db.run(`ALTER TABLE ${table} ALTER COLUMN ${name} SET DATA TYPE TIMESTAMP USING make_timestamp(epoch_us(${name}))`)
  }
}

/** The file for a table, whatever its capitals. Undefined if there is none. */
function fileFor(table: string, files: string[]): string | undefined {
  const [file, other] = files.filter((f) => canRead(f) && tableNameOf(f).toLowerCase() === table.toLowerCase())
  if (other) throw new Error(`${file} and ${other} would both be the table ${table}. Keep one of them.`)
  return file
}

/** Loads every file as a table of its own. Returns the names of the tables. */
export async function loadAll(db: Database, files: string[]): Promise<string[]> {
  for (const file of files) await loadFile(db, [tableNameOf(file)], fileFor(tableNameOf(file), files)!)
  return files.map(tableNameOf)
}

/** Loads a file for every table the model reads. Returns the tables that have none. */
export async function loadFor(db: Database, model: Model, files: string[]): Promise<string[]> {
  const missing: string[] = []
  const done = new Set<string>()
  for (const { source } of model.datasets.values()) {
    if (source.kind !== 'table') continue
    const table = source.parts.map(sqlName).join('.')
    if (done.has(table)) continue
    done.add(table)
    const file = fileFor(source.parts.at(-1)!, files)
    if (file) await loadFile(db, source.parts, file)
    else missing.push(table)
  }
  return missing
}
