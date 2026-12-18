/**
 * `app-kit check [dir]`: the platform's standard for an app repo, checked before it is built.
 *
 * It reads files and nothing else. It never installs the app's dependencies and never imports or
 * runs the app's code, since deploy.yml runs it on the runner, outside the build container that
 * builder code is confined to.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { LineCounter, parseDocument } from "yaml";
import { compareVersions, parseVersion, rangeIsMajor } from "./semver.js";

const KIT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const SCHEMA_PATH = path.join(KIT_ROOT, "schema", "app.schema.json");
export const MIN_VERSION_PATH = path.join(KIT_ROOT, "MIN_VERSION");

/** The rules, by the name each failure carries. */
export const RULES = /** @type {const} */ ({
  APP_YAML: "app-yaml",
  RESERVED_ENV: "reserved-env",
  SCRIPTS: "package-scripts",
  ENGINES: "engines-node",
  KIT_VERSION: "kit-version",
  DOCKERFILE: "no-dockerfile",
  CRON: "no-cron-library",
  SET_INTERVAL: "no-server-setinterval",
  LOGIN: "no-auth-login",
  COOKIE: "no-cookie",
  CREATE_APP: "create-app",
  FILE_SIZE: "file-size",
  SYNTHETIC: "synthetic-data",
});

export const MAX_FILE_BYTES = 1024 * 1024;
const NODE_MAJOR = 22;
const KIT_PACKAGE = "@8loop/app-kit";
const KIT_SPEC = /^(?:github:)?8loop-ai-employees\/app-kit#(v\d+\.\d+\.\d+)$/;
const SERVER_ENTRY = "server/index.mjs";
const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist"]);
const CODE_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte"]);
const HTML_EXT = new Set([".html", ".htm"]);
const DATA_EXT = new Set([".csv", ".json", ".sql"]);
const DATA_DIRS = new Set(["fixtures", "data"]);
const CRON_LIBRARIES = ["node-cron", "cron", "node-schedule"];

/**
 * @typedef {{ rule: string, file: string, line?: number, message: string }} Failure
 * @typedef {{ rel: string, abs: string, size: number }} RepoFile
 */

/**
 * Checks the app repo at `dir`.
 * @param {string} dir
 * @param {{ minVersion?: string }} [options] minVersion defaults to the kit's MIN_VERSION file.
 * @returns {Promise<Failure[]>}
 */
export async function check(dir, options = {}) {
  const root = path.resolve(dir);
  /** @type {Failure[]} */
  const failures = [];
  const fail = (rule, file, message, line) => failures.push(line ? { rule, file, line, message } : { rule, file, message });

  const files = await walk(root);
  const byPath = new Map(files.map((f) => [f.rel, f]));

  const appYaml = await checkAppYaml(root, byPath, fail);
  await checkPackageJson(root, byPath, fail, options.minVersion ?? (await readMinVersion()));

  for (const f of files) {
    const base = path.posix.basename(f.rel);
    if (/^(dockerfile|containerfile)(\..+)?$/i.test(base) || /\.(dockerfile|containerfile)$/i.test(base)) {
      fail(RULES.DOCKERFILE, f.rel, "an app repo has no Dockerfile; the platform builds every app with one recipe");
    }
    if (f.size > MAX_FILE_BYTES) {
      fail(RULES.FILE_SIZE, f.rel, `the file is ${f.size} bytes, over the 1 MB (${MAX_FILE_BYTES} bytes) limit`);
    }
    const dirs = f.rel.split("/").slice(0, -1);
    const isData = DATA_EXT.has(path.posix.extname(base).toLowerCase()) && dirs.some((d) => DATA_DIRS.has(d));
    if (isData && appYaml.synthetic && !appYaml.synthetic.has(f.rel)) {
      fail(
        RULES.SYNTHETIC,
        f.rel,
        "a data file under fixtures/ or data/ that app.yaml's synthetic does not list; list it there only if it holds no real data",
      );
    }
  }

  for (const f of files) {
    const ext = path.posix.extname(f.rel).toLowerCase();
    if (f.size > MAX_FILE_BYTES || !(CODE_EXT.has(ext) || HTML_EXT.has(ext))) continue;
    const raw = await readFile(f.abs, "utf8");
    const text = HTML_EXT.has(ext) ? stripHtmlComments(raw) : stripJsComments(raw);
    scanSource(f.rel, text, fail);
  }

  await checkServerEntry(byPath, fail);

  return failures.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule));
}

