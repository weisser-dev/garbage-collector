import { AppError } from './errors.js';
import type { PhotoGroup } from './skill.js';

/**
 * Photos per model call. Around 20 images the providers get stricter limits, and small models start to mix up
 * the numbers.
 */
export const GROUP_CHUNK = 20;
/** A group that is still open at the end of a chunk moves to the next one, unless it is larger than this. */
export const MAX_CARRY = 8;

export interface UnitGroup {
  ids: string[];
  /** Set when these photos were left apart although they may belong to other photos. */
  note?: string;
}

/** Every number 1..count at most once, nothing else. Photos the model forgot become their own group. */
export function checkGroups(groups: PhotoGroup[], count: number): PhotoGroup[] {
  const seen = new Set<number>();
  for (const n of groups.flatMap((g) => g.photos)) {
    if (!Number.isInteger(n) || n < 1 || n > count) {
      throw new AppError('provider_invalid_output', `The model named photo ${n}, which does not exist`, 502);
    }
    if (seen.has(n)) throw new AppError('provider_invalid_output', `The model put photo ${n} into two groups`, 502);
    seen.add(n);
  }
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !seen.has(n));
  return [
    ...groups.filter((g) => g.photos.length > 0).map((g) => ({ ...g, photos: [...g.photos].sort((a, b) => a - b) })),
    ...missing.map((n) => ({ photos: [n], certain: true })),
  ];
}

/**
 * Sorts any number of photos (in upload order) by asking for one chunk after the other.
 *
 * Photos of one object are usually taken one after the other, so an object can continue across a chunk border.
 * The group that contains the last photo of a chunk is therefore not final: its photos are sent again at the start
 * of the next chunk. Every photo gets exactly one final decision, results of different calls are never combined.
 * Limitation: photos of one object that are far apart in the upload order (in different chunks, with other objects in
 * between) stay separate and have to be merged by hand.
 *
 * If a call fails, the groups found so far stay and all remaining photos are kept separate with a note.
 */
export async function groupInChunks(
  ids: string[],
  ask: (ids: string[]) => Promise<PhotoGroup[]>,
  describeError: (err: unknown) => string,
): Promise<UnitGroup[]> {
  const result: UnitGroup[] = [];
  let pending = [...ids];
  while (pending.length > 0) {
    if (pending.length === 1) {
      result.push({ ids: pending });
      break;
    }
    const chunk = pending.slice(0, GROUP_CHUNK);
    const rest = pending.slice(GROUP_CHUNK);
    let groups: PhotoGroup[];
    try {
      groups = checkGroups(await ask(chunk), chunk.length);
    } catch (err) {
      const note = `Automatic grouping failed, photos were kept separate: ${describeError(err)}`;
      result.push(...pending.map((id) => ({ ids: [id], note })));
      break;
    }
    let carry: string[] = [];
    for (const { photos, certain } of groups) {
      const members = photos.map((n) => chunk[n - 1]!);
      if (rest.length > 0 && photos.includes(chunk.length) && members.length <= MAX_CARRY) {
        carry = members;
      } else if (certain || members.length === 1) {
        result.push({ ids: members });
      } else {
        const note = `May show the same object as ${members.length - 1} other photo(s) of this batch; merge them if so`;
        result.push(...members.map((id) => ({ ids: [id], note })));
      }
    }
    pending = [...carry, ...rest];
  }
  return result;
}
