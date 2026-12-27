const C = require("../protocol/converters");

// LSP DiagnosticSeverity and DiagnosticTag. The numbering stops here: the
// linter contract takes semantic strings, the same way it takes "error" rather
// than 1.
const SEVERITIES = {
  1: "error",
  2: "warning",
  3: "info",
  4: "hint",
};

// LSP leaves an omitted severity to the client. Treat it as an error: a server
// that omits the field is not saying "this is minor", and under-reporting a
// real problem is the worse failure. vscode-languageclient does the same, so
// this is what server authors test against.
const DEFAULT_SEVERITY = "error";

// The path the editor knows the file by, not the one the server spelled it
// with. Pyright and tsserver answer with a lowercase drive letter where the
// editor has an upper-case one, and every consumer compares this against
// `editor.getPath()` — the diagnostics view filtering to the active file, the
// gutter deciding which editor to draw in. Handing over the server's spelling
// means the diagnostics arrive, are stored, and are never shown anywhere.
const pathFor = (uri) => {
  try {
    return C.uriToPath(uri) ? C.uriKey(uri) : null;
  } catch {
    // A URI this platform cannot resolve belongs to no editor.
    return null;
  }
};

const validPosition = (position) =>
  position &&
  Number.isFinite(position.line) &&
  Number.isFinite(position.character) &&
  position.line >= 0 &&
  position.character >= 0;

const validRange = (range) =>
  validPosition(range?.start) &&
  validPosition(range?.end) &&
  (range.end.line > range.start.line ||
    (range.end.line === range.start.line && range.end.character >= range.start.character));

const relatedInformationFor = (diagnostic) => {
  if (!Array.isArray(diagnostic.relatedInformation)) return [];
  return diagnostic.relatedInformation.flatMap((item) => {
    if (typeof item?.message !== "string" || typeof item?.location?.uri !== "string") return [];
    const { uri, range } = item.location;
    const file = pathFor(uri);
    // Only a decoded local file and a real source range can be navigated.
    // Other URI schemes remain text; no path or zero-based position is guessed.
    return file && validRange(range)
      ? [{ message: item.message, location: { file, position: C.rangeFromLsp(range) } }]
      : [{ message: item.message, uri }];
  });
};

const relatedDescription = (item) => {
  const location = item.location;
  const target = location
    ? `${location.file}:${location.position[0][0] + 1}:${location.position[0][1] + 1}`
    : item.uri;
  return `${target}: ${item.message}`;
};

const toMessage = (diagnostic, location) => {
  const source = typeof diagnostic.source === "string" ? diagnostic.source : undefined;
  const code =
    typeof diagnostic.code === "string" || Number.isFinite(diagnostic.code)
      ? diagnostic.code
      : undefined;
  const sourceAndCode = [source, code]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(": ");
  const relatedInformation = relatedInformationFor(diagnostic);
  const related = relatedInformation.map(relatedDescription).join("\n");
  // Each known tag adds one marker. Treat the protocol array as flags.
  const tags = [];
  if (Array.isArray(diagnostic.tags)) {
    if (diagnostic.tags.includes(1)) tags.push("unnecessary");
    if (diagnostic.tags.includes(2)) tags.push("deprecated");
  }
  return {
    // `??`, not `||`: only an absent or unrecognized severity takes the
    // default, and it does not depend on "" or 0 never appearing.
    severity: SEVERITIES[diagnostic.severity] ?? DEFAULT_SEVERITY,
    tags: tags.length ? tags : undefined,
    location,
    excerpt: diagnostic.message,
    ...(code !== undefined ? { code } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(relatedInformation.length ? { relatedInformation } : {}),
    // The plain long form remains useful to older consumers and clipboard/MCP
    // output. Structured renderers use the fields above instead of repeating it.
    description: [sourceAndCode, related].filter(Boolean).join("\n\n") || undefined,
    url: diagnostic.codeDescription?.href,
  };
};

function fileLocation(file, range, buffer) {
  const location = { file, position: C.rangeFromLsp(range) };
  if (buffer) location.buffer = buffer;
  return location;
}

exports.toLinterMessages = (uri, diagnostics = [], { buffer } = {}) => {
  const filePath = pathFor(uri);
  if (!filePath) return { filePath: null, messages: [] };
  return {
    filePath,
    messages: diagnostics.map((diagnostic) =>
      toMessage(diagnostic, fileLocation(filePath, diagnostic.range, buffer)),
    ),
  };
};

// Keep conversion outside the final publication task for large file reports.
// The caller owns validity: a newer report or an edit can retire this work at
// any yield without exposing a partially converted list.
exports.toLinterMessagesAsync = async (
  uri,
  diagnostics = [],
  { signal, isCurrent = () => true, buffer } = {},
) => {
  const filePath = pathFor(uri);
  const current = () => !signal?.aborted && isCurrent();
  if (!current()) return null;
  if (!filePath) return { filePath: null, messages: [] };
  const messages = [];
  await new Promise((resolve) => setImmediate(resolve));
  let deadline = performance.now() + 4;
  for (let index = 0; index < diagnostics.length; index++) {
    if ((index & 31) === 0 && !current()) return null;
    const diagnostic = diagnostics[index];
    messages.push(toMessage(diagnostic, fileLocation(filePath, diagnostic.range, buffer)));
    if ((index & 31) === 31 && performance.now() >= deadline && index + 1 < diagnostics.length) {
      await new Promise((resolve) => setImmediate(resolve));
      deadline = performance.now() + 4;
    }
  }
  return current() ? { filePath, messages } : null;
};

// A cell's diagnostics land against the notebook: `file` is the .ipynb path,
// `cell` the 1-based index over the notebook's full cell list (markdown
// included), and the position stays cell-relative — the shape jupyter-view's
// linter adapter projects onto cell buffers, and the same one project scans
// emit. Deliberately no `location.buffer`: split views give the
// same cell different buffers, and naming one would tie the message to one
// view.
exports.toNotebookLinterMessages = ({ notebookPath, cellIndex }, diagnostics = []) => ({
  filePath: notebookPath,
  messages: diagnostics.map((diagnostic) =>
    toMessage(diagnostic, {
      file: notebookPath,
      cell: cellIndex + 1,
      position: C.rangeFromLsp(diagnostic.range),
    }),
  ),
});
