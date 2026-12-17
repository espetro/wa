import test from "node:test"
import assert from "node:assert/strict"
import { parseScriptcWarnings } from "../../scripts/release-diagnostics/compiler.mjs"

test("release diagnostics preserve semantic warning locations, types, order, and hints", () => {
  const raw = `/repo/a.ts:10:20 - warning SC6001: converting this '{ wide: string; scroll: () => void }' to '{ scroll: () => void }' copies it (a conversion to another layout builds a new object), while under Node both names refer to one object: the program writes field 'scroll', and such a write reaches only one of the two objects

  10 | intercept(wide)
     |                    ^~~~

  hint: keep the value at its own type ('{ wide: string; scroll: () => void }') where it is passed or stored, or copy it explicitly (a spread, 'structuredClone') so that Node copies it too

/repo/b.ts:30:4 - warning SC6014: objects of this type enumerate their keys as 'id, text, time' natively, but assignments here (or Object.assign) add optional properties to an existing object in an order that depends on the path the program takes; under Node each object lists its keys in the order it created them, and the program observes the key order of this type (JSON.stringify, Object.keys, for-in, console output or a value passed to untyped code)

  hint: create every property in one object literal, in the order wanted (set a property that comes later to undefined), or do not rely on the key order of these objects

2 warnings: the program compiled, but these sites can behave differently from Node.
`
  const warnings = parseScriptcWarnings(raw)
  assert.equal(warnings.length, 2)
  assert.deepEqual(warnings.map((warning) => warning.code), ["SC6001", "SC6014"])
  assert.equal(warnings[0].file, "/repo/a.ts")
  assert.equal(warnings[0].line, 10)
  assert.equal(warnings[0].column, 20)
  assert.equal(warnings[0].sourceType, "{ wide: string; scroll: () => void }")
  assert.equal(warnings[0].targetType, "{ scroll: () => void }")
  assert.match(warnings[0].hint, /keep the value at its own type/)
  assert.match(warnings[0].raw, /10 \| intercept\(wide\)/)
  assert.deepEqual(warnings[1].nativeKeyOrder, ["id", "text", "time"])
  assert.match(warnings[1].hint, /create every property in one object literal/)
})

test("release diagnostics extract types from nested conversion warnings", () => {
  const raw = `/repo/c.ts:40:12 - warning SC6001: this conversion copies the '{ wide: string; scroll: () => void }' inside the value into a '{ scroll: (() => void) | undefined }' (a conversion to another layout builds a new object), while under Node both names refer to one object

  hint: keep the value at its own type where it is passed or stored

1 warning: the program compiled, but these sites can behave differently from Node.
`
  const [warning] = parseScriptcWarnings(raw)
  assert.equal(warning.code, "SC6001")
  assert.equal(warning.sourceType, "{ wide: string; scroll: () => void }")
  assert.equal(warning.targetType, "{ scroll: (() => void) | undefined }")
  assert.match(warning.hint, /keep the value/)
})

test("release diagnostics retain non-semantic scriptc warnings", () => {
  const warnings = parseScriptcWarnings("warning SC6101: 1 function that likely runs often uses untyped values, which runs slower than typed code.\n  hint: add types to compile these statically; see scriptc coverage --explain-dynamic\n\nThe program compiled.\n")
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].code, "SC6101")
  assert.equal(warnings[0].file, null)
  assert.match(warnings[0].hint, /add types/)
  assert.match(warnings[0].raw, /The program compiled/)
})
