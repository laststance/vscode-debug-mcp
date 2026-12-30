/**
 * Puts a time limit on a debug adapter request, because an adapter may never answer while its page is blocked.
 * {@link DebugController} calls it when it reads page URLs and thread states.
 *
 * @param promise - Work to wait for. It keeps running after the time limit.
 * @param timeoutMs - Time limit in milliseconds.
 * @returns
 * - the value of `promise` when it settles in time
 * - `undefined` when the time limit passes first
 * @throws Whatever `promise` rejects with before the time limit.
 * @example
 * await withTimeout(Promise.resolve(1), 100) // => 1
 * await withTimeout(new Promise(() => {}), 100) // => undefined
 */
export async function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeLimit = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeLimit]);
  } finally {
    clearTimeout(timer);
  }
}
