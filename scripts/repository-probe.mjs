import { setTimeout as sleep } from 'node:timers/promises';

// Only GitHub's explicit quota response can delay this check. The second
// attempt uses the same forced refresh and must pass the same assertions.
export async function readRepository(read, { waitForReset, onWait, wait = sleep }) {
  try {
    return await read();
  } catch (error) {
    const seconds = error.retry_after_seconds;
    if (!waitForReset || error.http_status !== 502 || error.code !== 'rate_limited' ||
        !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw error;
    onWait(seconds);
    await wait((seconds + 1) * 1000);
    return read();
  }
}
