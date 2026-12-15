import { onScopeDispose, ref, shallowRef } from "vue";

export interface Page<T> {
  items: T[];
  next?: () => Promise<Page<T>>;
}

/** A new feed invalidates any pending requests. Continuations merge by item identity. */
export function usePages<T, P extends Page<T> = Page<T>>(key: (item: T) => string) {
  const items = shallowRef<T[]>([]);
  const first = shallowRef<P>();
  const next = shallowRef<Page<T>["next"]>();
  const loading = ref(false);
  const failed = ref(false);
  const emptyPages = ref(0);
  let generation = 0;
  let pending: Promise<void> | undefined;

  function reset() {
    generation++;
    items.value = [];
    first.value = undefined;
    next.value = undefined;
    loading.value = false;
    failed.value = false;
    emptyPages.value = 0;
    pending = undefined;
  }

  function request(load: () => Promise<Page<T>>, initial: boolean) {
    const current = generation;
    loading.value = true;
    failed.value = false;
    return load()
      .then(page => {
        if (generation !== current) return;
        const merged = new Map(items.value.map(item => [key(item), item]));
        for (const item of page.items) merged.set(key(item), item);
        emptyPages.value = merged.size === items.value.length ? emptyPages.value + 1 : 0;
        items.value = [...merged.values()];
        next.value = page.next;
        if (initial) first.value = page as P;
      })
      .catch(() => {
        if (generation === current) failed.value = true;
      })
      .finally(() => {
        if (generation !== current) return;
        loading.value = false;
        pending = undefined;
      });
  }

  function begin(load: () => Promise<P>) {
    reset();
    pending = request(load, true);
    return pending;
  }

  function more() {
    if (pending) return pending;
    if (next.value) pending = request(next.value, false);
    return pending;
  }

  onScopeDispose(reset);
  return { items, first, next, loading, failed, emptyPages, begin, more, reset };
}
