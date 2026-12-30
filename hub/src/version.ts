// The version of the running wa.
//
// A release build bakes the version into the binary at compile time:
// hub/vite.config.ts passes --define='process.env.WA_VERSION="<version>"' to
// scriptc, so the compiler folds the value in and the shipped binary never
// reports "dev". A source run without that define falls back to "dev".

/** The version of this build, for example "0.2.0". */
export function waVersion(): string {
  const v = process.env.WA_VERSION
  return v !== undefined && v.trim() !== "" ? v.trim() : "dev"
}
