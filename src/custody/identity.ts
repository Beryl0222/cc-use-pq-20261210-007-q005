import type { Event } from "../intake/records.js";
import { sorted } from "./shape.js";

/**
 * A paper tag carries a printed label number (`ticket`). The same stock of
 * paper tags is reused across consecutive shifts and numbering restarts at
 * the beginning of each issuing shift, so a label number is only unique
 * inside one original issuance.
 *
 * A physical bag ("箱") is therefore identified by the exact original tag
 * document coordinates recorded by the intake books: issuing outlet, issuing
 * shift and the tag document's registration serial, plus the body digest of
 * the original tag frame as the immutable basis (原签依据).
 */
export interface BagOrigin {
  outlet: string;
  shift: string;
  serial: string;
}

export interface BagIdentity extends BagOrigin {
  /** Printed paper-tag number; may repeat in a later shift. */
  ticket: string;
  /** Stable composite key of the original tag document. */
  bagId: string;
  /** SHA-256 of the original tag frame's JSON body. */
  tagHash: string;
}

export function bagIdOf(origin: BagOrigin): string {
  return origin.outlet + "/" + origin.shift + "/" + origin.serial;
}

export function identityOf(tag: Extract<Event, { kind: "tag" }>): BagIdentity {
  return {
    ticket: tag.ticket,
    outlet: tag.outlet,
    shift: tag.shift,
    serial: tag.serial,
    tagHash: tag.citation.hash,
    bagId: bagIdOf(tag),
  };
}

export function compareBagIdentity(a: { ticket: string; bagId: string },
  b: { ticket: string; bagId: string }): number {
  return sorted(a.ticket, b.ticket) || sorted(a.bagId, b.bagId);
}

/**
 * Resolve a staff-supplied selector (CLI / trace options) against the
 * identities of the same label number. Every field is optional; when several
 * fields are given they must all match. Returns the matching identities.
 */
export function selectBags<T extends BagIdentity>(bags: readonly T[],
  selector: { shift?: string; outlet?: string; serial?: string; tag?: string; bagId?: string }): T[] {
  return bags.filter(bag =>
    (!selector.shift || bag.shift === selector.shift) &&
    (!selector.outlet || bag.outlet === selector.outlet) &&
    (!selector.serial || bag.serial === selector.serial) &&
    (!selector.tag || bag.tagHash === selector.tag) &&
    (!selector.bagId || bag.bagId === selector.bagId));
}
