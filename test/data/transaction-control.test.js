import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { transactionControl } from "../../src/data/transaction-control.js";

describe("transactionControl", () => {
  it("finds a statement that ends or starts the migration's transaction", () => {
    for (const [sql, found] of [
      ["create table a (id int);\ncommit;\ncreate table b (id int);", "COMMIT"],
      ["COMMIT WORK", "COMMIT"],
      ["begin; create table a (id int); end;", "BEGIN"],
      ["create table a (id int); START TRANSACTION ISOLATION LEVEL SERIALIZABLE;", "START TRANSACTION"],
      ["create table a (id int); rollback;", "ROLLBACK"],
      ["abort", "ABORT"],
      ["  /* lead */ -- line\n  end transaction", "END"],
      ["prepare transaction 'x'", "PREPARE TRANSACTION"],
      ["commit prepared 'x'", "COMMIT PREPARED"],
      ["-- a comment\rcommit;", "COMMIT"],
      ["rollback work;", "ROLLBACK"],
      ["rollback transaction and chain;", "ROLLBACK"],
    ]) {
      assert.equal(transactionControl(sql), found, sql);
    }
  });

  it("does not read a word inside a string, identifier, comment or function body", () => {
    for (const sql of [
      "insert into t (v) values ('x; commit; y');",
      "insert into t (v) values (E'it\\'s; commit');",
      'create table "commit" (id int); select 1 from "commit";',
      "-- commit;\ncreate table a (id int);",
      "/* outer /* commit; */ still a comment; commit; */ create table a (id int);",
      "create function f() returns void language plpgsql as $$ begin commit; end $$;",
      "create function g() returns void language plpgsql as $body$ begin rollback; end $body$;",
      "create function h() returns int language sql begin atomic select case when true then 1 end; select 2; end;",
      "savepoint s; release savepoint s; rollback to savepoint s;",
      "savepoint s; rollback work to savepoint s; rollback transaction to s;",
      `create function f() returns void language plpgsql as $${"t".repeat(80)}$ begin commit; end $${"t".repeat(80)}$;`,
      "create table a (id int, ended boolean); select $1::int as begin_at;",
    ]) {
      assert.equal(transactionControl(sql), null, sql);
    }
  });
});
