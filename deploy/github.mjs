/**
 * A workflow command, escaped so text from the app or the deployer stays one annotation.
 * @param {"error" | "notice"} kind
 * @param {string} message
 */
export function command(kind, message) {
  return `::${kind}::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
}

/**
 * Why `commit` must not be released over `released`, the commit already handed to the deployer if there
 * is one, or null when it may be: a force push has dropped it from the app's main, or main has moved
 * past it and `released` comes after it. A commit that is main's head always deploys, so main moved
 * back to an older commit does too.
 * @param {{ api: string, repository: string, token: string, fetch?: typeof fetch }} github
 * @param {string} commit
 * @param {string | undefined} released
 * @returns {Promise<string | null>}
 */
export async function whyNotReleased({ api, repository, token, fetch: send = fetch }, commit, released) {
  const get = (/** @type {string} */ path) =>
    send(`${api}/repos/${repository}/${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  /** Whether `other` comes after `commit`; a 404 is a commit a force push dropped and GitHub deleted. */
  const isBefore = async (/** @type {string} */ other) => {
    const path = `compare/${commit}...${other}?per_page=1`;
    const res = await get(path);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path}`);
    return (await res.json()).status === "ahead";
  };
  const res = await get("branches/main");
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for branches/main`);
  const main = (await res.json()).commit.sha;
  if (main === commit) return null;
  if (!(await isBefore(main))) return `not released: main no longer holds commit ${commit}`;
  if (released && (await isBefore(released))) return `superseded: commit ${released} was released before this one finished building`;
  return null;
}
