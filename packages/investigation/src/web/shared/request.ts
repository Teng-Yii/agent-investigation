/**
 * JSON client for a same-origin workbench API. GET when no body is given;
 * writes carry the CSRF token. Raw bodies (file uploads) are sent unencoded.
 */
export function createJsonClient(base: string) {
  let csrf = "";
  async function request<T>(
    path: string,
    body?: unknown,
    raw = false,
  ): Promise<T> {
    const write = body !== undefined;
    const response = await fetch(base + path, {
      method: write ? "POST" : "GET",
      headers: write
        ? {
            "x-csrf-token": csrf,
            ...(raw ? {} : { "content-type": "application/json" }),
          }
        : {},
      body: !write
        ? undefined
        : raw
          ? (body as BodyInit)
          : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(result.error ?? "请求失败"), {
        renewPersonalSession:
          response.headers.get("x-personal-session") === "renew",
      });
    return result as T;
  }
  return {
    request,
    setCsrf(value: string) {
      csrf = value;
    },
  };
}
