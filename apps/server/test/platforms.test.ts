import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import {
  PLATFORM_HEADER,
  PLUGINS_HEADER,
  parseManifest,
  writePluginArchive,
  type HandshakeResponse,
} from "@noctis/plugin-core";

import { startTestServer, statusOf, type TestServer } from "./helpers";

let server: TestServer;

const call = (path: string, headers: Record<string, string> = {}) =>
  server.fetch(
    new Request(`http://noctis.test${path}`, { headers: { [PLUGINS_HEADER]: "", ...headers } }),
  );

beforeAll(async () => {
  server = await startTestServer({}, async dataDir => {
    const dir = nodePath.join(dataDir, "plugins");
    await mkdir(dir, { recursive: true });
    // A required client half that only runs in the Android app.
    await writeFile(
      nodePath.join(dir, "phone-only.noctis"),
      writePluginArchive({
        manifest: parseManifest({
          name: "Phone only",
          type: "unrestricted",
          side: "both",
          version: "1.0.0",
          platforms: ["android"],
        }),
        server: "export default () => {}",
        client: "export {}",
      }),
    );
  });
});

afterAll(() => server.close());

describe("platforms", () => {
  test("the handshake says which platforms a client half runs on", async () => {
    const response = await call("/api/noctis/v1/handshake");
    const body = (await response.json()) as HandshakeResponse;
    expect(body.plugins[0].platforms).toEqual(["android"]);
  });

  test("a plugin isn't required of clients it can't run on", async () => {
    const response = await call("/api/noctis/v1/handshake", { [PLATFORM_HEADER]: "web" });
    const web = (await response.json()) as HandshakeResponse;
    expect(web.result.ok).toBe(true);
    expect(web.result.unsupported?.map(item => item.id)).toEqual(["phone-only"]);
    expect(await statusOf(call("/api/noctis/v1/me", { [PLATFORM_HEADER]: "web" }))).not.toBe(428);
  });

  test("the platform it runs on (or an unknown one) still needs it", async () => {
    expect(await statusOf(call("/api/noctis/v1/me", { [PLATFORM_HEADER]: "android" }))).toBe(428);
    expect(await statusOf(call("/api/noctis/v1/me"))).toBe(428);
  });
});
