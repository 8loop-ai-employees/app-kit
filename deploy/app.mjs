// What deploy.yml knows about the app it deploys, from the app's checkout and the kit's dcs.json.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { PLATFORM_DOCKERFILE, SCHEMA_PATH, imageSource, kitVersion } from "../src/cli/check.js";

const DCS_PATH = fileURLToPath(new URL("../dcs.json", import.meta.url));

/**
 * @typedef {{ project: string, project_number: string, region: string }} Dc
 * @typedef {object} App
 * @property {string} app
 * @property {string} dc
 * @property {string} url
 * @property {string} provider the Workload Identity provider the sign-in names
 * @property {string} serviceAccount
 * @property {string} registryHost
 * @property {string} image the image's name in the registry, with no tag
 * @property {string} bucket the bucket the release is handed to the deployer in
 * @property {"platform" | "own"} imageSource
 * @property {string} dockerfile the Dockerfile the image is built from: the app's own, or the platform's
 */

/** @param {string} dir @returns {Promise<Record<string, any>>} */
async function readAppYaml(dir) {
  let value;
  try {
    value = parse(await readFile(path.join(dir, "app.yaml"), "utf8"));
  } catch (err) {
    throw new Error(`app.yaml could not be read: ${/** @type {Error} */ (err).message.split("\n")[0]}`);
  }
  if (typeof value !== "object" || value === null) throw new Error("app.yaml is not a mapping; it names the app and its DC");
  return value;
}

/**
 * @param {string} dir the app's checkout
 * @param {Record<string, Dc>} [dcs]
 * @returns {Promise<App>}
 */
export async function resolveApp(dir, dcs) {
  const appYaml = await readAppYaml(dir);
  const { app, dc } = appYaml;
  const known = dcs ?? JSON.parse(await readFile(DCS_PATH, "utf8"));
  // Both go into names the next steps sign in with and push to, before app-kit check has run.
  const name = JSON.parse(await readFile(SCHEMA_PATH, "utf8")).properties.app;
  if (typeof app !== "string" || !new RegExp(name.pattern).test(app) || new RegExp(name.not.pattern).test(app)) {
    throw new Error("app.yaml's app is not an app's registry name; npx app-kit check says what it must be");
  }
  if (typeof dc !== "string" || !Object.hasOwn(known, dc)) {
    throw new Error(`app.yaml's dc is ${JSON.stringify(dc) ?? "missing"}; the DCs apps deploy to are: ${Object.keys(known).join(", ")}`);
  }
  const { project, project_number, region } = known[dc];
  const registryHost = `${region}-docker.pkg.dev`;
  return {
    app,
    dc,
    url: `https://${app}.apps.${dc}.8loop.org`,
    provider: `projects/${project_number}/locations/global/workloadIdentityPools/github-apps/providers/github`,
    serviceAccount: `dep-${app}@${project}.iam.gserviceaccount.com`,
    registryHost,
    image: `${registryHost}/${project}/apps-${app}/app`,
    bucket: `8loop-apps-${dc}-releases`,
    imageSource: imageSource(appYaml),
    dockerfile: dockerfileFor(dir, appYaml),
  };
}

/**
 * @param {string} dir the app's checkout
 * @param {Record<string, any>} appYaml
 */
function dockerfileFor(dir, appYaml) {
  return imageSource(appYaml) === "own" ? path.join(dir, "Dockerfile") : PLATFORM_DOCKERFILE;
}

/**
 * The Dockerfile the app at `dir` is built with, from its app.yaml alone.
 * @param {string} dir
 */
export async function resolveDockerfile(dir) {
  return dockerfileFor(dir, await readAppYaml(dir));
}

/**
 * The release the deployer rolls out, from a checkout app-kit check has passed.
 * @param {string} dir
 * @param {{ digest: string, commit: string }} built
 */
export async function readRelease(dir, { digest, commit }) {
  const { env = {}, secrets = [] } = await readAppYaml(dir);
  const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  const version = kitVersion(pkg);
  if (!version) throw new Error("package.json does not depend on @8loop/app-kit by a release tag");
  return { digest, env, secrets, kit_version: version, commit };
}
