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
  // A worker made from text follows this page's rules about which addresses it may contact
  // (Content-Security-Policy in index.html). One made from a file wouldn't.
  const script = URL.createObjectURL(new Blob([`importScripts(${JSON.stringify(new URL(bundle.mainWorker!, location.href).href)})`], { type: 'text/javascript' }))
  const worker = new Worker(script)
  // DuckDB doesn't report either of these two failures, and would leave the page waiting for ever.
  const broken = new Promise<never>((_, reject) => worker.addEventListener('error', () => reject(new Error('Part of it couldn’t be downloaded.'))))
  const module = download(bundle.mainModule, onProgress)
  try {
    return await Promise.race([broken, module.then((url) => connect(worker, url))])
  } catch (problem) {
    worker.terminate()
    throw problem
  }
}

/** Fetches a file and returns an address that can't fail any more. */
async function download(url: string, onProgress: (part: number) => void): Promise<string> {
  const response = await fetch(url).catch(() => undefined)
  if (!response?.ok || !response.body) throw new Error('Part of it couldn’t be downloaded.')
  const total = Number(response.headers.get('content-length'))
  let loaded = 0
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        loaded += chunk.length
        // The length is that of the compressed file, if it is compressed, so this can go past the end.
        if (total) onProgress(Math.min(1, loaded / total))
        out.enqueue(chunk)
      },
    }),
  )
  return URL.createObjectURL(await new Response(counted, { headers: { 'content-type': 'application/wasm' } }).blob())
}

async function connect(worker: Worker, module: string): Promise<BrowserDatabase> {
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker)
  await db.instantiate(module, null)
  URL.revokeObjectURL(module)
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
