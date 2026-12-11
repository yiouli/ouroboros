// Types for the JavaScript page template.
export const PAGE_SCHEMA: string;
export const FEEDBACK_SCHEMA: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function renderPage(doc: any, opts?: { local?: boolean }): string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function validatePage(doc: any): void;
export function isSettledCase(c: unknown): boolean;
export function pruneStaleEntries(entries: unknown, current: unknown): unknown;