/** @param {Failure} f */
export function formatFailure(f) {
  return `${f.file}${f.line ? `:${f.line}` : ""}: ${f.rule}: ${f.message}`;
}

/**
 * The CLI: one line per failure on stderr and exit 1, or one OK line on stdout and exit 0.
 * @param {string[]} args
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, minVersion?: string }} [io]
 *   minVersion defaults to the kit's MIN_VERSION file.
 * @returns {Promise<number>}
 */
export async function runCheck(args, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const dir = args[0] ?? ".";
  const failures = await check(dir, { minVersion: io.minVersion });
  if (failures.length) {
    for (const f of failures) stderr.write(`${formatFailure(f)}\n`);
    stderr.write(`app-kit check: ${failures.length} failure${failures.length === 1 ? "" : "s"}\n`);
    return 1;
  }
  stdout.write(`app-kit check: OK, ${path.resolve(dir)} meets the app standard\n`);
  return 0;
}

export async function readMinVersion() {
  return (await readFile(MIN_VERSION_PATH, "utf8")).trim();
}

/**
 * Every regular file under root, skipping dependency, VCS and build output directories. Links are
 * not followed, so nothing outside the repo is read.
 * @param {string} root
 * @returns {Promise<RepoFile[]>}
 */
async function walk(root) {
  /** @type {RepoFile[]} */
  const out = [];
  const visit = async (abs, rel) => {
    const entries = await readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) await visit(childAbs, childRel);
      } else if (e.isFile()) {
        out.push({ rel: childRel, abs: childAbs, size: (await lstat(childAbs)).size });
      }
    }
  };
  await visit(root, "");
  return out;
}

/** @type {Promise<{ validate: import("ajv").ValidateFunction, reserved: import("ajv").ValidateFunction }> | undefined} */
let validators;

function loadValidators() {
  validators ??= (async () => {
    const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const validate = ajv.compile(schema);
    const reserved = ajv.getSchema(`${schema.$id}#/$defs/reservedName`);
    if (!reserved) throw new Error("the vendored app.schema.json has no $defs/reservedName");
    return { validate, reserved };
  })();
  return validators;
}

/**
 * app.yaml parses and validates. A reserved name is reported by its own rule, so it is taken out
 * before the schema sees the file.
 * @returns {Promise<{ synthetic: Set<string> | null }>} null when app.yaml is missing or does not
 *   parse: which files it lists is then unknown, and its own failure already stops the deploy.
 */
async function checkAppYaml(root, byPath, fail) {
  const file = "app.yaml";
  const unknown = { synthetic: null };
  if (!byPath.has(file)) {
    fail(RULES.APP_YAML, file, "app.yaml is missing; it names the app and its DC");
    return unknown;
  }
  // Its size is already a failure of its own; it is not read.
  if (byPath.get(file).size > MAX_FILE_BYTES) return unknown;
  const lineCounter = new LineCounter();
  const doc = parseDocument(await readFile(path.join(root, file), "utf8"), { lineCounter });
  if (doc.errors.length) {
    for (const e of doc.errors) fail(RULES.APP_YAML, file, `does not parse: ${e.message.split("\n")[0]}`, e.linePos?.[0]?.line);
    return unknown;
  }
  const value = doc.toJS();
  const { validate, reserved } = await loadValidators();
  const lineOf = (keys) => {
    const node = doc.getIn(keys, true);
    const range = node && typeof node === "object" && "range" in node ? node.range : undefined;
    return range ? lineCounter.linePos(range[0]).line : undefined;
  };

  const copy = isPlainObject(value) ? { ...value } : value;
  if (isPlainObject(copy)) {
    if (isPlainObject(copy.env)) {
      copy.env = { ...copy.env };
      for (const name of Object.keys(copy.env)) {
        if (typeof name === "string" && reserved(name)) {
          fail(RULES.RESERVED_ENV, file, `env declares ${name}, a name the platform sets`, lineOfKey(doc, lineCounter, ["env"], name));
          delete copy.env[name];
        }
      }
    }
    if (Array.isArray(copy.secrets)) {
      copy.secrets = copy.secrets.filter((name, i) => {
        if (typeof name === "string" && reserved(name)) {
          fail(RULES.RESERVED_ENV, file, `secrets names ${name}, a name the platform sets`, lineOf(["secrets", i]));
          return false;
        }
        return true;
      });
    }
  }

  if (!validate(copy)) {
    for (const e of validate.errors ?? []) {
      const at = e.instancePath || "(top level)";
      const extra = e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : "";
      const keys = e.instancePath.split("/").slice(1).map((k) => (/^\d+$/.test(k) ? Number(k) : k.replace(/~1/g, "/").replace(/~0/g, "~")));
      const line = e.params?.additionalProperty ? lineOfKey(doc, lineCounter, keys, e.params.additionalProperty) : lineOf(keys);
      fail(RULES.APP_YAML, file, `does not validate against app.schema.json: ${at} ${e.message}${extra}`, line);
    }
  }

  const synthetic = isPlainObject(value) && Array.isArray(value.synthetic) ? value.synthetic.filter((s) => typeof s === "string") : [];
  return { synthetic: new Set(synthetic) };
}

