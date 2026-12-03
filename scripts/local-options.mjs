/** Explicit loopback port overrides; never import infrastructure settings from dotenv. */
export function localPorts(args, persistent, real, e2e, lab = false) {
  const value = (flag, fallback) => {
    const hits = args.flatMap((arg, index) => (arg === flag ? [index] : []));
    if (!hits.length) return fallback;
    const raw = args[hits[0] + 1];
    if (
      hits.length !== 1 ||
      !/^\d+$/.test(raw ?? "") ||
      Number(raw) < 1 ||
      Number(raw) > 65535
    )
      throw Error(`Invalid ${flag}: expected one port from 1 to 65535`);
    return Number(raw);
  };
  return {
    dbPort: value("--db-port", persistent ? 55440 : 55439),
    port: value("--port", real ? 4324 : e2e ? 4322 : lab ? 4325 : 4321),
  };
}

/** Team real mode may reuse an existing local team identity/database without copying credentials. */
export function teamDatabase(args, team, real, e2e) {
  const indexes = args.flatMap((arg, i) =>
    arg === "--team-database" ? [i] : [],
  );
  if (!indexes.length) return undefined;
  const value = args[indexes[0] + 1];
  if (
    indexes.length !== 1 ||
    !team ||
    !real ||
    e2e ||
    !["investigation_local", "investigation_real"].includes(value)
  )
    throw Error("Invalid explicit team persistent database");
  return value;
}
