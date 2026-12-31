// Caps on client metadata. Registration (DCR) is anonymous and its rows are
// kept, and a published document (CIMD) comes from anyone: what one client
// can make this server store or show is bounded the same way for both.
export const MAX_CLIENT_NAME = 100;
export const MAX_LIST_ENTRIES = 10;
export const MAX_FIELD_LENGTH = 2048;
/** One stored registration in all, as JSON. The largest real one is under 500 bytes. */
export const MAX_CLIENT_BYTES = 8 * 1024;

// How many registrations a day. The busiest normal day of the hosted instance
// had four; claude.ai and ChatGPT come from a few shared addresses, so one
// address gets far more than one person needs. Clients with a published
// document (Claude, ChatGPT, Codex) do not register at all.
export const REGISTRATIONS_PER_ADDRESS_PER_DAY = 50;
export const REGISTRATIONS_PER_DAY = 500;

/**
 * Refused OAuth requests that leave a trace, an hour. Anyone can send one and
 * each trace is a database row; a busy normal hour has under ten.
 */
export const REFUSALS_TRACED_PER_HOUR = 100;