function lineOfKey(doc, lineCounter, mapPath, key) {
  const map = doc.getIn(mapPath, true);
  const pair = map?.items?.find((p) => p.key?.value === key);
  const range = pair?.key?.range;
  return range ? lineCounter.linePos(range[0]).line : undefined;
}

async function checkPackageJson(root, byPath, fail, minVersion) {
  const file = "package.json";
  if (!byPath.has(file)) {
    fail(RULES.SCRIPTS, file, "package.json is missing; it needs the build and start scripts");
    fail(RULES.ENGINES, file, `package.json is missing; it needs engines.node for Node ${NODE_MAJOR}`);
    fail(RULES.KIT_VERSION, file, `package.json is missing; it needs ${KIT_PACKAGE} at v${minVersion} or later`);
    return;
  }
  if (byPath.get(file).size > MAX_FILE_BYTES) return;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(path.join(root, file), "utf8"));
  } catch (err) {
    fail(RULES.SCRIPTS, file, `does not parse as JSON: ${/** @type {Error} */ (err).message}`);
    return;
  }
  const scripts = isPlainObject(pkg.scripts) ? pkg.scripts : {};
  for (const name of ["build", "start"]) {
    if (typeof scripts[name] !== "string" || !scripts[name].trim()) {
      fail(RULES.SCRIPTS, file, `scripts.${name} is missing; the platform's build runs npm run build and the image starts the server`);
    }
  }

  const engine = isPlainObject(pkg.engines) ? pkg.engines.node : undefined;
  if (typeof engine !== "string") {
    fail(RULES.ENGINES, file, `engines.node is missing; it must admit Node ${NODE_MAJOR} only, as ">=${NODE_MAJOR} <${NODE_MAJOR + 1}"`);
  } else if (!rangeIsMajor(engine, NODE_MAJOR)) {
    fail(RULES.ENGINES, file, `engines.node is "${engine}"; it must admit Node ${NODE_MAJOR} only, as ">=${NODE_MAJOR} <${NODE_MAJOR + 1}"`);
  }

  const deps = isPlainObject(pkg.dependencies) ? pkg.dependencies : {};
  const spec = deps[KIT_PACKAGE];
  const min = parseVersion(minVersion);
  if (!min) throw new Error(`the kit's MIN_VERSION "${minVersion}" is not X.Y.Z`);
  const want = `"${KIT_PACKAGE}": "github:8loop-ai-employees/app-kit#v${minVersion}"`;
  if (typeof spec !== "string") {
    fail(RULES.KIT_VERSION, file, `dependencies has no ${KIT_PACKAGE}; depend on it by tag, at least ${want}`);
  } else {
    const m = KIT_SPEC.exec(spec.trim());
    const version = m && parseVersion(m[1]);
    if (!version) {
      fail(RULES.KIT_VERSION, file, `${KIT_PACKAGE} is "${spec}", not a release tag; depend on it as ${want} or later`);
    } else if (compareVersions(version, min) < 0) {
      fail(RULES.KIT_VERSION, file, `${KIT_PACKAGE} is ${m[1]}, below the platform's minimum v${minVersion}; bump it to ${want} or later`);
    }
  }

  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const list = isPlainObject(pkg[field]) ? pkg[field] : {};
    for (const lib of CRON_LIBRARIES) {
      if (lib in list) {
        fail(RULES.CRON, file, `${field} has ${lib}; schedule work with the kit's jobs.schedule(), which the platform tick drives`);
      }
    }
  }
}

