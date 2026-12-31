// The cases that every client of the classifier service must pass, run against lib/decision-classifier.mjs.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { testSystemOneClient } from "../shared/systemone-client/index.mjs";
import { connect } from "./systemone-adapter.mjs";

// The shared cases make their folders themselves, in the system's temporary folder. For this file that is one folder
// of the helper, which goes when the file ends, whatever happened in it. It stands directly in /tmp, because a Unix
// socket path is short. In a long folder the cases would put their sockets elsewhere.
const storage = tempDir("/tmp/p-");
process.env.TMPDIR = storage;

// The inherited socket is one connection for the whole life of the client, and it is open before the client starts.
// decision-classifier-fd.test.mjs cancels a search over it and gives the client a closed one.
const oneConnection = "the case sends another request after the first one, which this connection cannot carry";
const connected = "the case takes the socket away, but this client is given a connection and never opens one";

testSystemOneClient({
  name: "the decision classifier",
  connect(options) {
    for (const path of [options.folder, options.socketPath ?? options.folder]) {
      assert.ok(path.startsWith(realpathSync(storage) + sep), `${path} is outside the helper's folder`);
    }
    return connect(options, testSignal());
  },
  cannot: {
    "cancel-over-socket": oneConnection,
    "cancel-during-answer-over-socket": oneConnection,
    "nobody-at-socket": connected,
    "socket-missing": connected,
  },
});
