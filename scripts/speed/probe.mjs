/** Loaded into the CLI with --import: counts what it asks Chrome, per tool call. Prints to stderr. */
import { pathToFileURL } from "node:url";

const { CdpConnection } = await import(pathToFileURL(process.env.SPEED_CDP).href);
const real = CdpConnection.prototype.send;
const seen = new Map();
CdpConnection.prototype.send = function (method, ...rest) {
  const from = performance.now();
  const work = real.call(this, method, ...rest);
  const note = () => {
    const one = seen.get(method) ?? { n: 0, ms: 0 };
    one.n++;
    one.ms += performance.now() - from;
    seen.set(method, one);
  };
  work.then(note, note);
  return work;
};
process.on("exit", () => process.stderr.write(`CDP ${JSON.stringify([...seen].sort((a, b) => b[1].ms - a[1].ms).map(([m, v]) => [m, v.n, Math.round(v.ms)]))}\n`));
