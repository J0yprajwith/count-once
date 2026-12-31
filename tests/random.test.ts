import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Refusal } from '../src/core/errors.ts'
import { loadModel } from '../src/core/model.ts'
import { copiesSql, ordinaryJoin, ordinarySql } from '../src/core/ordinary.ts'
import { makePlan } from '../src/core/plan.ts'
import { checkPromises } from '../src/core/promises.ts'
import { readQuery } from '../src/core/query.ts'
import { execute, type Value } from '../src/core/run.ts'
import { planToSql } from '../src/core/sql.ts'
import { openDatabase } from '../src/node-db.ts'
import { makeQuestion, makeWorld, random, solve, type Cell } from './oracle.ts'

const WORLDS = Number(process.env.WORLDS ?? 100)
const QUESTIONS = 12

const sorted = (rows: (Cell | Value)[][]) =>
  rows.map((row) => JSON.stringify(row.map((v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 + 0 : v)))).sort()

test(`${WORLDS * QUESTIONS} random questions match a brute-force answer`, async () => {
  const seen = { answers: 0, refusals: new Map<string, number>(), plain: 0, wrongByHand: 0, comparedByHand: 0, once: 0 }
  for (let seed = 1; seed <= WORLDS; seed++) {
    const r = random(seed)
    const world = makeWorld(r)
    const { model, problems } = loadModel(world.yaml)
    assert.ok(model, `seed ${seed}: ${problems.map((p) => p.message).join(' ')}\n${world.yaml}`)
    const db = await openDatabase()
    await db.run(world.setup)
    const { proven } = await checkPromises(db, model)

    for (let n = 0; n < QUESTIONS; n++) {
      const asked = makeQuestion(r, world)
      const context = `seed ${seed}, question ${n}: ${JSON.stringify(asked.query)}`
      const expected = solve(world, asked)
      let plan
      try {
        plan = makePlan(readQuery(asked.query), model)
      } catch (problem) {
        if (!(problem instanceof Refusal)) throw problem
        assert.equal(problem.code, expected, context)
        seen.refusals.set(problem.code, (seen.refusals.get(problem.code) ?? 0) + 1)
        continue
      }
      assert.ok(Array.isArray(expected), `${context}: expected ${expected as string}, got an answer`)
      seen.answers++
      const safe = await execute(db, planToSql(plan))
      assert.deepEqual(sorted(safe.rows), sorted(expected), `${context}\n${planToSql(plan)}`)

      // The shorter SQL, used where the data was checked, must give the same answer.
      const short = planToSql(plan, { proven })
      if (short !== planToSql(plan)) seen.plain++
      assert.deepEqual(sorted((await execute(db, short)).rows), sorted(expected), `${context} (checked)\n${short}`)

      // If the ordinary join connects the tables the same way and the recount says it has every
      // row once, its answer must be right too. Otherwise the recount is wrong.
      const byHand = ordinarySql(plan)
      if (!byHand || plan.branches.every((b) => b.components.length === 0)) continue
      const routes = (steps: { relationship: object }[]) => new Set(steps.map((s) => s.relationship))
      const [mine, theirs] = [routes(plan.branches.flatMap((b) => b.steps)), routes(ordinaryJoin(plan)!.steps)]
      let once = mine.size === theirs.size && [...mine].every((route) => theirs.has(route))
      for (const { home } of plan.branches) {
        const copies = await execute(db, copiesSql(plan, home, [], plan)!)
        once &&= copies.rows.every(([count]) => count === 1)
      }
      seen.comparedByHand++
      if (once) seen.once++
      const ordinary = new Map((await execute(db, byHand)).rows.map((row) => [JSON.stringify(row.slice(0, asked.dimensions.length)), row]))
      const sameRows = expected.map((row) => ordinary.get(JSON.stringify(row.slice(0, asked.dimensions.length))) ?? [])
      const same = JSON.stringify(sorted(sameRows)) === JSON.stringify(sorted(expected))
      if (!same) seen.wrongByHand++
      assert.ok(same || !once, `${context}: every row was counted once, and the ordinary join is still wrong\n${byHand}`)
    }
    db.close()
  }
  console.log(
    `  ${seen.answers} answers (${seen.plain} with shorter SQL), refusals: ${[...seen.refusals].map(([code, n]) => `${code} ${n}`).join(', ')}; ` +
      `the ordinary join was wrong in ${seen.wrongByHand} of ${seen.comparedByHand}`,
  )
  // Guard against a generator that stops producing the interesting cases.
  assert.ok(seen.answers > WORLDS * 2 && seen.plain > WORLDS / 4 && seen.wrongByHand > 0 && seen.once > WORLDS / 4)
  for (const code of ['E_NO_PATH', 'E_PARTIAL_DIMENSION_REACHABILITY', 'E_NO_ANCHOR', 'E_UNSUPPORTED_FILTER_PATH', 'E_AMBIGUOUS_PATH']) {
    assert.ok(seen.refusals.has(code), `no question was refused with ${code}`)
  }
})
