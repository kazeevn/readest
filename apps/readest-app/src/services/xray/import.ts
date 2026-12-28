import * as CFI from 'foliate-js/epubcfi.js';
import { z } from 'zod';
import type { XRayBatch } from './store';
import { XRAY_ENTITY_TYPES } from './types';

// Both the batch boundary and the quotation links are points, never ranges.
const point = z.string().refine((value) => {
  try {
    const parts = CFI.parse(value);
    return (
      Array.isArray(parts) &&
      parts.length >= 2 &&
      parts.every((path) => path.length > 0) &&
      CFI.toString(parts) === value
    );
  } catch {
    return false;
  }
});
const text = z.string().trim().min(1);
const quotes = z.array(z.object({ text, cfi: point }));
const entity = z.object({
  name: text,
  type: z.enum(XRAY_ENTITY_TYPES),
  aliases: z.array(text),
  description: z.string(),
  gender: z.enum(['male', 'female']).optional(),
  facts: z.array(z.object({ key: text, value: text })),
  quotes,
});
const batch = z.object({
  position: z.number().int().positive(),
  endCfi: point,
  data: z.object({
    entities: z.array(entity),
    relationships: z.array(z.object({ source: text, type: text, target: text, quotes })),
    events: z.array(z.object({ summary: text, quotes })),
  }),
});
const file = z.object({ bookHash: text, batches: z.array(batch).min(1) });

/** Validate the whole file before opening a write transaction. Spoiler filtering
 * searches by CFI in position order, so both orders must agree. */
export const parseXRayFile = (
  content: string,
): { bookHash: string; batches: XRayBatch[] } | null => {
  try {
    const { bookHash, batches } = file.parse(JSON.parse(content));
    let hasContent = false;
    for (const [i, current] of batches.entries()) {
      const previous = batches[i - 1];
      if (
        previous &&
        (current.position <= previous.position || CFI.compare(current.endCfi, previous.endCfi) <= 0)
      )
        return null;
      const { entities, relationships, events } = current.data;
      if (entities.length || relationships.length || events.length) hasContent = true;
    }
    return hasContent ? { bookHash, batches } : null;
  } catch {
    return null;
  }
};
