/** Most entries kept per map or set of per-terminal state. */
export const MAX_TRACKED = 512;

/** Set `key` as the newest entry of `map`, dropping the oldest ones beyond `MAX_TRACKED`. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= MAX_TRACKED) break;
    map.delete(oldest);
  }
}

/** Add `key` as the newest member of `set`, dropping the oldest ones beyond `MAX_TRACKED`. */
export function addBounded<K>(set: Set<K>, key: K): void {
  set.delete(key);
  set.add(key);
  for (const oldest of set) {
    if (set.size <= MAX_TRACKED) break;
    set.delete(oldest);
  }
}
