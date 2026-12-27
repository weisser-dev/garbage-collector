import type { Item } from '@gc/shared';

/** Runs a server action for the open item; errors are shown by the screen. Resolves to false on failure. */
export type Run = (action: () => Promise<Item | void>) => Promise<boolean>;
