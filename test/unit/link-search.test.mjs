import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { collectVaultMarkdownLinkEdits } from "../../lib/rename.mjs";
import { tempDir } from "../helpers/temp.mjs";

/** @typedef {import("../../lib/settings.mjs").ResolvedSettings} Settings */

/**
 * A vault with these files, and what a move plans to change in it.
 * @param {import("node:test").TestContext} t @param {Record<string, string>} files Paths below `projects/`.
 */
function vaultWith(t, files) {
  const root = realpathSync(tempDir("projects-links-", t));
  const projects = join(root, "projects");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(projects, name)), { recursive: true });
    writeFileSync(join(projects, name), text);
  }
  const vault = {
    root,
    kind: "system",
    projectsDir: "projects",
    archiveDir: "archive/projects",
    recordsDir: "records",
  };
  const settings = /** @type {Settings} */ (/** @type {unknown} */ ({ vaults: { main: vault } }));
  /** @type {Map<string, string>} */
  const noLinks = new Map();
  /** @param {string} from @param {string} to @param {string[]} skip @returns {Record<string, string>} */
  const plan = (from, to, skip) => {
    const real = skip.map((name) => join(projects, name));
    const [source, target] = [join(projects, from), join(projects, to)];
    const edits = collectVaultMarkdownLinkEdits(settings, source, target, new Set(real), null, noLinks);
    return Object.fromEntries(edits.map((edit) => [relative(projects, edit.filePath), edit.content]));
  };
  return plan;
}

const ITEM = "alpha/tickets/build/smp-1-a-ticket.md";
const MOVED = "beta/tickets/build/smp-1-a-ticket.md";

describe("the search for links to a moved item", () => {
  it("finds every way in which a link can name it", (t) => {
    const links = {
      plain: "[a](../../alpha/tickets/build/smp-1-a-ticket.md)",
      "with an anchor": "[a](../../alpha/tickets/build/smp-1-a-ticket.md#work)",
      "in angle brackets": "[a](<../../alpha/tickets/build/smp-1-a-ticket.md>)",
      "as a reference": "[a]: ../../alpha/tickets/build/smp-1-a-ticket.md",
      "with percent codes in the name": "[a](../../alpha/tickets/build/%73mp-1-a%2dticket.md)",
      "with a percent code in capitals": "[a](../../alpha/tickets/build/smp-1-a%2Dticket.md)",
    };
    const files = Object.entries(links).map(([name, link]) => [
      `gamma/plans/${name.replaceAll(" ", "-")}.md`,
      `${link}\n`,
    ]);
    const plan = vaultWith(t, { [ITEM]: "# A ticket\n", ...Object.fromEntries(files) });
    const edited = plan(ITEM, MOVED, [ITEM, MOVED]);
    assert.deepEqual(Object.keys(edited).sort(), files.map(([name]) => name).sort());
    for (const [name, text] of Object.entries(edited)) {
      assert.ok(text.includes("../../beta/tickets/build/smp-1-a-ticket.md"), `${name}: ${text}`);
    }
  });

  it("finds a name with letters of several bytes, as text and with percent codes", (t) => {
    const plan = vaultWith(t, {
      "alpha/plans/größe.md": "# Size\n",
      "gamma/plans/text.md": "[a](../../alpha/plans/größe.md)\n",
      "gamma/plans/codes.md": "[a](../../alpha/plans/gr%C3%B6%c3%9fe.md)\n",
    });
    const edited = plan("alpha/plans/größe.md", "beta/plans/größe.md", ["alpha/plans/größe.md"]);
    assert.deepEqual(Object.keys(edited).sort(), ["gamma/plans/codes.md", "gamma/plans/text.md"]);
  });

  it("reads a file again when a later search looks for another item", (t) => {
    const plan = vaultWith(t, { [ITEM]: "# A ticket\n", "gamma/plans/a.md": "[a](../../alpha/plans/other.md)\n" });
    assert.deepEqual(plan(ITEM, MOVED, [ITEM, MOVED]), {});
    assert.deepEqual(plan("alpha/plans/other.md", "beta/plans/other.md", []), {
      "gamma/plans/a.md": "[a](../../beta/plans/other.md)\n",
    });
  });

  it("finds a link to a file inside a moved folder", (t) => {
    const plan = vaultWith(t, {
      "alpha/evidence/a-trial/report.md": "# Report\n",
      "alpha/plans/next.md": "[r](../evidence/a-trial/report.md)\n",
    });
    const folder = "evidence/a-trial";
    assert.deepEqual(plan(`alpha/${folder}`, `beta/${folder}`, [`alpha/${folder}`]), {
      "alpha/plans/next.md": "[r](../../beta/evidence/a-trial/report.md)\n",
    });
  });

  it("reads the files of a renamed project, whose links to each other do not name it", (t) => {
    const plan = vaultWith(t, {
      "alpha/plans/next.md": "[t](../tickets/build/smp-1-a-ticket.md)\n",
      [ITEM]: "# A ticket\n",
    });
    assert.deepEqual(Object.keys(plan("alpha", "delta", [])), ["alpha/plans/next.md"]);
  });

  it("does not take apart a file that cannot hold such a link", (t) => {
    const others = Array.from({ length: 20 }, (_, i) => [
      `gamma/plans/other-${i}.md`,
      `Other text ${i}, 100% [b](x%20y.md)\n`,
    ]);
    const plan = vaultWith(t, {
      [ITEM]: "# A ticket\n",
      "gamma/plans/link.md": "[a](../../alpha/tickets/build/smp-1-a-ticket.md)\n",
      ...Object.fromEntries(others),
    });
    const split = t.mock.method(String.prototype, "split");
    const edited = plan(ITEM, MOVED, [ITEM, MOVED]);
    const texts = split.mock.calls.map((call) => String(call.this)).filter((text) => text.endsWith("\n"));
    split.mock.restore();
    assert.deepEqual(Object.keys(edited), ["gamma/plans/link.md"]);
    assert.deepEqual(texts, ["[a](../../alpha/tickets/build/smp-1-a-ticket.md)\n"], "only the file with the link");
  });
});
