/**
 * Finds a statement in a migration file that would end or start a transaction: `migrate()` runs
 * each file in a transaction of its own and records it in the same one, so a file that commits
 * part of itself could leave a change applied but unrecorded, run again at the next start.
 *
 * It reads the SQL only as far as it must: comments, quoted strings and identifiers, and
 * dollar-quoted bodies are skipped, and a `BEGIN ATOMIC ... END` function body is one statement.
 */

/** A dollar-quote tag, of any length. */
const DOLLAR_TAG = /\$(?:[A-Za-z_]\w*)?\$/y;

/** A statement starting with one of these ends or starts a transaction. */
const CONTROL = new Set(["begin", "start", "commit", "end", "rollback", "abort"]);

/**
 * @param {string} sql
 * @returns {string | null} the first transaction-control statement's opening words, or null
 */
export function transactionControl(sql) {
  for (const words of statements(sql)) {
    const [first, second] = words;
    if (first === "prepare" && second === "transaction") return "PREPARE TRANSACTION";
    if (first === "commit" && second === "prepared") return "COMMIT PREPARED";
    const savepoint = second === "to" || ((second === "work" || second === "transaction") && words[2] === "to");
    if (first === "rollback" && (savepoint || second === "prepared")) continue;
    if (first === "start" && second !== "transaction") continue;
    if (CONTROL.has(first)) return words.slice(0, first === "start" ? 2 : 1).join(" ").toUpperCase();
  }
  return null;
}

/**
 * The words of each statement, lowercased, with everything that is not a word left out.
 * @param {string} sql
 * @returns {Generator<string[]>}
 */
function* statements(sql) {
  /** @type {string[]} */
  let words = [];
  // Inside `BEGIN ATOMIC`, `;` does not end the statement; CASE opens an END too.
  let atomicDepth = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      // Postgres ends a comment at a carriage return as well as a newline.
      while (i < n && sql[i] !== "\n" && sql[i] !== "\r") i++;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") (depth++, (i += 2));
        else if (sql[i] === "*" && sql[i + 1] === "/") (depth--, (i += 2));
        else i++;
      }
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(sql[i - 1] ?? "") && !/[\w$]/.test(sql[i - 2] ?? "");
      i++;
      while (i < n) {
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
    } else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(sql);
      if (!tag) {
        i++;
        continue;
      }
      const close = sql.indexOf(tag[0], i + tag[0].length);
      i = close === -1 ? n : close + tag[0].length;
    } else if (c === ";" && atomicDepth === 0) {
      if (words.length) yield words;
      words = [];
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_][\w$]*/.exec(sql.slice(i, i + 128))?.[0] ?? c;
      const lower = word.toLowerCase();
      if (atomicDepth > 0) {
        if (lower === "case" || (lower === "atomic" && words.at(-1) === "begin")) atomicDepth++;
        else if (lower === "end") atomicDepth--;
      } else if (lower === "atomic" && words.at(-1) === "begin" && words.length > 1) {
        atomicDepth = 1;
      }
      words.push(lower);
      i += word.length;
    } else {
      i++;
    }
  }
  if (words.length) yield words;
}
