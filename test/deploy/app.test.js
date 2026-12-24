import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { readRelease, resolveApp } from "../../deploy/app.mjs";

const RESOLVE = fileURLToPath(new URL("../../deploy/resolve.mjs", import.meta.url));
const KIT = fileURLToPath(new URL("../../", import.meta.url));
const PLATFORM_DOCKERFILE = path.join(KIT, "image", "Dockerfile");
const OK = fileURLToPath(new URL("../fixtures/ok", import.meta.url));
const COMMIT = "c".repeat(40);
const DIGEST = `sha256:${"a".repeat(64)}`;

/** @type {string[]} */
const temps = [];
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));

async function appWith(appYaml, pkg) {
  const dir = await mkdtemp(path.join(tmpdir(), "app-kit-deploy-"));
  temps.push(dir);
  await writeFile(path.join(dir, "app.yaml"), appYaml);
  if (pkg) await writeFile(path.join(dir, "package.json"), JSON.stringify(pkg));
  return dir;
}

test("an app's names come from app.yaml and its DC's entry in dcs.json", async () => {
  const dir = await appWith("app: loan-desk\ndc: in\n");
  assert.deepEqual(await resolveApp(dir), {
    app: "loan-desk",
    dc: "in",
    url: "https://loan-desk.apps.in.8loop.org",
    provider: "projects/638625789407/locations/global/workloadIdentityPools/github-apps/providers/github",
    serviceAccount: "dep-loan-desk@apps-in-8loop.iam.gserviceaccount.com",
    registryHost: "asia-south1-docker.pkg.dev",
    image: "asia-south1-docker.pkg.dev/apps-in-8loop/apps-loan-desk/app",
    bucket: "8loop-apps-in-releases",
    imageSource: "platform",
    dockerfile: PLATFORM_DOCKERFILE,
  });
});

test("an app whose dc is us deploys to the US DC's project, region and domain", async () => {
  const app = await resolveApp(await appWith("app: loan-desk\ndc: us\n"));
  assert.equal(app.url, "https://loan-desk.apps.us.8loop.org");
  assert.equal(app.provider, "projects/186302939034/locations/global/workloadIdentityPools/github-apps/providers/github");
  assert.equal(app.serviceAccount, "dep-loan-desk@apps-us-8loop.iam.gserviceaccount.com");
  assert.equal(app.registryHost, "us-east4-docker.pkg.dev");
  assert.equal(app.image, "us-east4-docker.pkg.dev/apps-us-8loop/apps-loan-desk/app");
  assert.equal(app.bucket, "8loop-apps-us-releases");
});

test("the image is built from the platform's Dockerfile unless app.yaml says image: own", async () => {
  for (const [yaml, source] of [
    ["", "platform"],
    ["image: platform\n", "platform"],
    // app-kit check fails it before the build; until then it is not the app's own.
    ["image: Dockerfile\n", "platform"],
    ["image: own\n", "own"],
  ]) {
    const dir = await appWith(`app: loan-desk\ndc: in\n${yaml}`);
    const app = await resolveApp(dir);
    assert.equal(app.imageSource, source, yaml);
    assert.equal(app.dockerfile, source === "own" ? path.join(dir, "Dockerfile") : PLATFORM_DOCKERFILE, yaml);
  }
});

