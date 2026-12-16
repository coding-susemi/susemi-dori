// MSYS can turn a literal drive argument into a path list or expand /goal under Git.
// Never try to reconstruct the caller's intent or echo a potentially secret argument.
export const hasMsysCorruption = (argv: readonly string[]): boolean =>
  argv.some(arg => /\b[a-z];[a-z]:[\\/]|[\\/]program files[\\/]git(?:[\\/]|$)/i.test(arg));
