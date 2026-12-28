export class DeckError extends Error {}
/** The Topic's email changed in Fastmail. Reading it again cannot succeed until Review settles the change. */
export class DeckChanged extends DeckError {}