/** One pattern per way a cookie gets set. */
const COOKIE_PATTERNS = [
  /set-cookie/i,
  /\.\s*(?:cookie|clearCookie)\s*\(/,
  /\.\s*cookies\s*\.\s*set\s*\(/,
  /\bdocument\s*\.\s*cookie\s*=(?!=)/,
  /\bcookieStore\s*\.\s*set\s*\(/,
  /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:express-session|cookie-session)["']/,
];

const CRON_IMPORT = new RegExp(
  `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*)["'](${CRON_LIBRARIES.join("|")})(?:/[^"']*)?["']`,
);

const CREATE_SERVER = /(?<![.\w$])express\s*\(\s*\)|\b(?:https?|http2|net)\s*\.\s*create(?:Secure)?Server\s*\(/;

/**
 * What the source scan looks for: each pattern is matched against the whole file, so a call split
 * across lines is found, and reported at the line where its match starts.
 * @type {Array<{ rule: string, patterns: RegExp[], serverOnly?: boolean, message: (match: RegExpMatchArray) => string }>}
 */
const SOURCE_RULES = [
  {
    rule: RULES.CRON,
    patterns: [CRON_IMPORT],
    message: (m) => `imports ${m[1]}; schedule work with the kit's jobs.schedule(), which the platform tick drives`,
  },
  {
    rule: RULES.SET_INTERVAL,
    patterns: [/\bsetInterval\b/],
    serverOnly: true,
    message: () => "uses setInterval under server/; the server has CPU only during a request, so recurring work is a scheduled job",
  },
  {
    rule: RULES.LOGIN,
    patterns: [/api\/v1\/auth\/login\b/],
    message: () => "calls /api/v1/auth/login; users sign in only through 8loop's OIDC, and the app calls 8loop with its API key",
  },
  {
    rule: RULES.COOKIE,
    patterns: COOKIE_PATTERNS,
    message: () => "sets a cookie; the app is framed cross-site, so the session is the kit's bearer token and no cookie is set",
  },
  {
    rule: RULES.CREATE_APP,
    patterns: [CREATE_SERVER],
    serverOnly: true,
    message: () => "builds its own server; the server is the kit's createApp(), with the app's routes added to its app",
  },
];

/**
 * @param {string} rel
 * @param {string} text the file with its comments blanked
 */
function scanSource(rel, text, fail) {
  const underServer = rel.startsWith("server/");
  /** @type {number[]} */
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineAt = (/** @type {number} */ offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  for (const { rule, patterns, serverOnly, message } of SOURCE_RULES) {
    if (serverOnly && !underServer) continue;
    /** @type {Map<number, RegExpMatchArray>} */
    const hits = new Map();
    for (const pattern of patterns) {
      for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`))) {
        const line = lineAt(/** @type {number} */ (match.index));
        if (!hits.has(line)) hits.set(line, match);
      }
    }
    for (const [line, match] of hits) fail(rule, rel, message(match), line);
  }
}

async function checkServerEntry(byPath, fail) {
  const entry = byPath.get(SERVER_ENTRY);
  if (!entry) {
    fail(RULES.CREATE_APP, SERVER_ENTRY, "is missing; the platform's image runs node server/index.mjs, built with the kit's createApp()");
    return;
  }
  if (entry.size > MAX_FILE_BYTES) return;
  const text = stripJsComments(await readFile(entry.abs, "utf8"));
  const imports = new RegExp(`\\bfrom\\s*["']${KIT_PACKAGE.replace("/", "\\/")}["']`).test(text);
  if (!imports || !/\bcreateApp\s*\(/.test(text)) {
    fail(RULES.CREATE_APP, SERVER_ENTRY, `does not build the server with createApp() from ${KIT_PACKAGE}`);
  }
}

/**
 * Blanks comments, keeping strings and every newline so line numbers hold. A slash inside a
 * regular expression literal can read as a comment; that costs a missed match, never a false one
 * from a comment's prose.
 * @param {string} src
 */
export function stripJsComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      // Every JavaScript line terminator ends it; line numbers still count only "\n".
      while (i < src.length && !"\n\r\u2028\u2029".includes(src[i])) i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (c !== "`" && src[j] === "\n") break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** @param {string} src */
function stripHtmlComments(src) {
  return src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

/** @returns {v is Record<string, any>} */
function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
