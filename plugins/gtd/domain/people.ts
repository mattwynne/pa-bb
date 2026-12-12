// What GTD reads from a person's profile copy, without any outside service.

// Permit short public affiliations and exclude prose, contacts and identifiers.
export function bioAffiliation(bio: string | undefined) {
  if (!bio) return;
  const text = bio.replace(/\S*(?:@|:\/\/)\S*/g, ' ').replace(/\s+/g, ' ');
  const names = text.matchAll(/(?<!\p{L})(?:[\p{Lu}][\p{L}’'-]+\s+(?:(?:of|the|and|for|&)\s+)?){1,6}(?:Council|University|College|Institute|Foundation|Association|Society|Museum|Gallery|Committee|Commission|Corporation|Group|Company|Lab|Bank|Hospital|Robotics|Studio|Partners|Ltd\.?|Inc\.?)(?!\p{L})/gu);
  for (const match of names) {
    const name = match[0].trim();
    if (name.length <= 120) return name.replace(/^(?:The|At)\s+/, '');
  }
  const namedEmployer = /\b(?:works at|founded|leads|(?:director|partner|professor|researcher|founder|CEO) (?:of|at)) (?:the )?([\p{Lu}][\p{L}’'-]*(?: [\p{Lu}][\p{L}’'-]*){0,5})(?![\p{L}’'-])/u.exec(text)?.[1];
  if (namedEmployer && namedEmployer.length <= 120) return namedEmployer;
}

/**
 * A bio save not saved that the same draft may make again: nothing was written and the note is as it was drafted from. A
 * changed note or an expired draft can never be saved, and an unconfirmed save is not offered again.
 */
export const bioRetryable = (saved: { outcome: string; reason?: string }) =>
  saved.outcome === 'not_saved' && saved.reason !== 'changed' && saved.reason !== 'expired';
