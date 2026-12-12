const WINDOW_SIZE = 256;

// Match the ASCII word characters and dollar sign used by the LSP fallback.
function isIdentifierCharacter(code) {
  return (
    code === 36 ||
    code === 95 ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

module.exports = function identifierAt(buffer, { row, column }, { includeName = false } = {}) {
  const length = buffer.lineLengthForRow(row);
  if (length == null)
    return {
      range: [
        [row, column],
        [row, column],
      ],
      name: null,
    };

  let start = Math.max(0, Math.min(length, Math.trunc(column) || 0));
  let end = start;
  const parts = includeName ? [] : null;

  while (start > 0) {
    const windowStart = Math.max(0, start - WINDOW_SIZE);
    const text = buffer.getTextInRange([
      [row, windowStart],
      [row, start],
    ]);
    let offset = text.length;
    while (offset > 0 && isIdentifierCharacter(text.charCodeAt(offset - 1))) offset--;
    if (offset < text.length) parts?.push(text.slice(offset));
    start -= text.length - offset;
    if (start > windowStart) break;
  }
  parts?.reverse();

  while (end < length) {
    const windowEnd = Math.min(length, end + WINDOW_SIZE);
    const text = buffer.getTextInRange([
      [row, end],
      [row, windowEnd],
    ]);
    let offset = 0;
    while (offset < text.length && isIdentifierCharacter(text.charCodeAt(offset))) offset++;
    if (offset > 0) parts?.push(text.slice(0, offset));
    end += offset;
    if (end < windowEnd) break;
  }

  return {
    range: [
      [row, start],
      [row, end],
    ],
    name: parts?.length ? parts.join("") : null,
  };
};
