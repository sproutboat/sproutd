// Runs test/concurrent-driver.ts against a daemon: bun test/concurrent-run.ts BASE_URL REQUESTS ROUNDS
// Prints one JSON line: { requests, failures }.
import { drive, startUpstream } from "./concurrent-driver";

const [base, requests = "40", rounds = "5"] = process.argv.slice(2);
const upstream = startUpstream();
try {
  const result = await drive({
    base: base!,
    upstream: `http://127.0.0.1:${upstream.port}`,
    requests: Number(requests),
    rounds: Number(rounds),
    clientSockets: true,
    limit: 24,
    store: true,
  });
  console.log(JSON.stringify(result));
} finally {
  upstream.stop(true);
}
