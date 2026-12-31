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
  const address = (file: string) => new URL(file, location.href).href
  // A worker made from text follows this page's rules about which addresses it may contact
  // (Content-Security-Policy in index.html). One made from a file wouldn't.
  const script = URL.createObjectURL(new Blob([REPORT_FAILURES, `importScripts(${JSON.stringify(address(bundle.mainWorker!))})`], { type: 'text/javascript' }))
  const worker = new Worker(script)
  const broken = new Promise<never>((_, reject) => {
    const failed = (e: Event) => {
      // It is dealt with here, so it is neither a crash of the page nor a message for DuckDB.
      e.preventDefault()
      e.stopImmediatePropagation()
      reject(new Error('Part of it couldn’t be downloaded.'))
    }
    worker.addEventListener('error', failed)
    worker.addEventListener('message', (e) => e.data === FAILED && failed(e))
  })
  try {
    return await Promise.race([broken, connect(worker, address(bundle.mainModule), onProgress)])
  } catch (problem) {
    worker.terminate()
    throw problem
  }
}

const FAILED = 'failed'

/**
 * DuckDB says nothing when its WebAssembly file doesn't download, and the page would wait for
 * ever. This makes the worker tell the page.
 *
 * Downloading the file here first, to be sure of it, isn't an option: it is 36 MB, and a
 * browser with little storage can't keep a copy.
 */
const REPORT_FAILURES = `addEventListener('unhandledrejection', (e) => { e.preventDefault(); postMessage('${FAILED}') });`

async function connect(worker: Worker, module: string, onProgress: (part: number) => void): Promise<BrowserDatabase> {
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker)
  await db.instantiate(module, null, ({ bytesLoaded, bytesTotal }) => {
    // The total is that of the compressed file, if it is compressed, so this can go past the end.
    if (bytesTotal) onProgress(Math.min(1, bytesLoaded / bytesTotal))
  })
  const connection = await db.connect()
  return {
    run: async (sql) => void (await connection.query(sql)),
    rows: async (sql) => {
      const table = await connection.query(sql)
      const columns = table.schema.fields.map((_, i) => table.getChildAt(i)!)
      return Array.from({ length: table.numRows }, (_, row) => columns.map((column) => column.get(row) as unknown))
    },
    addFile: async (name, bytes) => {
      const extension = /\.(json|parquet)$/i.exec(name)?.[1].toLowerCase()
      if (extension) {
        // DuckDB keeps the readers for these apart, and gets them from its own site when they are needed.
        await connection.query(`LOAD ${extension}`).catch(() => {
          throw new Error(`To read ${name}, the page has to download a part of DuckDB from extensions.duckdb.org, and that didn’t work. Try again, use a CSV file, or use the command line.`)
        })
      }
      await db.registerFileBuffer(name, bytes)
    },
  }
}
