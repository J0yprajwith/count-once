// DuckDB for the command line and the tests.
import { DuckDBInstance } from '@duckdb/node-api'
import type { Database } from './core/run.ts'

export async function openDatabase(): Promise<Database & { close: () => void }> {
  const instance = await DuckDBInstance.create(':memory:')
  const connection = await instance.connect()
  return {
    run: async (sql) => void (await connection.run(sql)),
    rows: async (sql) => (await connection.runAndReadAll(sql)).getRowsJS() as unknown[][],
    close: () => {
      connection.closeSync()
      instance.closeSync()
    },
  }
}
