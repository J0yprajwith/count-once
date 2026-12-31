// Which datasets can be joined to which without repeating rows (section 4 of the spec).
//
// A step goes from a dataset to one where each row has at most one match: from orders to
// customers, never back. A path is a chain of steps. If there are two paths, choosing one
// would be a guess, so the planner refuses instead.
import type { Dataset, Field, Model, Relationship } from './model.ts'

export interface Step {
  relationship: Relationship
  from: Dataset
  to: Dataset
  /** The fields that must be equal, as [from, to]. */
  pairs: [Field, Field][]
}

/** Names the claim a step relies on: "each row of `from` matches at most one row of `to`". */
export const stepId = (step: Step): string => JSON.stringify([step.relationship.name, step.to.name])

function stepOf(relationship: Relationship, forwards: boolean): Step {
  const { from, to, fromFields, toFields } = relationship
  return forwards
    ? { relationship, from, to, pairs: fromFields.map((f, i) => [f, toFields[i]]) }
    : { relationship, from: to, to: from, pairs: toFields.map((f, i) => [f, fromFields[i]]) }
}

/** Goes back from a dataset, step by step, to where a search started. */
function stepsTo(dataset: Dataset, cameBy: Map<Dataset, Step | undefined>): Step[] {
  const steps: Step[] = []
  for (let step = cameBy.get(dataset); step; step = cameBy.get(step.from)) steps.unshift(step)
  return steps
}

export class Graph {
  private steps = new Map<Dataset, Step[]>()
  /** Every relationship, both ways, whether or not it repeats rows. */
  private links = new Map<Dataset, Step[]>()

  constructor(model: Model) {
    for (const dataset of model.datasets.values()) {
      this.steps.set(dataset, [])
      this.links.set(dataset, [])
    }
    for (const relationship of model.relationships) {
      const { from, to, cardinality } = relationship
      if (from === to) continue
      this.links.get(from)!.push(stepOf(relationship, true))
      this.links.get(to)!.push(stepOf(relationship, false))
      if (cardinality !== 'OneToMany') this.steps.get(from)!.push(stepOf(relationship, true))
      if (cardinality !== 'ManyToOne') this.steps.get(to)!.push(stepOf(relationship, false))
    }
  }

  /** Every step in the model. */
  allSteps(): Step[] {
    return [...this.steps.values()].flat()
  }

  /** Does this link keep to one match for each row, or is it a relationship taken backwards? */
  isStep(link: Step): boolean {
    return this.steps.get(link.from)!.some((step) => step.relationship === link.relationship)
  }

  /** Every dataset that can be joined to this one without repeating its rows. */
  reachable(from: Dataset): Set<Dataset> {
    const seen = new Set([from])
    for (const dataset of seen) for (const step of this.steps.get(dataset)!) seen.add(step.to)
    return seen
  }

  /** The path between two datasets, or two of them if there are more: a second one is already too many. */
  paths(from: Dataset, to: Dataset): Step[][] {
    const first = this.path(from, to)
    if (!first) return []
    // Any other path misses at least one step of this one. Following every path instead
    // could take years, if a model connects a dozen tables to each other.
    for (const missing of first) {
      const second = this.path(from, to, missing)
      if (second) return [first, second]
    }
    return [first]
  }

  /** The first path found, following steps in the order of the model. */
  private path(from: Dataset, to: Dataset, without?: Step): Step[] | undefined {
    const cameBy = new Map<Dataset, Step | undefined>()
    const waiting: { dataset: Dataset; by?: Step }[] = [{ dataset: from }]
    while (waiting.length) {
      const { dataset, by } = waiting.pop()!
      if (cameBy.has(dataset)) continue
      cameBy.set(dataset, by)
      if (dataset === to) return stepsTo(to, cameBy)
      for (const step of this.steps.get(dataset)!.toReversed()) if (step !== without) waiting.push({ dataset: step.to, by: step })
    }
    return undefined
  }

  /**
   * A tree of joins from one dataset to others, whether or not rows get repeated: how people
   * join tables by hand. It goes the way the model intends where it can, and only goes
   * against it (from customers to their orders) where nothing else gets there.
   * Undefined if something isn't connected at all.
   */
  handJoin(root: Dataset, targets: Iterable<Dataset>): Step[] | undefined {
    const cameBy = new Map<Dataset, Step | undefined>()
    const waiting = [{ dataset: root, by: undefined as Step | undefined, cost: 0 }]
    while (waiting.length) {
      waiting.sort((a, b) => a.cost - b.cost)
      const { dataset, by, cost } = waiting.shift()!
      if (cameBy.has(dataset)) continue
      cameBy.set(dataset, by)
      for (const step of this.steps.get(dataset)!) waiting.push({ dataset: step.to, by: step, cost: cost + 1 })
      for (const link of this.links.get(dataset)!) waiting.push({ dataset: link.to, by: link, cost: cost + 1000 })
    }
    const tree = new Set<Step>()
    for (const target of targets) {
      if (!cameBy.has(target)) return undefined
      for (const step of stepsTo(target, cameBy)) tree.add(step)
    }
    return [...tree]
  }
}
