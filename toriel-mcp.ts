// toriel-mcp: an MCP server over stdio that talks to the toriel daemon, so
// an external app (Claude Desktop, an editor, anything that speaks MCP) can
// list sessions and create one pre-populated with context. Launched by the
// client; there is nothing to configure. Run `bin/toriel-mcp` or
// `node toriel-mcp.ts`.
import { createTorielHandler } from "./src/mcp-toriel.ts";
import { handleRpcMessage } from "./src/mcp-rpc.ts";
import { connectDaemon } from "./src/bridge/daemon-client.ts";
import { SOCK } from "./src/config.ts";

const SERVER_INFO = { name: "toriel", version: "0.1.0" };

const port = await connectDaemon(SOCK);
const handler = createTorielHandler(port);

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  for (;;) {
    const idx = buf.indexOf("\n");
    if (idx === -1) {
      break;
    }
    const line = buf.slice(0, idx).trimEnd();
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      void answer(line);
    }
  }
});
process.stdin.on("end", () => {
  port.close();
  process.exit(0);
});

async function answer(line: string): Promise<void> {
  const response = await handleRpcMessage(line, handler, SERVER_INFO);
  if (response !== null) {
    process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

// the daemon client's errors are answered to the caller as tool errors; a
// dead socket ends the server (the client restarts it)
port.onClose(() => process.exit(0));
