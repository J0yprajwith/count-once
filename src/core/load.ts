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

const READERS: Record<string, string> = { csv: 'read_csv', tsv: 'read_csv', parquet: 'read_parquet', json: 'read_json' }

export const tableNameOf = (file: string): string => file.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '')

export const canRead = (file: string): boolean => Object.hasOwn(READERS, extension(file))
const extension = (file: string) => /\.(\w+)$/.exec(file)?.[1].toLowerCase() ?? ''

export async function loadFile(db: Database, parts: string[], file: string): Promise<void> {
  await makeRoomFor(db, parts)
  await db.run(`CREATE OR REPLACE TABLE ${parts.map(sqlName).join('.')} AS SELECT * FROM ${READERS[extension(file)]}(${sqlString(file)})`)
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
    const wanted = source.parts.at(-1)!.toLowerCase()
    const file = files.find((f) => canRead(f) && tableNameOf(f).toLowerCase() === wanted)
    if (file) await loadFile(db, source.parts, file)
    else missing.push(table)
  }
  return missing
}
