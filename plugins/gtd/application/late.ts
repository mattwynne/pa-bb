/** A port that is built after the operations that use it. Using it before it is bound throws; it never does nothing. */
export function late<T>(name: string) {
  let value: T | undefined;
  return {
    bind(bound: T) { value = bound; },
    get(): T {
      if (value === undefined) throw new Error(`GTD ${name} was used before it was bound.`);
      return value;
    },
  };
}
