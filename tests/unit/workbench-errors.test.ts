import { test, expect } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import {
  WorkbenchError,
  classifyError,
} from "../../packages/investigation/src/web/errors";
import { jsonReader } from "../../packages/investigation/src/web/context";
import { ExperienceConflict } from "../../packages/investigation/src/memory/version";

const request = (text: string) =>
  Readable.from([Buffer.from(text)]) as unknown as IncomingMessage;

test("client and domain errors keep 4xx; programming and database faults become internal 500", () => {
  expect(classifyError(new WorkbenchError(404, "x"))).toEqual({
    status: 404,
    internal: false,
  });
  expect(classifyError(new ExperienceConflict())).toEqual({
    status: 409,
    internal: false,
  });
  expect(classifyError(new Error("请检查范围"))).toEqual({
    status: 400,
    internal: false,
  });
  expect(classifyError(new TypeError("x is undefined")).status).toBe(500);
  const db = Object.assign(new Error("relation missing"), {
    severity: "ERROR",
    code: "42P01",
  });
  expect(classifyError(db)).toEqual({ status: 500, internal: true });
  expect(classifyError("thrown string").internal).toBe(true);
});

test("JSON body reader rejects malformed and non-object payloads and parses once", async () => {
  await expect(jsonReader(request("{bad"))()).rejects.toBeInstanceOf(
    WorkbenchError,
  );
  await expect(jsonReader(request("[1]"))()).rejects.toMatchObject({
    status: 400,
  });
  const read = jsonReader(request('{"a":1}'));
  expect(await read()).toEqual({ a: 1 });
  expect(await read()).toEqual({ a: 1 });
});
