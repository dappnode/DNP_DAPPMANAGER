import { logs } from "@dappnode/logger";

/**
 * Same time a single docker compose command is allowed to run, see `shell()`
 */
const defaultMaxWaitMs = 15 * 60 * 1000;

/** Thrown instead of waiting, when the caller asked not to wait */
export class ComposeBusyError extends Error {}

/** In-process lock: operation in progress by composePath */
const composeLocks = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` while no other operation runs for the same composePath.
 *
 * `fn` must not call `withComposeLock` for the same composePath, nor any function
 * that does: it would wait for itself until `maxWaitMs`.
 *
 * @param waitIfBusy If false, throws right away if there is an operation in progress
 * @param maxWaitMs Throws if the operations in progress take longer
 */
export async function withComposeLock<T>(
  composePath: string,
  fn: () => Promise<T>,
  { waitIfBusy = true, maxWaitMs = defaultMaxWaitMs }: { waitIfBusy?: boolean; maxWaitMs?: number } = {}
): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  let operationInProgress = composeLocks.get(composePath);
  if (operationInProgress && waitIfBusy) logs.info(`Waiting for the operation in progress for ${composePath}`);

  // Another waiter may take the lock first when it's released, so check it again after each wait.
  // There must be no `await` between the last check and taking the lock
  while (operationInProgress) {
    if (!waitIfBusy) throw new ComposeBusyError(`Another operation is in progress for ${composePath}`);
    if (!(await settlesBefore(operationInProgress, deadline)))
      throw Error(
        `Another operation is still in progress for ${composePath} after waiting ${Math.round(maxWaitMs / 1000)} seconds. Try again later`
      );
    operationInProgress = composeLocks.get(composePath);
  }

  const operation = fn();
  composeLocks.set(composePath, operation);
  try {
    return await operation;
  } finally {
    composeLocks.delete(composePath);
  }
}

/**
 * Returns true once the promise settles, or false if it does not before the deadline
 */
async function settlesBefore(promise: Promise<unknown>, deadline: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(deadline - Date.now(), 0));
  });
  // An error of the operation is for the caller that started it
  const settled = promise.then(
    () => true,
    () => true
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
