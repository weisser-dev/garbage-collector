import { defineConfig } from 'vitest/config';

// Vitest 5 targets Node 22 and uses Map.groupBy to print failures; Node 20 does not have it yet.
if (!('groupBy' in Map)) {
  Object.assign(Map, {
    groupBy<T, K>(items: Iterable<T>, key: (item: T, index: number) => K) {
      const groups = new Map<K, T[]>();
      let index = 0;
      for (const item of items) {
        const k = key(item, index++);
        const group = groups.get(k);
        if (group) group.push(item);
        else groups.set(k, [item]);
      }
      return groups;
    },
  });
}

export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
