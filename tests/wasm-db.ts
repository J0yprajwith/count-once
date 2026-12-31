// The DuckDB that the page uses, run in Node. It is an older version than the native one.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Database } from '../src/core/run.ts'

interface Column { get: (row: number) => unknown }
interface Table { numRows: number; schema: { fields: unknown[] }; getChildAt: (i: number) => Column }
interface Blocking {
  createDuckDB: (bundles: object, logger: object, runtime: object) => Promise<{
    instantiate: () => Promise<unknown>
    connect: () => { query: (sql: string) => Table; close: () => void }
  }>
  VoidLogger: new () => object
  NODE_RUNTIME: object
}

const require = createRequire(import.meta.url)
const dist = dirname(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs'))

export async function openWasmDatabase(): Promise<Database & { close: () => void }> {
  const duckdb = require(join(dist, 'duckdb-node-blocking.cjs')) as Blocking
  const bundle = (kind: string) => ({ mainModule: join(dist, `duckdb-${kind}.wasm`), mainWorker: join(dist, `duckdb-node-${kind}.worker.cjs`) })
  const db = await duckdb.createDuckDB({ mvp: bundle('mvp'), eh: bundle('eh') }, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME)
  await db.instantiate()
  const connection = db.connect()
  return {
    run: async (sql) => void connection.query(sql),
    rows: async (sql) => {
      const table = connection.query(sql)
      const columns = table.schema.fields.map((_, i) => table.getChildAt(i))
      return Array.from({ length: table.numRows }, (_, row) => columns.map((column) => column.get(row)))
    },
    close: () => connection.close(),
  }
}
