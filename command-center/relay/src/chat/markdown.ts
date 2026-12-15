/** The characters Markdown or a chat tool's Markdown reads as markup, each escaped with a backslash. */
const MARKUP = /[\\`*_~[\]<>|#]/g;

/** Escapes text, such as a name, so a messenger shows it as written inside the command center's Markdown. */
export const escapeMarkdown = (text: string): string => text.replace(MARKUP, (c) => `\\${c}`);
