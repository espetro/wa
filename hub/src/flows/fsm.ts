// A small typed state machine over the flow model.
//
// The spike in docs/USER-FLOWS.md measured xstate, effect and @rivetkit/effect
// under scriptc 0.5.2: each one needs a Node island (a 97 MB libnode pack, or
// a binary that cannot start), which the shipped binary cannot carry. So wa
// carries its own machine: a table of transitions and a reducer.
//
// Nothing here touches the network or the disk. It is plain data plus a
// lookup, so it compiles statically.

import type { FlowDefinition, GuardResolver, StateDef, Transition } from "./types.ts"

/** The part of a flow definition a machine needs. */
export interface Machine<S extends string = string, A extends string = string> {
  readonly initial: S
  readonly states: readonly StateDef<S>[]
  readonly actions: readonly string[]
  readonly transitions: readonly Transition<S, A>[]
}

/** A machine built from a flow definition. */
export function machineOf<S extends string, A extends string>(
  flow: FlowDefinition<S, A>,
): Machine<S, A> {
  return {
    initial: flow.initial,
    states: flow.states,
    actions: flow.actions.map((a) => a.id),
    transitions: flow.transitions,
  }
}

/** The state a machine starts in. */
export function initialState<S extends string>(m: Machine<S>): S {
  return m.initial
}

/** True when the machine knows the state. */
export function hasState<S extends string>(m: Machine<S>, state: string): state is S {
  return m.states.some((s) => s.id === state)
}

/**
 * The state an action leads to, or null when the action is not allowed.
 *
 * A guard is a named condition. `guards` decides whether the named condition
 * holds; without a resolver a guarded edge is never taken, so an unknown
 * guard cannot silently open a path.
 */
export function nextState<S extends string, A extends string>(
  m: Machine<S, A>,
  from: S,
  action: A,
  guards?: GuardResolver<S, A>,
): S | null {
  for (const t of m.transitions) {
    if (t.from !== from || t.action !== action) continue
    if (t.guard === undefined) return t.to
    if (guards === undefined) continue
    if (guards(t.guard, from, action)) return t.to
  }
  return null
}

/** The actions a machine accepts in a state. */
export function actionsFrom<S extends string, A extends string>(
  m: Machine<S, A>,
  from: S,
  guards?: GuardResolver<S, A>,
): A[] {
  const out: A[] = []
  for (const t of m.transitions) {
    if (t.from !== from) continue
    if (t.guard !== undefined) {
      if (guards === undefined) continue
      if (!guards(t.guard, from, t.action)) continue
    }
    if (!out.includes(t.action)) out.push(t.action)
  }
  return out
}

/**
 * The states a machine can reach from its initial state.
 *
 * Guarded edges count as reachable: the guard is a condition of the
 * product, not a promise that the condition holds right now.
 */
export function reachableStates<S extends string, A extends string>(
  m: Machine<S, A>,
): S[] {
  const seen = new Set<S>([m.initial])
  const queue: S[] = [m.initial]
  while (queue.length > 0) {
    const cur = queue.shift() as S
    for (const t of m.transitions) {
      if (t.from !== cur) continue
      if (seen.has(t.to)) continue
      seen.add(t.to)
      queue.push(t.to)
    }
  }
  return [...seen]
}

/** The states a machine can never reach from its initial state. */
export function unreachableStates<S extends string, A extends string>(
  m: Machine<S, A>,
): S[] {
  const reachable = new Set(reachableStates(m))
  return m.states.filter((s) => !reachable.has(s.id)).map((s) => s.id)
}

/** A step of a machine: the state before and after an action. */
export interface Step<S extends string = string, A extends string = string> {
  readonly from: S
  readonly action: A
  readonly to: S
}

/**
 * Runs a list of actions through a machine and returns the steps taken.
 *
 * A refused action (no edge) ends the run: the result says how far the
 * machine got.
 */
export function run<S extends string, A extends string>(
  m: Machine<S, A>,
  actions: readonly A[],
  guards?: GuardResolver<S, A>,
): { readonly steps: Step<S, A>[]; readonly state: S; readonly refused?: A } {
  const steps: Step<S, A>[] = []
  let state = m.initial
  for (const action of actions) {
    const to = nextState(m, state, action, guards)
    if (to === null) return { steps, state, refused: action }
    steps.push({ from: state, action, to })
    state = to
  }
  return { steps, state }
}
