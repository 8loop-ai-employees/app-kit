import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_FILE_BYTES, RULES, check, formatFailure, readMinVersion, recipeNodeMajor, runCheck, stripJsComments } from "../../src/cli/check.js";
import { compareVersions, parseVersion } from "../../src/cli/semver.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const OK = path.join(FIXTURES, "ok");
const temps = [];

/** The kit tag the fixtures pin: their checks run against it, not the shipped MIN_VERSION. */
const FIXTURE_MIN = "1.0.0";

/**
 * @param {string} dir
 * @param {{ minVersion?: string }} [options]
 */
const checkFixture = (dir, options = {}) => check(dir, { minVersion: FIXTURE_MIN, ...options });

after(async () => {
  await Promise.all(temps.map((t) => rm(t, { recursive: true, force: true })));
});

/**
 * A copy of the passing app with `files` written over it.
 * @param {Record<string, string | Buffer>} files
 */
async function okWith(files = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "app-kit-check-"));
  temps.push(dir);
  await cp(OK, dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  return dir;
}

async function patchJson(dir, rel, change) {
  const file = path.join(dir, rel);
  const value = JSON.parse(await readFile(file, "utf8"));
  change(value);
  await writeFile(file, JSON.stringify(value, null, 2));
}

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (c) => (text += c));
  return { stream, text: () => text };
}

/** Asserts that every failure is `rule`, and that one names `file`. */
function assertOnly(failures, rule, file) {
  assert.ok(failures.length > 0, `expected a ${rule} failure, got none`);
  assert.deepEqual([...new Set(failures.map((f) => f.rule))], [rule], failures.map(formatFailure).join("\n"));
  assert.ok(
    failures.some((f) => f.file === file),
    `expected a failure naming ${file}, got:\n${failures.map(formatFailure).join("\n")}`,
  );
}

