import { describe, expect, it } from "vitest";
import { baseImageMb, estimateEnv, loadSpec } from "../src/index.js";
import { memFs, ROOT } from "./helpers.js";

const MB = 1024 * 1024;

async function estimate(compose: string, files: Record<string, string>, sizes: Record<string, number>) {
  const fs = memFs({ [`${ROOT}/compose.env.yaml`]: compose, ...Object.fromEntries(Object.entries(files).map(([p, t]) => [`${ROOT}/${p}`, t])) });
  const spec = await loadSpec({ repoRoot: ROOT }, fs);
  return estimateEnv(spec, fs, Object.entries(sizes).map(([path, mb]) => ({ path, bytes: mb * MB })));
}

/** A pnpm workspace: a links b, and their dependencies x (which pulls w) and y; c alone uses z. */
const LOCK = `lockfileVersion: '9.0'
importers:
  .: {}
  a:
    dependencies:
      x: { specifier: ^1, version: 1.0.0 }
      b: { specifier: workspace:*, version: link:../b }
  b:
    devDependencies:
      y: { specifier: ^1, version: 1.0.0 }
  c:
    dependencies:
      z: { specifier: ^1, version: 1.0.0 }
snapshots:
  x@1.0.0:
    dependencies: { w: 2.0.0 }
  w@2.0.0: {}
  y@1.0.0: {}
  z@1.0.0: {}
`;
const WORKSPACE = { "pnpm-lock.yaml": LOCK, "package.json": "{}", "a/package.json": '{"name":"@x/a"}', "b/package.json": '{"name":"@x/b"}', "c/package.json": '{"name":"@x/c"}' };

const SPEC = (services: string) => `services:\n${services}\nx-env:\n  version: 1\n  project: demo\n`;

describe("baseImageMb", () => {
  it("reads the variant from the tag", () => {
    expect(baseImageMb("node:24-bookworm-slim")).toBe(330);
    expect(baseImageMb("node:24-alpine")).toBe(160);
    expect(baseImageMb("node:24")).toBe(1100);
    expect(baseImageMb("docker.io/library/postgres:16-alpine")).toBe(300);
  });
  it("counts an image it doesn't know as 300 MB", () => {
    expect(baseImageMb("ghcr.io/acme/thing:1")).toBe(300);
  });
});

describe("estimateEnv", () => {
  it("adds the base, the copied context files less .dockerignore, and the installs", async () => {
    const dockerfile = [
      "FROM node:24-bookworm-slim",
      "RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\",
      "    git jq && rm -rf /var/lib/apt/lists/*",
      "RUN npm install -g some-cli@1",
      "COPY package.json pnpm-lock.yaml ./",
      "RUN pnpm install --frozen-lockfile",
      "COPY src ./src",
      "RUN pip install --break-system-packages cfn-lint==1.61.0",
    ].join("\n");
    const e = await estimate(SPEC("  app:\n    build: { context: . }"), { ...WORKSPACE, Dockerfile: dockerfile, ".dockerignore": "**/node_modules\nsrc/big\n" },
      { "package.json": 0, "pnpm-lock.yaml": 0, "src/a.ts": 3, "src/big/blob": 500, "src/node_modules/x": 400, Dockerfile: 0 });
    // 330 base + 2 × 50 apt + 250 global npm + 4 packages × 1.2 + 3 src + 40 pip.
    expect(e.services.app).toEqual({ imageMb: 728, buildMb: 728, built: true });
  });

  it("counts a filtered workspace install's closure, linked packages included, and each browser playwright installs", async () => {
    const dockerfile = "FROM node:24-bookworm-slim\nCOPY pnpm-lock.yaml ./\nRUN pnpm install --frozen-lockfile --filter \"@x/a...\"\nRUN pnpm --filter @x/a exec playwright install --with-deps chromium\n";
    const e = await estimate(SPEC("  app:\n    build: { context: . }"), { ...WORKSPACE, Dockerfile: dockerfile }, { "pnpm-lock.yaml": 0 });
    // x, w and b's y: 3 packages × 1.2, then chromium and its system libraries.
    expect(e.services.app!.imageMb).toBe(Math.round(330 + 3.6 + 600 + 350));
  });

  it("builds the final stage on an earlier one's estimate and skips what it copies from it", async () => {
    const dockerfile = "FROM golang:1.23 AS build\nCOPY . .\nFROM alpine:3.20\nCOPY --from=build /out/app /app\n";
    const e = await estimate(SPEC("  app:\n    build: { context: . }"), { Dockerfile: dockerfile }, { "main.go": 50 });
    expect(e.services.app!.imageMb).toBe(10);
  });

  it("stops at the build target", async () => {
    const dockerfile = "FROM node:24-slim AS dev\nCOPY . .\nFROM alpine AS prod\n";
    const e = await estimate(SPEC("  app:\n    build: { context: ., target: dev }"), { Dockerfile: dockerfile }, { "a.js": 10 });
    expect(e.services.app!.imageMb).toBe(340);
  });

  it("works the need out from the services, built and pulled, and their named volumes", async () => {
    const e = await estimate(
      SPEC("  app:\n    build: { context: ., dockerfile: app.Dockerfile }\n  db:\n    image: postgres:16-alpine\n    volumes: [pgdata:/var/lib/postgresql/data, ./init:/init]"),
      { "app.Dockerfile": "FROM node:24-bookworm-slim\n" }, {});
    expect(e.services).toEqual({ app: { imageMb: 330, buildMb: 330, built: true }, db: { imageMb: 300, built: false } });
    // Memory 1.0 + 0.2 built + 0.15 postgres + 1.0 room; disk 6 + 630/1024 × 1.5 + 2. The build: disk 10 + 2 × 330/1024,
    // memory 2 + 330/1024.
    expect(e.need).toEqual({ memoryGb: 2.4, diskGb: 9, builds: { app: { memoryGb: 2.4, diskGb: 10.7 } } });
  });

  it("gives memory by what services run, not by how big their images are", async () => {
    const big = await estimate(SPEC("  app:\n    build: { context: . }"), { Dockerfile: "FROM node:24\nCOPY . .\n" }, { blob: 3000 });
    const small = await estimate(SPEC("  app:\n    build: { context: . }"), { Dockerfile: "FROM alpine\n" }, {});
    expect(big.need.memoryGb).toBe(small.need.memoryGb);
    const graph = await estimate(SPEC("  graph:\n    image: neo4j:5.26-community\n  cache:\n    image: ghcr.io/acme/cache:1"), {}, {});
    // 1.0 + neo4j 1.0 + any other pulled image 0.1 + 1.0 room.
    expect(graph.need.memoryGb).toBe(3.1);
  });

  it("sizes a multi-stage build's disk by every stage it writes, and its memory by the final image", async () => {
    const dockerfile = "FROM node:24 AS build\nCOPY . .\nFROM node:24-alpine\nCOPY --from=build /out /app\n";
    const e = await estimate(SPEC("  app:\n    build: { context: . }"), { Dockerfile: dockerfile }, { "src.ts": 924 });
    // Stages: node 1100 + 924 copied, then node alpine 160: 2184 MB written; the final image is 160 MB.
    expect(e.services.app).toEqual({ imageMb: 160, buildMb: 2184, built: true });
    expect(e.need.builds).toEqual({ app: { memoryGb: 2.2, diskGb: 14.3 } });
  });

  it("leaves out a service whose profile isn't active", async () => {
    const e = await estimate(SPEC("  app:\n    image: redis:7-alpine\n  tools:\n    image: busybox\n    profiles: [debug]"), {}, {});
    expect(Object.keys(e.services)).toEqual(["app"]);
  });
});
