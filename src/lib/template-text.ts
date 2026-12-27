/** Rules for a message template's text, used while typing and again on the server. Pure. */

export const TEMPLATE_TEXT_MAX = 1024;

/** What is wrong with the text, in words for the owner; null when Meta's rules are met. */
export function checkTemplateText(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "Write the message.";
  if (text.length > TEMPLATE_TEXT_MAX) return `The message can be at most ${TEMPLATE_TEXT_MAX} characters.`;
  const names = text.split("{name}").length - 1;
  if (names > 1) return "Use {name} only once.";
  if (/[{}]/.test(text.replaceAll("{name}", "").replaceAll("{shop}", ""))) return "Only {name} and {shop} can be used in curly brackets.";
  if (names) {
    // Meta refuses a blank at the very start or end, punctuation aside.
    const bare = text.replace(/^[^\p{L}\p{N}{]+|[^\p{L}\p{N}}]+$/gu, "");
    if (bare.startsWith("{name}")) return "Start with a word before {name}, for example \"Hi {name}\".";
    if (bare.endsWith("{name}")) return "Add some words after {name}.";
    if (text.replace("{name}", "").split(/\s+/).filter(Boolean).length < 4) return "Write a little more: Meta refuses very short messages with a name in them.";
  }
  return null;
}

/** {name} becomes Meta's {{1}}. */
export function toMetaBody(text: string): { body: string; blanks: number } {
  return { body: text.replace("{name}", "{{1}}"), blanks: text.includes("{name}") ? 1 : 0 };
}
