// Pi extension entry (Pi >= 1.8.0). Declared in package.json under
// "pi.extensions"; try it during development with:
//
//   pi -e <absolute path>/adapters/pi/index.js --remote full --remote-profile <name> --remote-cwd /srv/app
//
// This file is only glue: Pi's own tool factories, process execution and
// truncation APIs are injected into the adapter, which calls the public Windows
// CLI (bin/pi-remote) and nothing else. See adapters/pi/remote-exec.js for the
// --remote decision, adapters/pi/remote-full.js for the full tier and README.md
// for the contract.
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  truncateTail,
} from "@earendil-works/pi-coding-agent";

import { registerSilverPiRemote } from "./remote-exec.js";

export default function silverPiRemote(pi) {
  registerSilverPiRemote(pi, {
    exec: (command, args, options) => pi.exec(command, args, options),
    truncateTail,
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
    createReadToolDefinition,
    createWriteToolDefinition,
    createEditToolDefinition,
    createBashToolDefinition,
  });
}
