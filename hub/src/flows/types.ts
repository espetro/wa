// The types of the user-flow model.
//
// The model is plain data: entities with a state machine, and flows that are
// states, actions and transitions over those states. Every flow carries a
// status (what wa does today) and a reason (why the rest is not built yet),
// so the gap between the product and the plan is visible in the code and not
// only in a document.
//
// The model has no dependency on a state machine library: the spike in
// docs/USER-FLOWS.md measured that xstate, effect and @rivetkit/effect all
// need a Node island under scriptc 0.5.2, which the shipped binary cannot
// carry. These types are plain TypeScript and compile statically.

/** What wa does with a flow today. */
export type FlowStatus = "implemented" | "partial" | "not-implemented"

/**
 * Why a flow is not fully implemented.
 *
 * - `shipped`: the flow is implemented and shipped.
 * - `stability`: the rest waits until the part that exists is stable enough.
 * - `community-use`: the rest waits until the community asks for it.
 * - `need`: the rest waits until wa itself needs it.
 */
export type FlowReason = "shipped" | "stability" | "community-use" | "need"

/** The entities the model knows. */
export type EntityId = "account" | "chat" | "message" | "daemon"

/** One state of a state machine. */
export interface StateDef<S extends string = string> {
  readonly id: S
  readonly description: string
}

/** One action (event) of a state machine. */
export interface ActionDef<A extends string = string> {
  readonly id: A
  readonly description: string
}

/** One edge of a state machine. */
export interface Transition<S extends string = string, A extends string = string> {
  readonly from: S
  readonly action: A
  readonly to: S
  /** The name of the condition that has to hold for the edge to be taken. */
  readonly guard?: string
}

/** A module of the product that implements part of a flow. */
export interface Evidence {
  /** Path from the repository root. */
  readonly module: string
  /** Exported names the flow needs. Checked against the file. */
  readonly exports?: readonly string[]
  /** What this module contributes. */
  readonly note?: string
}

/** A flow: a state machine with a status and the modules that implement it. */
export interface FlowDefinition<S extends string = string, A extends string = string> {
  readonly id: string
  readonly entity: EntityId
  readonly title: string
  readonly summary: string
  readonly status: FlowStatus
  readonly reason: FlowReason
  readonly initial: S
  readonly states: readonly StateDef<S>[]
  readonly actions: readonly ActionDef<A>[]
  readonly transitions: readonly Transition<S, A>[]
  /** The modules that implement this flow. Empty when the flow is not implemented. */
  readonly implementedBy: readonly Evidence[]
  /** What is missing. Empty when the flow is fully implemented. */
  readonly gaps: readonly string[]
}

/** A concrete kind of a generic entity, with its own status. */
export interface KindDefinition {
  readonly id: string
  readonly label: string
  readonly status: FlowStatus
  readonly reason: FlowReason
  /** How wa handles this kind today. */
  readonly how: string
  readonly implementedBy: readonly Evidence[]
}

/** An entity: a generic thing with a state machine and, sometimes, kinds. */
export interface EntityDefinition {
  readonly id: EntityId
  readonly title: string
  readonly summary: string
  readonly initial: string
  readonly states: readonly StateDef[]
  readonly actions: readonly ActionDef[]
  readonly transitions: readonly Transition[]
  /** The concrete implementations of this entity. */
  readonly kinds: readonly KindDefinition[]
}

/** The whole model. */
export interface FlowRegistry {
  readonly version: string
  readonly entities: readonly EntityDefinition[]
  readonly flows: readonly FlowDefinition[]
}

/** A resolver for the named guards of a state machine. */
export type GuardResolver<S extends string = string, A extends string = string> = (
  guard: string,
  from: S,
  action: A,
) => boolean
