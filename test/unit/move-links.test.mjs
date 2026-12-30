// Which text counts as a link when an item moves or a project is renamed, and how a new target is written.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeMoveEnv } from "../helpers/move-fixtures.mjs";

/** Moves a document with this text to the other project and returns its new text. @param {string[]} lines */
async function movedText(lines) {
  const env = await makeMoveEnv();
  const path = env.put("sample-project/plans/notes.md", `${lines.join("\n")}\n`);
  await env.json(["move", path, "--to", "other-project"]);
  return env.read("other-project/plans/notes.md").split("\n").slice(0, -1);
}

/** Renames `other-project`, which a document of `sample-project` links to, and returns the document's new text. @param {string} text */
async function textAfterRename(text) {
  const env = await makeMoveEnv();
  env.put("sample-project/plans/notes.md", text);
  await env.json(["rename", "other-project", "next-project"]);
  return env.read("sample-project/plans/notes.md");
}

describe("link definitions", () => {
  it("leaves footnotes and prose that look like a definition as they are", async () => {
    const text = [
      "[^1]: See the report from June.",
      "",
      "[^2]: report.md",
      "",
      "[Note]: this is prose",
      "",
      '[Quote]: he said "no" twice',
      "",
      "The state of the work:",
      "[Status]: done",
      "",
      "[ ]: empty.md",
      "",
      "[open]: (never closed",
    ];
    assert.deepEqual(await movedText(text), text);
  });

  it("follows a definition with or without a title, and with a target in angle brackets", async () => {
    assert.deepEqual(
      await movedText([
        "# Links",
        "[a]: a.md",
        "[b]: <b.md>",
        '[c]: c.md "The title"',
        "[d]: <my notes.md> 'The title'",
        "[e]:   e.md#part   (The title)  ",
        "[f]:",
        "  f.md",
        '  "The title"',
        "<!-- more -->",
        "[g\\]]: g.md",
        "- item",
        "",
        "  [h]: h.md",
      ]),
      [
        "# Links",
        "[a]: ../../sample-project/plans/a.md",
        "[b]: <../../sample-project/plans/b.md>",
        '[c]: ../../sample-project/plans/c.md "The title"',
        "[d]: <../../sample-project/plans/my notes.md> 'The title'",
        "[e]:   ../../sample-project/plans/e.md#part   (The title)  ",
        "[f]:",
        "  ../../sample-project/plans/f.md",
        '  "The title"',
        "<!-- more -->",
        "[g\\]]: ../../sample-project/plans/g.md",
        "- item",
        "",
        "  [h]: ../../sample-project/plans/h.md",
      ],
    );
  });

  it("follows a link inside a footnote", async () => {
    assert.deepEqual(await movedText(["[^1]: See [the report](report.md)."]), [
      "[^1]: See [the report](../../sample-project/plans/report.md).",
    ]);
  });

  it("follows a definition inside a quote, but not one inside a quoted code block", async () => {
    assert.equal(
      await textAfterRename(
        [
          "> Quoted [a] and [b].",
          ">",
          "> [a]: ../../other-project/PROJECT.md",
          "> > [b]: <../../other-project/plans/b.md>",
          "",
          "> ```",
          "> [c]: ../../other-project/plans/c.md",
          "> ```",
          "> ```",
          "> not closed in the quote",
          "",
          "[d]: ../../other-project/plans/d.md",
          "",
        ].join("\n"),
      ),
      [
        "> Quoted [a] and [b].",
        ">",
        "> [a]: ../../next-project/PROJECT.md",
        "> > [b]: <../../next-project/plans/b.md>",
        "",
        "> ```",
        "> [c]: ../../other-project/plans/c.md",
        "> ```",
        "> ```",
        "> not closed in the quote",
        "",
        "[d]: ../../next-project/plans/d.md",
        "",
      ].join("\n"),
    );
  });
});

describe("links over several lines", () => {
  it("follows a link that wraps inside a paragraph, a list item, and a quote", async () => {
    const before = [
      "See the [long name",
      "of the plan](../../other-project/plans/a.md) and [one",
      'more](<../../other-project/plans/b.md> "with',
      'a title").',
      "",
      "- An item with [a link",
      "  that wraps](",
      "  ../../other-project/plans/c.md)",
      "",
      "> A quote with [a link",
      "> that wraps](../../other-project/plans/d.md)",
      "",
    ].join("\r\n");
    assert.equal(await textAfterRename(before), before.replaceAll("other-project", "next-project"));
  });

  it("does not join text of different blocks or leave a code span early", async () => {
    const text = [
      "An open [bracket",
      "",
      "text](../../other-project/plans/a.md)",
      "- one [bracket",
      "- text](../../other-project/plans/b.md)",
      "",
      "A `code span with [a",
      "link](../../other-project/plans/c.md)` in it",
      "",
      "Not [a",
      "link](../../other-project/plans/d.md because of this text)",
      "",
    ].join("\n");
    assert.equal(await textAfterRename(text), text);
  });

  it("reports the line that holds the target", async () => {
    const env = await makeMoveEnv();
    const plan = env.put("sample-project/plans/plan.md", "# Plan\n");
    env.put("sample-project/handoffs/note.md", "First line.\n\nSee [the\nplan](../plans/plan.md).\n");
    const { updatedLinks } = await env.json(["move", plan, "--to", "other-project"]);
    assert.deepEqual(
      updatedLinks.map((/** @type {any} */ link) => [link.line, link.from, link.to]),
      [[4, "../plans/plan.md", "../../other-project/plans/plan.md"]],
    );
  });
});

describe("percent codes in a link", () => {
  it("still names the same file when a target gets a new place", async () => {
    assert.deepEqual(
      await movedText([
        "[a](Q%26A%20notes.pdf)",
        "[b](part%20%231.md#top)",
        "[c](a%2Fb%3f.md)",
        "[d](Q&A%20notes.pdf)",
        "[e](100%.md)",
        "[f](%E2%82%AC.md)",
        "[g](Q&A.pdf)",
      ]),
      [
        "[a](../../sample-project/plans/Q%26A%20notes.pdf)",
        "[b](../../sample-project/plans/part%20%231.md#top)",
        "[c](../../sample-project/plans/a%2Fb%3f.md)",
        "[d](../../sample-project/plans/Q%26A%20notes.pdf)",
        "[e](../../sample-project/plans/100%.md)",
        "[f](../../sample-project/plans/%E2%82%AC.md)",
        "[g](../../sample-project/plans/Q&A.pdf)",
      ],
    );
  });

  it("finds a moved file whose name needs codes", async () => {
    const env = await makeMoveEnv();
    const file = env.put("sample-project/evidence/q&a #1.md", "# Questions\n");
    env.put("sample-project/plans/plan.md", "[q](../evidence/q%26a%20%231.md)\n");
    env.put("sample-project/plans/other.md", "[q](../evidence/q%26a%20%232.md)\n");
    await env.json(["move", file, "--to", "other-project"]);
    assert.equal(env.read("sample-project/plans/plan.md"), "[q](../../other-project/evidence/q%26a%20%231.md)\n");
    assert.equal(env.read("sample-project/plans/other.md"), "[q](../evidence/q%26a%20%232.md)\n");
  });
});
