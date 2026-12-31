// Prints how Count Once does on the official Ossie compliance cases.
import { check, officialCases } from '../tests/ost.ts'

let failed = 0
const cases = officialCases()
for (const test of cases) {
  const wrong = (await Promise.all(test.asks.map((ask) => check(test, ask)))).filter((w) => w !== undefined)
  if (wrong.length) failed++
  console.log(`${wrong.length ? 'FAIL' : 'pass'}  ${test.name}  ${test.title}`)
  for (const w of wrong) console.log(w.replace(/^/gm, '      '))
}
console.log(`\n${cases.length - failed} of ${cases.length} official cases pass.`)
process.exitCode = failed ? 1 : 0
