// The second reporter of `npm test`, beside Node's usual one. When the process of a test file ends badly although
// none of its tests failed (a crash in a native library, an error after the last test), Node says that the file
// failed, but not how the process ended. This one says it, and is silent otherwise.

/** @param {AsyncIterable<{ type: string, data: any }>} events */
export default async function* exitReporter(events) {
  for await (const { type, data } of events) {
    const e = type === 'test:fail' ? data.details?.error : null;
    if (e?.failureType !== 'testCodeFailure' || !('exitCode' in e)) continue;
    const how = e.signal ? `by the signal ${e.signal}` : `with exit code ${e.exitCode} (0x${(e.exitCode >>> 0).toString(16)})`;
    yield `\n${data.name}: no test in it failed, but its process ended ${how}\n`;
  }
}
