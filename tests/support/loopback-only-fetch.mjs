// Child-process fixture guard: no test request may leave loopback, even if profile loading regresses.
const transport = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "127.0.0.1")
    throw Error("Fixture blocked non-loopback fetch");
  return transport(input, init);
};
