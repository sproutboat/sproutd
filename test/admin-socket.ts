// The daemon's admin socket: one request is a set of newline-terminated lines, the answer is what it
// writes back. Bun's `socket.end()` closes the read side before the daemon's answer arrives (the daemon
// replies and then waits for more commands), so the lines are written and the answer is read until the
// socket has been quiet for a moment; Python's scripts half-closed the socket and read to EOF instead.
// Every command answers, so quiet means the reply is complete; a reply that never comes does not hang.
import net from "node:net";

export const adminSocket = (path: string, ...lines: string[]): Promise<string> =>
  new Promise<string>((done) => {
    const sock = net.connect(path);
    let data = "", settled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (idle) clearTimeout(idle);
      sock.destroy();
      done(data.trim());
    };
    const heard = (chunk: Buffer | string) => {
      data += chunk.toString();
      if (idle) clearTimeout(idle);
      idle = setTimeout(finish, 200);  // the daemon does not close after an answer
    };
    sock.on("data", heard);
    sock.on("close", finish);
    sock.on("error", finish);
    sock.on("connect", () => sock.write(lines.map((l) => l + "\n").join("")));
    setTimeout(finish, 30000);
  });
