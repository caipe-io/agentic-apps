/** Emit plain text in both Markdown paragraphs and GFM table cells. */
export function escapeMarkdown(value) {
  const entity = (character) => `&#${character.charCodeAt(0)};`;
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .replace(/[&<>\\`*_{}\[\]|~]/g, entity)
    .replace(/^[#=+!-]/, entity)
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, (_, number, delimiter) => number + entity(delimiter));
}
