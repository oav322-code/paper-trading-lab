import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";

/**
 * Server-Sent Events tail of data/trade-watch.log. Sends the last lines on
 * connect, then appended lines as the file grows (poll-based — fs.watch on
 * macOS misses appends from other processes often enough to be unreliable).
 */

const LOG_FILE = path.resolve("data", "trade-watch.log");
const POLL_MS = 1000;

export function streamLog(res: ServerResponse, initialLines = 100): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  let offset = 0;
  if (fs.existsSync(LOG_FILE)) {
    const text = fs.readFileSync(LOG_FILE, "utf8");
    offset = Buffer.byteLength(text);
    const tail = text.split("\n").filter((l) => l.trim()).slice(-initialLines);
    res.write(`data: ${JSON.stringify({ lines: tail, reset: true })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({ lines: ["(data/trade-watch.log does not exist yet)"], reset: true })}\n\n`);
  }

  const timer = setInterval(() => {
    try {
      if (!fs.existsSync(LOG_FILE)) return;
      const size = fs.statSync(LOG_FILE).size;
      if (size < offset) offset = 0; // truncated/rotated — start over
      if (size === offset) {
        res.write(": keepalive\n\n");
        return;
      }
      const fd = fs.openSync(LOG_FILE, "r");
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      offset = size;
      const lines = buf.toString().split("\n").filter((l) => l.trim());
      if (lines.length > 0) res.write(`data: ${JSON.stringify({ lines, reset: false })}\n\n`);
    } catch {
      /* keep streaming; a failed poll is retried next tick */
    }
  }, POLL_MS);

  res.on("close", () => clearInterval(timer));
}
