/** Store only a digest and opaque key, never question text or source materials. */
export async function withInvestigationKey<T>(
  actor: string,
  incident: string,
  input: unknown,
  submit: (key: string) => Promise<T>,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = sessionStorage,
): Promise<T> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(input)),
  );
  const hash = Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const name = `team-investigation:${actor}:${incident}:${hash}`;
  const key = storage.getItem(name) ?? crypto.randomUUID();
  storage.setItem(name, key);
  const result = await submit(key);
  storage.removeItem(name);
  return result;
}
