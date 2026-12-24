/** Calls a function of the caller. An exception in it is logged, and does not change the upload. */
export function notify<T>(callback: ((value: T) => void) | undefined, value: T): void {
  try {
    callback?.(value);
  } catch (error) {
    console.error(error);
  }
}
