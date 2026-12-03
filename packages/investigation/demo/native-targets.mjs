/** Bounded scripted-provider demonstration, not an autonomous reasoning policy. */
export function nativeTargetStep(input, messages) {
  const values = [];
  const result = (id) => {
    const message = messages.find(
      (m) => m.role === "tool" && m.toolCallId === id,
    );
    if (!message) return undefined;
    if (message.isError) return { error: true };
    try {
      return JSON.parse(
        message.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
    } catch {
      return { error: true };
    }
  };
  const call = (name, args, id) => ({
    call: { name, args, id },
    collected: values,
  });
  const failed = () => ({ failed: true, collected: values });
  if (!input.sourceIds?.length) return { collected: values };
  const targets = result("demo-target-list");
  if (!targets) return call("source_list", {}, "demo-target-list");
  if (targets.error || !Array.isArray(targets)) return failed();
  const repository = targets.find((s) => s.kind === "repository");
  const web = targets.find((s) => s.kind === "web");
  if (repository) {
    const inspected = result("demo-repository-inspect");
    if (!inspected)
      return call(
        "source_inspect",
        { sourceId: repository.id },
        "demo-repository-inspect",
      );
    if (inspected.error) return failed();
    const listing = result("demo-repository-list");
    if (!listing)
      return call(
        "source_collect",
        {
          sourceId: repository.id,
          request: { kind: "repository", action: "list" },
        },
        "demo-repository-list",
      );
    if (listing.error) return failed();
    values.push(listing);
    const path = listing.metadata?.details?.codeFiles?.[0];
    if (typeof path === "string") {
      const file = result("demo-repository-read");
      if (!file)
        return call(
          "source_collect",
          {
            sourceId: repository.id,
            request: {
              kind: "repository",
              action: "read",
              path,
              startLine: 1,
              endLine: 40,
            },
          },
          "demo-repository-read",
        );
      if (file.error) return failed();
      values.push(file);
    }
  }
  if (web) {
    // The repository check already demonstrates inspection; do not spend a second
    // HTTP check when a direct bounded GET is enough for this scripted example.
    if (!repository) {
      const inspected = result("demo-web-inspect");
      if (!inspected)
        return call("source_inspect", { sourceId: web.id }, "demo-web-inspect");
      if (inspected.error) return failed();
    }
    const page = result("demo-web-read");
    if (!page)
      return call(
        "source_collect",
        { sourceId: web.id, request: { kind: "web" } },
        "demo-web-read",
      );
    if (page.error) return failed();
    values.push(page);
  }
  const excerpt =
    values.find((v) => v.kind === "code") ??
    values.find((v) => v.metadata?.sourceKind === "web");
  let read;
  if (excerpt) {
    read = result("demo-target-excerpt");
    if (!read) return call("material_read", excerpt.ref, "demo-target-excerpt");
    if (read.error) return failed();
  }
  return { collected: values, read };
}
