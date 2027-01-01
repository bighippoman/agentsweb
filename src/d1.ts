/** A database failure must not be reported as unreadable origin content. */
export function isDatabaseError(error: unknown, depth = 0): boolean {
  if (depth >= 4 || error == null) return false;
  const message = error instanceof Error ? error.message : error;
  if (
    typeof message === "string" &&
    /\b(?:D1_(?:[A-Z]+_)*ERROR|D1 DB|SQLITE_[A-Z_]+|database is locked)\b/i.test(
      message,
    )
  )
    return true;
  // D1 can wrap a failure in cause, and Promise.any groups provider errors.
  return (
    (error instanceof Error && isDatabaseError(error.cause, depth + 1)) ||
    (error instanceof AggregateError &&
      error.errors.some((cause) => isDatabaseError(cause, depth + 1)))
  );
}
