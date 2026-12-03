/** Suggested display name only. Repository configuration is validated separately. */
export function repositoryName(repository: string) {
  const location = repository.trim();
  try {
    const remote = /^https?:\/\//i.test(location);
    const path = remote ? new URL(location).pathname : location;
    const last = path.split("/").filter(Boolean).at(-1) ?? "";
    const name = (remote ? decodeURIComponent(last) : last)
      .replace(/\.git$/i, "")
      .trim();
    return /[\p{Cc}\u2028\u2029]/u.test(name) ? "" : name.slice(0, 120);
  } catch {
    return "";
  }
}
