// Minimal scriptc structural-copy probe. Run directly with Node, or compile it
// with scriptc and run the native artifact. It has no wa imports or state.

interface NarrowApi {
  scroll: () => string
  wrapped?: boolean
}

const wide = {
  total: () => 42,
  isAtEnd: () => false,
  scroll: () => "viewport",
  wheel: () => 0,
  wrapped: false,
}

function intercept(api: NarrowApi): void {
  api.scroll = () => "application"
  api.wrapped = true
}

intercept(wide)
const narrowed: NarrowApi = wide

console.log(JSON.stringify({
  identical: narrowed === wide,
  wideScroll: wide.scroll(),
  narrowedScroll: narrowed.scroll(),
  wideWrapped: wide.wrapped === true,
  narrowedWrapped: narrowed.wrapped === true,
  wideKeys: Object.keys(wide),
  narrowedKeys: Object.keys(narrowed),
}))
