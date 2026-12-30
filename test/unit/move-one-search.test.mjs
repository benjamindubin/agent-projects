import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { holdsLock } from "../../lib/lock.mjs";
import { projectMove } from "../../lib/move.mjs";
import { projectNew, ticketNew } from "../../lib/tickets.mjs";
import { makeTmp, setupEnv } from "./_runs-fixtures.mjs";

/** Two projects, a ticket in the first, a file that links to it and one that does not. */
async function setup() {
  const { settings } = setupEnv(makeTmp());
  const alpha = await projectNew(settings, { slug: "alpha", key: "smp" });
  await projectNew(settings, { slug: "beta", key: "be" });
  const ticket = await ticketNew(settings, "alpha", { title: "A ticket" });
  const name = ticket.path.split("/tickets/")[1];
  const put = (/** @type {string} */ file, /** @type {string} */ text) => {
    const path = join(dirname(ticket.path.split("/tickets/")[0] ?? ""), "alpha", "plans", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  assert.ok(alpha);
  return {
    settings,
    ticket,
    link: put("link.md", `[t](../tickets/${name})\n`),
    other: put("other.md", "Nothing here.\n"),
  };
}

/** Runs `fn` with one function of `fs` replaced. @param {"readFileSync" | "renameSync"} name @param {(original: any) => any} replace @param {() => Promise<unknown>} fn */
async function withFs(name, replace, fn) {
  const original = fs[name];
  /** @type {any} */ (fs)[name] = replace(original);
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    /** @type {any} */ (fs)[name] = original;
    syncBuiltinESMExports();
  }
}

it("a move searches the files of the vault for links once", async () => {
  const { settings, ticket, link, other } = await setup();
  let reads = 0;
  const count = (/** @type {any} */ original) => (/** @type {any} */ path, /** @type {any} */ options) => {
    if (path === other) reads += 1;
    return original(path, options);
  };
  await withFs("readFileSync", count, () => projectMove(settings, { item: ticket.id, to: "beta" }));
  assert.match(readFileSync(link, "utf8"), /\.\.\/\.\.\/beta\/tickets\//);
  assert.equal(reads, 1);
});

it("a move keeps what someone writes into a linking file while it runs", async () => {
  const { settings, ticket, link } = await setup();
  let written = false;
  const write = (/** @type {any} */ original) => (/** @type {any} */ from, /** @type {any} */ to) => {
    original(from, to);
    if (from === ticket.path && !written) {
      written = true;
      appendFileSync(link, "A new line.\n");
    }
  };
  await withFs("renameSync", write, () => projectMove(settings, { item: ticket.id, to: "beta" }));
  assert.equal(written, true);
  assert.match(readFileSync(link, "utf8"), /^\[t\]\(\.\.\/\.\.\/beta\/tickets\/.*\)\nA new line\.\n$/);
});

it("a move updates a link that someone writes into another file while it runs", async () => {
  const { settings, ticket, link, other } = await setup();
  const text = readFileSync(link, "utf8");
  let written = false;
  const write = (/** @type {any} */ original) => (/** @type {any} */ from, /** @type {any} */ to) => {
    original(from, to);
    if (from === ticket.path && !written) {
      written = true;
      writeFileSync(other, text);
    }
  };
  await withFs("renameSync", write, () => projectMove(settings, { item: ticket.id, to: "beta" }));
  assert.equal(written, true);
  assert.match(readFileSync(other, "utf8"), /\.\.\/\.\.\/beta\/tickets\//);
});

it("a move reads the files of the vault before it takes the lock for all writes", async () => {
  const { settings, ticket, other } = await setup();
  /** @type {boolean[]} */
  const locked = [];
  const note = (/** @type {any} */ original) => (/** @type {any} */ path, /** @type {any} */ options) => {
    if (path === other) locked.push(holdsLock(settings.stateDir, "vault-write"));
    return original(path, options);
  };
  await withFs("readFileSync", note, () => projectMove(settings, { item: ticket.id, to: "beta" }));
  assert.deepEqual(locked, [false]);
});