test("an app.yaml that names no app or no DC apps deploy to is refused", async () => {
  for (const [yaml, message] of [
    ["app: Loan\ndc: in\n", /app is not an app's registry name/],
    ["app: loan--desk\ndc: in\n", /app is not an app's registry name/],
    ['app: "loan-desk\\nprovider=x"\ndc: in\n', /app is not an app's registry name/],
    ["dc: in\n", /app is not an app's registry name/],
    ["app: loan-desk\ndc: eu\n", /dc is "eu"; the DCs apps deploy to are: in, us$/],
    ["app: loan-desk\ndc: toString\n", /dc is "toString"/],
    ["app: loan-desk\n", /dc is missing/],
    ["", /not a mapping/],
    ["app: [\n", /could not be read/],
  ]) {
    await assert.rejects(resolveApp(await appWith(yaml)), message, yaml);
  }
  await assert.rejects(resolveApp(tmpdir()), /app\.yaml could not be read/);
});

test("the release holds the digest, the commit, app.yaml's env and secrets, and the kit's version", async () => {
  assert.deepEqual(await readRelease(OK, { digest: DIGEST, commit: COMMIT }), {
    digest: DIGEST,
    env: { FEATURE_REPORTS: "on" },
    secrets: ["EIGHTLOOP_API_KEY"],
    kit_version: "1.0.0",
    commit: COMMIT,
  });
  const bare = await appWith("app: loan-desk\ndc: in\n", { dependencies: { "@8loop/app-kit": "github:8loop-ai-employees/app-kit#v1.2.3" } });
  assert.deepEqual(await readRelease(bare, { digest: DIGEST, commit: COMMIT }), { digest: DIGEST, env: {}, secrets: [], kit_version: "1.2.3", commit: COMMIT });
  const branch = await appWith("app: loan-desk\ndc: in\n", { dependencies: { "@8loop/app-kit": "github:8loop-ai-employees/app-kit#main" } });
  await assert.rejects(readRelease(branch, { digest: DIGEST, commit: COMMIT }), /by a release tag/);
});

test("resolve.mjs writes the step's outputs, and fails with one annotation", async () => {
  const dir = await appWith("app: loan-desk\ndc: in\n");
  const output = path.join(dir, "output");
  // From the workspace, as deploy.yml runs it, with the app's checkout and the kit's side by side.
  const ok = spawnSync(process.execPath, [RESOLVE, dir], { cwd: path.dirname(KIT), encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual((await readFile(output, "utf8")).trimEnd().split("\n"), [
    "app=loan-desk",
    "provider=projects/638625789407/locations/global/workloadIdentityPools/github-apps/providers/github",
    "service_account=dep-loan-desk@apps-in-8loop.iam.gserviceaccount.com",
    "registry_host=asia-south1-docker.pkg.dev",
    "image=asia-south1-docker.pkg.dev/apps-in-8loop/apps-loan-desk/app",
    `dockerfile=${path.join(path.basename(KIT), "image", "Dockerfile")}`,
  ]);
  assert.match(ok.stdout, /built with the platform's Dockerfile/);
  await writeFile(path.join(dir, "app.yaml"), "app: loan-desk\ndc: in\nimage: own\n");
  await rm(output);
  const own = spawnSync(process.execPath, [RESOLVE, "."], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
  assert.equal(own.status, 0, own.stdout + own.stderr);
  assert.ok((await readFile(output, "utf8")).includes("\ndockerfile=Dockerfile\n"));
  assert.match(own.stdout, /built with its own Dockerfile/);
  const bad = spawnSync(process.execPath, [RESOLVE, await appWith("app: loan-desk\ndc: eu\n")], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::app\.yaml's dc is "eu"/);
});

test("dockerfile.mjs prints the Dockerfile an app's CI builds, the one its deploy builds", async () => {
  const DOCKERFILE = fileURLToPath(new URL("../../deploy/dockerfile.mjs", import.meta.url));
  const dir = await appWith("app: loan-desk\ndc: eu\n");
  const run = () => spawnSync(process.execPath, [DOCKERFILE, "."], { cwd: dir, encoding: "utf8" });
  // From the app's directory, as its CI runs it; a DC the deploy refuses is no matter here.
  const platform = run();
  assert.equal(platform.status, 0, platform.stdout + platform.stderr);
  // The child's cwd is the temp dir's real path (macOS links /var to /private/var), so both sides
  // are compared as real paths.
  assert.equal(await realpath(path.resolve(dir, platform.stdout.trim())), await realpath(PLATFORM_DOCKERFILE));
  await writeFile(path.join(dir, "app.yaml"), "app: loan-desk\ndc: eu\nimage: own\n");
  assert.equal(run().stdout, "Dockerfile\n");
  await writeFile(path.join(dir, "app.yaml"), "[\n");
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::app\.yaml could not be read/);
});
