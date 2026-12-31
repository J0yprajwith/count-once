// DuckDB in the browser. It runs in a worker, and nothing it reads leaves the page.
import * as duckdb from '@duckdb/duckdb-wasm'
import ehWorker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url'
import mvpWorker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url'
import ehModule from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url'
import mvpModule from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url'
import type { Database } from '../core/run.ts'

export interface BrowserDatabase extends Database {
  addFile(name: string, bytes: Uint8Array): Promise<void>
}

let opening: Promise<BrowserDatabase> | undefined

/** Opens the database once, however many times it is asked for. */
export function openBrowserDatabase(onProgress: (part: number) => void): Promise<BrowserDatabase> {
  opening ??= open(onProgress).catch((problem) => {
    opening = undefined
    throw problem
  })
  return opening
}

async function open(onProgress: (part: number) => void): Promise<BrowserDatabase> {
  const bundle = await duckdb.selectBundle({
    mvp: { mainModule: mvpModule, mainWorker: mvpWorker },
    eh: { mainModule: ehModule, mainWorker: ehWorker },
  })
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(bundle.mainWorker!))
  await db.instantiate(bundle.mainModule, null, ({ bytesLoaded, bytesTotal }) => {
    if (bytesTotal) onProgress(Math.min(1, bytesLoaded / bytesTotal))
  })
  const connection = await db.connect()
  // Without this DuckDB may fetch an extension from its own servers when a query needs one.
  await connection.query('SET autoinstall_known_extensions = false')
  return {
    run: async (sql) => void (await connection.query(sql)),
    rows: async (sql) => {
      const table = await connection.query(sql)
      const columns = table.schema.fields.map((_, i) => table.getChildAt(i)!)
      return Array.from({ length: table.numRows }, (_, row) => columns.map((column) => column.get(row) as unknown))
    },
    addFile: (name, bytes) => db.registerFileBuffer(name, bytes),
  }
}
