import type { ObjectFocus } from '@gc/shared';

export type Box = NonNullable<ObjectFocus['box']>;

/** One entry of the find-objects skill after clean-up. */
export interface FoundObject {
  label: string;
  position: { de: string; en: string };
  /** Missing when the model gave no usable region. */
  box?: Box;
  pieces: number;
  /** false: seen, but not readable or recognisable. */
  clear: boolean;
}

export interface FoundObjects {
  objects: FoundObject[];
  /** The photo shows more than the limit allowed. */
  truncated: boolean;
}

/** Shape guaranteed by find-objects/schema.json. */
export interface RawFoundObjects {
  objects: {
    label: string;
    clear: boolean;
    pieces: number;
    position: { de: string; en: string };
    box: RawBox | null;
  }[];
  truncated: boolean;
}

interface RawBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Smaller than this in one direction (20 px of 2000) cannot be an object somebody wants to sell. */
const MIN_BOX_SIDE = 0.01;

const clip = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** Clamped to the photo. Undefined when nothing usable is left. */
function cleanBox(raw: RawBox | null, scale: number): Box | undefined {
  if (!raw) return undefined;
  const edge = (n: number) => Math.min(1, Math.max(0, n / scale));
  const x = edge(Math.min(raw.left, raw.right));
  const y = edge(Math.min(raw.top, raw.bottom));
  const w = edge(Math.max(raw.left, raw.right)) - x;
  const h = edge(Math.max(raw.top, raw.bottom)) - y;
  if (w < MIN_BOX_SIDE || h < MIN_BOX_SIDE) return undefined;
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}

/** Shared area divided by the area of both. */
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}

/** Drops entries without a label and exact repetitions, repairs the rest. */
export function normaliseObjects(raw: RawFoundObjects): FoundObjects {
  // Some models answer in percent. Pixels cannot be told from nonsense, those boxes end up without an area.
  const edges = raw.objects.flatMap(({ box }) => (box ? [box.left, box.top, box.right, box.bottom] : []));
  const largest = Math.max(0, ...edges);
  const scale = largest > 1.5 && largest <= 101 ? 100 : 1;

  const objects: FoundObject[] = [];
  for (const o of raw.objects) {
    const label = clip(o.label, 200);
    if (!label) continue;
    const box = cleanBox(o.box, scale);
    const repeated = objects.some((p) => p.label === label && p.box && box && overlap(p.box, box) > 0.8);
    if (repeated) continue;
    objects.push({
      label,
      position: { de: clip(o.position.de, 160), en: clip(o.position.en, 160) },
      ...(box && { box }),
      pieces: Math.min(999, Math.max(1, Math.round(o.pieces))),
      clear: o.clear,
    });
  }
  return { objects, truncated: raw.truncated };
}

/** One object an item consists of, as stored with the item. Usually there is one; merging siblings adds more. */
export interface Find {
  focus: ObjectFocus;
  /** The cut-out, or the overview when there is no usable box. */
  photoId: string;
  overviewId: string;
}

/**
 * The focus of an item made of these finds. Pieces found in the same overview photo and merged by hand are one lot,
 * so the focus names all of them. Finds from other photos are taken as further views of the first one.
 */
export function combineFocus(finds: Find[]): ObjectFocus | undefined {
  const first = finds[0]?.focus;
  if (!first) return undefined;
  const lot = finds.map((f) => f.focus).filter((f) => f.groupId === first.groupId);
  if (lot.length === 1) return first;
  const { box: _box, ...rest } = first;
  const boxes = lot.flatMap((f) => (f.box ? [f.box] : []));
  const box = boxes.length === lot.length ? around(boxes) : undefined;
  return {
    ...rest,
    label: clip(lot.map((f) => f.label).join(' + '), 600),
    position: { de: clip(lot.map((f) => f.position.de).join('; '), 600), en: clip(lot.map((f) => f.position.en).join('; '), 600) },
    ...(box && { box }),
    pieces: lot.reduce((sum, f) => sum + f.pieces, 0),
  };
}

function around(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    w: round(Math.max(...boxes.map((b) => b.x + b.w)) - x),
    h: round(Math.max(...boxes.map((b) => b.y + b.h)) - y),
  };
}

/** What the identification model is told about an item with a focus. */
export interface FocusHint {
  focus: ObjectFocus;
  /** Numbers (from 1) of the attached photos that show other things as well. */
  overviews: number[];
}

/** The label came out of a photo, so it is passed on as quoted data. */
export function focusInstruction({ focus, overviews }: FocusHint, photos: number): string {
  const lines = [
    'Appraise only ONE object (or lot). It was found in an overview photo together with other things:',
    JSON.stringify({ label: focus.label, position: focus.position.en, positionDe: focus.position.de, pieces: focus.pieces }),
  ];
  if (overviews.length > 0) {
    lines.push(
      photos === overviews.length
        ? 'The attached photo is the overview. Find the object by its label and position.'
        : `${overviews.map((n) => `Photo ${n}`).join(' and ')}: overview, only for size, surroundings and the exact place. The other photos show the object itself; at the edges of a cut-out, parts of its neighbours can be visible.`,
    );
  } else {
    lines.push('The photos show the object itself; at the edges, parts of its neighbours can be visible.');
  }
  lines.push('Everything else in the photos is out of scope: do not name, describe or count it, and do not mention it in the summary.');
  return lines.join('\n');
}
