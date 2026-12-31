// The cases that every client of the classifier service must pass, run against lib/decision-classifier.mjs.
import { testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { testSystemOneClient } from "../shared/systemone-client/index.mjs";
import { connect } from "./systemone-adapter.mjs";

// The shared cases make their folders themselves, in the system's temporary folder. For this file that is one folder
// of the helper, which goes when the file ends, whatever happened in it. The name is short because a Unix socket path is.
process.env.TMPDIR = tempDir("p-");

// The inherited socket is one connection for the whole life of the client, and it is open before the client starts.
// decision-classifier-fd.test.mjs cancels a search over it and gives the client a closed one.
const oneConnection = "the case sends another request after the first one, which this connection cannot carry";
const connected = "the case takes the socket away, but this client is given a connection and never opens one";

testSystemOneClient({
  name: "the decision classifier",
  connect: (options) => connect(options, testSignal()),
  cannot: {
    "cancel-over-socket": oneConnection,
    "cancel-during-answer-over-socket": oneConnection,
    "nobody-at-socket": connected,
    "socket-missing": connected,
  },
});
