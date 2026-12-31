import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { candidateAlias, createDecisionClassifier } from "../../lib/decision-classifier.mjs";
import { tempDir } from "../helpers/temp.mjs";

const ID = candidateAlias(0);
const BODY = JSON.stringify({ model: "example-model", state: {}, questions: {} });
const YES = JSON.stringify({ answers: { [ID]: { type: "noul", noul: 0.9 } } });

/**
 * A classifier over HTTP with its token in a file, and the server that it asks.
 * @param {import("node:test").TestContext} t
 * @param {import("node:http").RequestListener} listener
 */
async function setup(t, listener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  // Each cleanup is registered as soon as there is something to end, so a failure below leaves nothing running.
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((done) => server.once("listening", done));
  const tokenFile = join(tempDir("projects-classifier-", t), "token");
  writeFileSync(tokenFile, "first\n", { mode: 0o600 });
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const classifier = createDecisionClassifier(
    { url: `http://127.0.0.1:${port}`, model: "example-model", tokenFile },
    undefined,
  );
  t.after(() => classifier.close());
  return { classifier, tokenFile };
}

it("reads the token file again before every request", async (t) => {
  /** @type {(string | undefined)[]} */
  const seen = [];
  const { classifier, tokenFile } = await setup(t, (req, res) => {
    seen.push(req.headers.authorization);
    res.end(YES);
  });
  await classifier.score(BODY, [ID]);
  writeFileSync(tokenFile, "second\n", { mode: 0o600 });
  await classifier.score(BODY, [ID]);
  assert.deepEqual(seen, ["Bearer first", "Bearer second"]);
});

it("counts an answer that is cut off halfway as an unreachable classifier", async (t) => {
  const { classifier } = await setup(t, (_req, res) => {
    res.writeHead(200, { "Content-Length": Buffer.byteLength(YES) });
    res.write(YES.slice(0, 10), () => res.destroy());
  });
  await assert.rejects(classifier.score(BODY, [ID]), { code: "network_error" });
});

it("refuses a pick that was not offered, and takes one that was", async (t) => {
  let choice = ID;
  const { classifier } = await setup(t, (_req, res) => {
    const admit = { type: "choice", choice, probabilities: { [ID]: 0.9, none: 0.1 } };
    res.end(JSON.stringify({ answers: { admit } }));
  });
  assert.equal((await classifier.scoreChoice(BODY, [ID])).get(ID), 0.9);
  choice = "c999";
  await assert.rejects(classifier.scoreChoice(BODY, [ID]), { code: "malformed_response" });
});
