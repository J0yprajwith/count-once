// Writes the sample bookshop as files, so the command line has something to read.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SHOP_DATA, SHOP_MODEL } from '../src/data/shop.ts'
import { openDatabase } from '../src/node-db.ts'

const folder = join(import.meta.dirname, '../examples/bookshop')
mkdirSync(join(folder, 'data'), { recursive: true })
writeFileSync(join(folder, 'model.yaml'), SHOP_MODEL)
const db = await openDatabase()
await db.run(SHOP_DATA)
for (const [table] of await db.rows('SELECT table_name FROM duckdb_tables()')) {
  await db.run(`COPY ${table} TO '${join(folder, 'data', `${table}.csv`)}' (HEADER)`)
}