describe("app-kit check", () => {
  test("the passing app passes, with one OK line and exit 0", async () => {
    assert.deepEqual(await checkFixture(OK), []);
    const out = capture();
    const err = capture();
    assert.equal(await runCheck([OK], { minVersion: FIXTURE_MIN, stdout: out.stream, stderr: err.stream }), 0);
    assert.match(out.text(), /^app-kit check: OK, .+\n$/);
    assert.equal(err.text(), "");
  });

  const fixtures = [
    ["app-yaml-invalid", RULES.APP_YAML, "app.yaml"],
    ["reserved-env", RULES.RESERVED_ENV, "app.yaml"],
    ["missing-build-script", RULES.SCRIPTS, "package.json"],
    ["kit-below-minimum", RULES.KIT_VERSION, "package.json"],
    ["dockerfile", RULES.DOCKERFILE, "Dockerfile"],
    ["engines-newer-node", RULES.ENGINES, "package.json"],
    ["cron-import", RULES.CRON, "server/nightly.mjs"],
    ["server-setinterval", RULES.SET_INTERVAL, "server/poll.mjs"],
    ["auth-login", RULES.LOGIN, "src/login.js"],
    ["sets-cookie", RULES.COOKIE, "server/session.mjs"],
    ["no-create-app", RULES.CREATE_APP, "server/index.mjs"],
    ["unlisted-data", RULES.SYNTHETIC, "data/customers.csv"],
  ];

  for (const [fixture, rule, file] of fixtures) {
    test(`the ${fixture} fixture fails ${rule} only, naming ${file}`, async () => {
      const dir = path.join(FIXTURES, fixture);
      assertOnly(await checkFixture(dir), rule, file);

      const out = capture();
      const err = capture();
      assert.equal(await runCheck([dir], { minVersion: FIXTURE_MIN, stdout: out.stream, stderr: err.stream }), 1);
      assert.equal(out.text(), "");
      const lines = err.text().trimEnd().split("\n");
      const failureLines = lines.slice(0, -1);
      assert.ok(failureLines.length > 0);
      for (const line of failureLines) assert.ok(line.includes(`: ${rule}: `), line);
      assert.ok(failureLines.some((l) => l.startsWith(`${file}:`)), err.text());
      assert.match(lines.at(-1), /^app-kit check: \d+ failures?$/);
    });
  }

  test("every rule has its fixture", () => {
    assert.deepEqual(
      new Set([...fixtures.map(([, rule]) => rule), RULES.FILE_SIZE]),
      new Set(Object.values(RULES)),
    );
  });

  describe("file size", () => {
    test("a file over 1 MB fails, naming it", async () => {
      const dir = await okWith({ "public/recording.wav": Buffer.alloc(MAX_FILE_BYTES + 1) });
      assertOnly(await checkFixture(dir), RULES.FILE_SIZE, "public/recording.wav");
    });

    test("an app.yaml or package.json over 1 MB fails on its size alone, and is not parsed", async () => {
      const padding = `#${"x".repeat(MAX_FILE_BYTES)}\n`;
      const yamlDir = await okWith({ "app.yaml": `${padding}app: [unclosed\n` });
      assertOnly(await checkFixture(yamlDir), RULES.FILE_SIZE, "app.yaml");
      const jsonDir = await okWith({ "package.json": `{"x": "${"x".repeat(MAX_FILE_BYTES)}"` });
      assert.deepEqual((await checkFixture(jsonDir)).map((f) => [f.rule, f.file]), [[RULES.FILE_SIZE, "package.json"]]);
    });

    test("a file of exactly 1 MB passes", async () => {
      const dir = await okWith({ "public/recording.wav": Buffer.alloc(MAX_FILE_BYTES) });
      assert.deepEqual(await checkFixture(dir), []);
    });
  });

  describe("synthetic data", () => {
    for (const rel of ["fixtures/extra.json", "test/fixtures/rows.CSV", "server/data/seed.sql", "data/nested/deep/x.json"]) {
      test(`${rel} unlisted fails`, async () => {
        assertOnly(await checkFixture(await okWith({ [rel]: "1" })), RULES.SYNTHETIC, rel);
      });
    }

    test("a listed file passes", async () => {
      const dir = await okWith({ "server/data/seed.sql": "select 1;" });
      await writeFile(
        path.join(dir, "app.yaml"),
        "app: sample-app\ndc: in\nsynthetic:\n  - fixtures/patients.json\n  - server/data/seed.sql\n",
      );
      assert.deepEqual(await checkFixture(dir), []);
    });

    test("other files under data/, and data files elsewhere, pass", async () => {
      const dir = await okWith({ "data/README.txt": "x", "src/config.json": "{}", "migrations/0002_more.sql": "select 1;" });
      assert.deepEqual(await checkFixture(dir), []);
    });
  });

  describe("kit version", () => {
    test("MIN_VERSION is X.Y.Z, no later than this release", async () => {
      const min = parseVersion(await readMinVersion());
      const own = parseVersion(JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version);
      assert.ok(min && own);
      assert.ok(compareVersions(min, own) <= 0);
    });

    test("with no minimum given, an app on the shipped MIN_VERSION passes", async () => {
      const min = await readMinVersion();
      const dir = await okWith();
      await patchJson(dir, "package.json", (pkg) => {
        pkg.dependencies["@8loop/app-kit"] = `github:8loop-ai-employees/app-kit#v${min}`;
      });
      assert.deepEqual(await check(dir), []);
      assert.equal(await runCheck([dir], { stdout: capture().stream, stderr: capture().stream }), 0);
    });

    test("a tag below a raised minimum fails, naming the version to bump to", async () => {
      const failures = await checkFixture(OK, { minVersion: "1.1.0" });
      assertOnly(failures, RULES.KIT_VERSION, "package.json");
      assert.match(failures[0].message, /v1\.0\.0, below the platform's minimum v1\.1\.0/);
      assert.match(failures[0].message, /#v1\.1\.0/);
    });

    test("a tag above the minimum passes, in the shorthand form too", async () => {
      const dir = await okWith();
      await patchJson(dir, "package.json", (p) => (p.dependencies["@8loop/app-kit"] = "8loop-ai-employees/app-kit#v1.10.0"));
      assert.deepEqual(await checkFixture(dir, { minVersion: "1.9.3" }), []);
    });

    for (const spec of ["github:8loop-ai-employees/app-kit#main", "github:8loop-ai-employees/app-kit", "^1.0.0", "github:someone/app-kit#v9.0.0"]) {
      test(`"${spec}" is not a release tag and fails`, async () => {
        const dir = await okWith();
        await patchJson(dir, "package.json", (p) => (p.dependencies["@8loop/app-kit"] = spec));
        assertOnly(await checkFixture(dir), RULES.KIT_VERSION, "package.json");
      });
    }

    test("a kit only in devDependencies fails", async () => {
      const dir = await okWith();
      await patchJson(dir, "package.json", (p) => {
        p.devDependencies = p.dependencies;
        p.dependencies = {};
      });
      assertOnly(await checkFixture(dir), RULES.KIT_VERSION, "package.json");
    });
  });

  describe("package.json", () => {
    test("a missing start script fails", async () => {
      const dir = await okWith();
      await patchJson(dir, "package.json", (p) => delete p.scripts.start);
      assertOnly(await checkFixture(dir), RULES.SCRIPTS, "package.json");
    });

    test("built with the platform's Dockerfile, engines.node may not ask for a newer Node than the recipe's", async () => {
      const recipe = await recipeNodeMajor();
      for (const node of [`>=${recipe + 1} <${recipe + 2}`, `<${recipe + 2} >=${recipe + 1}`, `^${recipe + 1}.0.0`, `>${recipe}`]) {
        const dir = await okWith();
        await patchJson(dir, "package.json", (p) => (p.engines = { node }));
        const failures = await checkFixture(dir);
        assertOnly(failures, RULES.ENGINES, "package.json");
        assert.match(failures[0].message, new RegExp(`runs Node ${recipe}; admit Node ${recipe}, or set image: own`));
      }
    });

    test("built with the platform's Dockerfile, an engines.node the recipe's Node meets, or below it, or none, passes", async () => {
      const recipe = await recipeNodeMajor();
      // A ceiling is not held, so a new Node major in the recipe refuses no app.
      for (const engines of [{ node: `>=${recipe}.12 <${recipe + 1}` }, { node: `>=${recipe - 4} <${recipe - 3}` }, { node: `>=${recipe + 1} || ${recipe}` }, { node: "a range this reader cannot tell" }, undefined]) {
        const dir = await okWith();
        await patchJson(dir, "package.json", (p) => (p.engines = engines));
        assert.deepEqual(await checkFixture(dir), [], JSON.stringify(engines));
      }
    });

    test("a cron library in dependencies fails", async () => {
      const dir = await okWith();
      await patchJson(dir, "package.json", (p) => (p.dependencies["node-schedule"] = "2.1.1"));
      assertOnly(await checkFixture(dir), RULES.CRON, "package.json");
    });
  });

  describe("app.yaml", () => {
    test("a missing app.yaml fails", async () => {
      const dir = await okWith();
      await rm(path.join(dir, "app.yaml"));
      assertOnly(await checkFixture(dir), RULES.APP_YAML, "app.yaml");
    });

    test("an app.yaml that does not parse fails with its line", async () => {
      const dir = await okWith({ "app.yaml": "app: sample-app\ndc: [in\n" });
      const failures = await checkFixture(dir);
      assertOnly(failures, RULES.APP_YAML, "app.yaml");
      assert.ok(failures[0].line);
    });

    test("an unknown key fails, naming it", async () => {
      const dir = await okWith({ "app.yaml": "app: sample-app\ndc: in\nregion: asia-south1\nsynthetic: [fixtures/patients.json]\n" });
      const failures = await checkFixture(dir);
      assertOnly(failures, RULES.APP_YAML, "app.yaml");
      assert.match(failures[0].message, /region/);
      assert.equal(failures[0].line, 3);
    });

    test("reserved secret names and any OIDC_ name fail as reserved, not as schema errors", async () => {
      const dir = await okWith({
        "app.yaml": "app: sample-app\ndc: us\nenv:\n  OIDC_AUDIENCE: x\n  K_SERVICE: y\nsecrets:\n  - SESSION_SECRET\n  - EIGHTLOOP_API_KEY\nsynthetic: [fixtures/patients.json]\n",
      });
      const failures = await checkFixture(dir);
      assertOnly(failures, RULES.RESERVED_ENV, "app.yaml");
      assert.deepEqual(
        failures.map((f) => [f.line, f.message.match(/[A-Z_]{4,}/)?.[0]]),
        [
          [4, "OIDC_AUDIENCE"],
          [5, "K_SERVICE"],
          [7, "SESSION_SECRET"],
        ],
      );
    });
  });

  describe("source rules", () => {
    const OWN_IMAGE = "app: sample-app\ndc: in\nimage: own\n";

    test("built with the platform's Dockerfile, an app's own Dockerfile or .dockerignore at the root fails, a link too", async () => {
      for (const name of ["Dockerfile", ".dockerignore"]) {
        assertOnly(await checkFixture(await okWith({ [name]: "FROM scratch\n" })), RULES.DOCKERFILE, name);
        const linked = await okWith();
        await symlink(path.join(FIXTURES, "dockerfile", "Dockerfile"), path.join(linked, name));
        assertOnly(await checkFixture(linked), RULES.DOCKERFILE, name);
      }
      const explicit = await okWith({ "app.yaml": "app: sample-app\ndc: in\nimage: platform\nsynthetic:\n  - fixtures/patients.json\n" });
      assert.deepEqual(await checkFixture(explicit), [], "image: platform is the default, said out loud");
    });

    test("built with the platform's Dockerfile, one anywhere but the root is not the image's, and passes", async () => {
      for (const name of ["docker/Dockerfile", "Dockerfile.dev", "Containerfile"]) {
        assert.deepEqual(await checkFixture(await okWith({ [name]: "FROM scratch\n" })), [], name);
      }
    });

    test("with image: own, the app's Dockerfile at the root passes, and a missing one or a link fails", async () => {
      const appYaml = `${OWN_IMAGE}synthetic:\n  - fixtures/patients.json\n`;
      const own = await okWith({ "app.yaml": appYaml, Dockerfile: "FROM scratch\n", ".dockerignore": ".git\n" });
      assert.deepEqual(await checkFixture(own), []);
      // Another Node version is the app's own business.
      await patchJson(own, "package.json", (p) => (p.engines = { node: ">=24 <25" }));
      assert.deepEqual(await checkFixture(own), []);

      const missing = await okWith({ "app.yaml": appYaml, "docker/Dockerfile": "FROM scratch\n" });
      assertOnly(await checkFixture(missing), RULES.DOCKERFILE, "Dockerfile");

      const linked = await okWith({ "app.yaml": appYaml });
      await symlink(path.join(FIXTURES, "dockerfile", "Dockerfile"), path.join(linked, "Dockerfile"));
      assertOnly(await checkFixture(linked), RULES.DOCKERFILE, "Dockerfile");
    });

    test("an image that is neither platform nor own fails app.yaml alone, whatever Dockerfile is there", async () => {
      for (const files of [{}, { Dockerfile: "FROM scratch\n" }]) {
        const dir = await okWith({ "app.yaml": "app: sample-app\ndc: in\nimage: Dockerfile\nsynthetic:\n  - fixtures/patients.json\n", ...files });
        assertOnly(await checkFixture(dir), RULES.APP_YAML, "app.yaml");
      }
    });

    for (const [label, code] of [
      ["require", 'const { CronJob } = require("cron");\n'],
      ["dynamic import", 'const s = await import("node-schedule");\n'],
      ["a subpath", "import { CronJob } from 'cron/dist/job';\n"],
      ["a side-effect import", 'import "node-cron";\n'],
    ]) {
      test(`a cron library by ${label} fails, in browser code too`, async () => {
        assertOnly(await checkFixture(await okWith({ "src/timer.js": code })), RULES.CRON, "src/timer.js");
      });
    }

    test("cron-parser is not a cron library", async () => {
      const dir = await okWith({ "server/next.mjs": 'import { CronExpressionParser } from "cron-parser";\n' });
      assert.deepEqual(await checkFixture(dir), []);
    });

    test("setInterval in a server comment passes, and in nested server code fails with its line", async () => {
      assert.deepEqual(await checkFixture(await okWith({ "server/a.mjs": "// never setInterval here\n/* nor\n setInterval */\n" })), []);
      for (const end of ["\r", "\u2028", "\u2029"]) {
        const failures = await checkFixture(await okWith({ "server/a.mjs": `// a comment${end}setInterval(f, 5);\n` }));
        assert.deepEqual(failures.map((f) => f.rule), [RULES.SET_INTERVAL], JSON.stringify(end));
      }
      const failures = await checkFixture(await okWith({ "server/lib/b.ts": "const x = 1;\n\nglobalThis.setInterval(f, 5);\n" }));
      assertOnly(failures, RULES.SET_INTERVAL, "server/lib/b.ts");
      assert.equal(failures[0].line, 3);
    });

    for (const [label, code] of [
      ["Set-Cookie header", 'res.setHeader("Set-Cookie", "a=b");\n'],
      ["res.cookie", "res.cookie('a', 'b');\n"],
      ["res.clearCookie", "res.clearCookie('a');\n"],
      ["ctx.cookies.set", "ctx.cookies.set('a', 'b');\n"],
      ["document.cookie =", 'document.cookie = "a=b";\n'],
      ["cookieStore.set", "await cookieStore.set('a', 'b');\n"],
      ["express-session", 'import session from "express-session";\n'],
    ]) {
      test(`a cookie set by ${label} fails`, async () => {
        assertOnly(await checkFixture(await okWith({ "src/c.js": code })), RULES.COOKIE, "src/c.js");
      });
    }

    for (const [label, code, line] of [
      ["res\n  .cookie(", "res\n  .cookie(\n    'a',\n    'b',\n  );\n", 2],
      ["ctx.cookies\n.set(", "const x = 1;\nctx.cookies\n  .set('a', 'b');\n", 2],
      ["document.cookie\n=", 'document.cookie\n  = "a=b";\n', 1],
    ]) {
      test(`a cookie set across lines by ${label} fails, at the line its match starts`, async () => {
        const failures = await checkFixture(await okWith({ "src/c.js": code }));
        assertOnly(failures, RULES.COOKIE, "src/c.js");
        assert.equal(failures.length, 1);
        assert.equal(failures[0].line, line);
      });
    }

    test("reading a cookie passes", async () => {
      const dir = await okWith({ "src/c.js": 'if (document.cookie === "") {}\nconst h = req.headers.cookie;\n' });
      assert.deepEqual(await checkFixture(dir), []);
    });

    test("the login path in inline HTML script fails; in an HTML comment it passes", async () => {
      const bad = await okWith({ "public/old.html": '<script>fetch("/api/v1/auth/login")</script>\n' });
      assertOnly(await checkFixture(bad), RULES.LOGIN, "public/old.html");
      const ok = await okWith({ "public/old.html": "<!-- not /api/v1/auth/login -->\n" });
      assert.deepEqual(await checkFixture(ok), []);
    });

    test("a missing server/index.mjs fails create-app", async () => {
      const dir = await okWith();
      await rm(path.join(dir, "server/index.mjs"));
      assertOnly(await checkFixture(dir), RULES.CREATE_APP, "server/index.mjs");
    });

    test("a second server under server/ fails create-app", async () => {
      const dir = await okWith({ "server/admin.mjs": 'import http from "node:http";\nhttp.createServer(() => {}).listen(9000);\n' });
      assertOnly(await checkFixture(dir), RULES.CREATE_APP, "server/admin.mjs");
    });
  });

  test("node_modules/, .git/ and dist/ are skipped, at any depth", async () => {
    const bad = 'import cron from "node-cron";\nsetInterval(() => {}, 1);\ndocument.cookie = "a";\n';
    const dir = await okWith({
      "node_modules/x/server/index.js": bad,
      ".git/objects/big": Buffer.alloc(MAX_FILE_BYTES + 1),
      "dist/assets/app.js": bad,
      "dist/data/x.json": "{}",
      "server/dist/index.js": bad,
      "packages/ui/node_modules/y/data/z.csv": "a",
    });
    assert.deepEqual(await checkFixture(dir), []);
  });

  test("it never installs dependencies or runs the app's code", async () => {
    const trap = (name) => `node -e "require('fs').writeFileSync('ran-${name}', '')"`;
    const dir = await okWith({
      "server/index.mjs":
        'import { writeFileSync } from "node:fs";\nimport { createApp } from "@8loop/app-kit";\nwriteFileSync(new URL("../ran-server", import.meta.url), "");\nconst { start } = createApp();\nawait start();\n',
      "vite.config.js": 'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./ran-vite-config", import.meta.url), "");\nexport default {};\n',
      "app-kit.config.js": 'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./ran-config", import.meta.url), "");\n',
    });
    await patchJson(dir, "package.json", (p) => {
      for (const s of ["preinstall", "install", "postinstall", "prepare", "prebuild", "pretest"]) p.scripts[s] = trap(s);
    });
    assert.deepEqual(await checkFixture(dir), []);
    assert.equal(await runCheck([dir], { minVersion: FIXTURE_MIN, stdout: capture().stream, stderr: capture().stream }), 0);

    const left = [];
    for (const name of ["server", "vite-config", "config", "preinstall", "install", "postinstall", "prepare", "prebuild", "pretest"]) {
      if (await stat(path.join(dir, `ran-${name}`)).catch(() => null)) left.push(name);
    }
    assert.deepEqual(left, []);
    assert.equal(await stat(path.join(dir, "node_modules")).catch(() => null), null);
    assert.equal(await stat(path.join(dir, "package-lock.json")).catch(() => null), null);
  });

  test("its code can neither spawn a process nor load the app's modules", async () => {
    for (const file of ["../../src/cli/check.js", "../../src/cli/semver.js"]) {
      const src = stripJsComments(await readFile(new URL(file, import.meta.url), "utf8"));
      assert.doesNotMatch(src, /child_process|node:vm|worker_threads|\bimport\s*\(|\brequire\s*\(/, file);
    }
  });
});
