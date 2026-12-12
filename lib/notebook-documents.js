const { CompositeDisposable } = require("lumine");
const Budget = require("./document-budget");
const { prepareMessage, TextLength, MAX_MESSAGE_UNITS } = require("./message-budget");
const C = require("./converters");
const { languageIdForEditor } = require("./language-ids");
const { matchesLspGlob } = require("./lsp-glob");
const { sameSource } = require("./notebook-diagnostic-source");

// LSP 3.17 notebook document sync. A notebook opens once per capable session:
// the notebook document plus one text document per synced cell, each under a
// `vscode-notebook-cell:` URI. Cells are their own documents, so positions on
// both sides of the wire are cell-relative — identity, no mapping layer.
//
// Only code cells whose language matches the server's `notebookSelector` are
// synced (mirroring vscode-languageclient); markup cells stay in the bridge
// descriptor because the 1-based cell numbers diagnostics carry count the
// notebook's full cell list, but they never reach a server. A session whose
// server advertises no `notebookDocumentSync` never sees the notebook at all —
// and `sessionsForEditor` only answers with sessions holding the cell
// document, which is what keeps such servers from ever being asked about one.

const NOTEBOOK_CELL_KIND = { markup: 1, code: 2 };
const cellTextLength = (cell) => cell.textSource?.length ?? cell.text?.length ?? 0;

// Whether these sync options cover a notebook of this type with any of these
// cell languages. Handles both published shapes: ruff's cells-only selector
// and basedpyright's notebook-plus-cells selector.
function notebookFilterMatches(filter, { notebookType, filePath }) {
  if (typeof filter === "string") return filter === "*" || filter === notebookType;
  if (!filter || typeof filter !== "object") return false;
  if (filter.notebookType && filter.notebookType !== "*" && filter.notebookType !== notebookType)
    return false;
  if (filter.scheme && filter.scheme !== "*" && filter.scheme !== "file") return false;
  return !filter.pattern || matchesLspGlob(filePath, filter.pattern);
}

function matchingNotebookSelectors(syncOptions, context) {
  const selectors = syncOptions?.notebookSelector;
  if (!Array.isArray(selectors) || !selectors.length) return [];
  return selectors.filter(
    (entry) => entry?.notebook === undefined || notebookFilterMatches(entry.notebook, context),
  );
}

function notebookSyncMatches(syncOptions, context) {
  const entries = matchingNotebookSelectors(syncOptions, context);
  return entries.some(
    (entry) =>
      entry.cells === undefined ||
      (Array.isArray(entry.cells) &&
        entry.cells.some(
          (cell) => cell?.language === "*" || context.cellLanguageIds.includes(cell?.language),
        )),
  );
}

// The languages a selector accepts, or null for "every cell of the notebook".
function selectorLanguages(syncOptions, context) {
  const entries = matchingNotebookSelectors(syncOptions, context);
  const languages = new Set();
  for (const entry of entries) {
    if (entry.cells === undefined) return null;
    for (const cell of entry.cells || []) {
      if (cell?.language === "*") return null;
      if (cell?.language) languages.add(cell.language);
    }
  }
  return languages;
}

// One contiguous splice covering the difference between two id orders, plus
// which ids entered and left. A type flip falls out naturally: the id leaves
// one projection and enters the other.
function diffCellOrder(previousIds, nextIds) {
  const previousSet = new Set(previousIds);
  const nextSet = new Set(nextIds);
  const added = nextIds.filter((id) => !previousSet.has(id));
  const removed = previousIds.filter((id) => !nextSet.has(id));
  let start = 0;
  const shortest = Math.min(previousIds.length, nextIds.length);
  while (start < shortest && previousIds[start] === nextIds[start]) start++;
  let previousEnd = previousIds.length;
  let nextEnd = nextIds.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previousIds[previousEnd - 1] === nextIds[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }
  const changed = previousEnd > start || nextEnd > start;
  return {
    changed,
    splice: { start, deleteCount: previousEnd - start, ids: nextIds.slice(start, nextEnd) },
    added,
    removed,
  };
}

class NotebookRecord {
  constructor(manager, { filePath, notebookType, metadata, show }) {
    this.manager = manager;
    this.filePath = filePath;
    this.notebookType = notebookType;
    this.metadata = metadata;
    this.show = show;
    this.uri = C.pathToUri(filePath);
    this.version = 1;
    this.cells = [];
    this.cellVersions = new Map();
    this.cellUris = new Map();
    // cellId -> { editor, subscription } for the buffer driving content sync.
    this.contentSync = new Map();
    // cellId -> the editors registered for routing.
    this.routedEditors = new Map();
    // session -> { ids: Set<cellId>, save: boolean }
    this.sessionState = new Map();
    // Adapters currently serving this notebook: added when a session opens
    // it, removed when that session stops or fails. Consumers read actual
    // notebook coverage, so it must go empty when diagnostics can no longer
    // arrive through those sessions.
    this.attachedAdapters = new Set();
    this.updatePromise = null;
    this.disposed = false;
    this.transportBudget = { available: true };
    this.projectedLengths = new Map();
  }

  cellVersion(cellId) {
    return this.cellVersions.get(cellId) ?? 1;
  }

  // A session can see a projection of the notebook's cells, so a logical
  // change may advance one server without producing a notification for
  // another. Keep the last notebook version actually sent to each session for
  // diagnostic staleness checks; the shared counter still advances once per
  // logical change, never once per server.
  versionFor(session) {
    return this.sessionState.get(session)?.version ?? this.version;
  }

  cellIndexOf(cellId) {
    return this.cells.findIndex((cell) => cell.id === cellId);
  }

  uriForCell(cellId) {
    let uri = this.cellUris.get(cellId);
    if (!uri) {
      uri = C.cellUri(this.filePath, cellId);
      this.cellUris.set(cellId, uri);
    }
    return uri;
  }

  primaryEditor(cell) {
    return cell?.editors?.[0] ?? cell?.editor ?? null;
  }

  cellText(cell) {
    const editor = this.primaryEditor(cell);
    if (editor) Budget.assertEditorBudget(editor);
    if (!editor && cell.textSource) Budget.assertSourceBudget(cell.textSource);
    return Budget.assertTextBudget(
      editor?.getText() ?? cell.textSource?.toString() ?? cell.text ?? "",
    );
  }

  cellSource(cell) {
    const editor = this.primaryEditor(cell);
    const source = editor?.getBuffer?.()?.getTextSnapshot?.();
    if (source) return source;
    if (editor?.getText) {
      Budget.assertEditorBudget(editor);
      return Budget.assertTextBudget(editor.getText(), editor);
    }
    return cell.textSource ?? cell.text ?? "";
  }

  languageIdOf(cell, adapter) {
    const shim = this.primaryEditor(cell) ?? {
      getGrammar: () => ({ scopeName: cell.scopeName }),
    };
    return languageIdForEditor(adapter, shim);
  }

  // The cells a session syncs: code cells whose language its selector takes.
  syncedCells(session) {
    if (!this.transportBudget.available) return [];
    const languages = selectorLanguages(session.capabilities.notebookDocumentSync, this);
    return this.cells.filter((cell) => {
      if (cell.kind !== "code") return false;
      const editor = this.primaryEditor(cell);
      if (editor ? !Budget.canSynchronizeEditor(editor) : cellTextLength(cell) > Budget.textLimit())
        return false;
      if (
        this.primaryEditor(cell)?.getGrammar?.() === lumine.grammars.nullGrammar ||
        (!this.primaryEditor(cell) && cell.scopeName === lumine.grammars.nullGrammar.scopeName)
      )
        return false;
      if (session.needsDocumentTransform(this.primaryEditor(cell)) && !this.primaryEditor(cell))
        return false;
      if (!languages) return true;
      return languages.has(this.languageIdOf(cell, session.adapter));
    });
  }

  toTextDocumentItems(cells, session) {
    const items = cells.map((cell) => {
      const editor = this.primaryEditor(cell);
      const uri = this.uriForCell(cell.id);
      if (editor) Budget.assertEditorBudget(editor);
      return {
        uri,
        languageId: this.languageIdOf(cell, session.adapter),
        version: this.cellVersion(cell.id),
        text: editor
          ? session.documentText(session.documents.get(C.uriKey(uri)))
          : this.cellText(cell),
      };
    });
    // Budget the exact strings that will be sent, including adapter transformations.
    for (let index = 0; index < cells.length; index++)
      this.projectedLengths.set(cells[index].id, items[index].text.length);
    return items;
  }

  toNotebookCell(cell) {
    return { kind: NOTEBOOK_CELL_KIND[cell.kind] ?? 2, document: this.uriForCell(cell.id) };
  }
}

module.exports = class NotebookDocuments {
  constructor(manager, messageBudget = {}) {
    this.manager = manager;
    this.messageBudget = messageBudget;
    this.records = new Set();
    this.subscriptions = new CompositeDisposable(
      lumine.config.onDidChange(Budget.SETTING, () => {
        for (const record of this.records) {
          this.refreshTransportBudget(record);
          for (const [cellId, entry] of record.contentSync) {
            entry.withinBudget = Budget.canSynchronizeEditor(entry.editor);
            if (!entry.withinBudget) this.retireCellPreparation(record, cellId);
          }
          this.updateCells(record, record.cells).catch(() => {});
        }
      }),
      manager.onDidChangeSession(({ session, state }) => {
        if (state !== "stopped" && state !== "failed") return;
        for (const record of this.records) {
          // A dead session's diagnostics are gone with it, so the adapter no
          // longer serves the notebook and a stood-down CLI route must come
          // back. A restart re-opens the notebook through the reattach hook,
          // which re-adds the adapter as soon as it is really serving again.
          if (record.sessionState.delete(session)) {
            record.attachedAdapters.delete(session.adapter);
          }
        }
      }),
    );
    const availability = manager.onDidChangeDocumentAvailability?.(({ editor, available }) => {
      for (const record of this.records) {
        if (record.updatingTransportBudget) continue;
        const cell = record.cells.find((item) => record.primaryEditor(item) === editor);
        if (!cell) continue;
        const entry = record.contentSync.get(cell.id);
        if (entry) entry.withinBudget = Budget.canSynchronizeEditor(editor);
        if (!available) this.retireCellPreparation(record, cell.id);
        this.updateCells(record, record.cells).catch(() => {});
      }
    });
    if (availability) this.subscriptions.add(availability);
  }

  // Opens a notebook for language servers. Returns a bridge, or null for a
  // notebook that has no path yet — an untitled notebook attaches on first
  // save, by being opened again. The bridge is path-immutable: a save-as is a
  // dispose and a fresh open, matching how servers treat a renamed notebook.
  open({ filePath, notebookType = "jupyter-notebook", cells = [], metadata, show, editorForCell }) {
    if (!filePath) return null;
    const record = new NotebookRecord(this.manager, { filePath, notebookType, metadata, show });
    if (typeof editorForCell === "function") {
      record.ensureEditorForCell = (cellId) =>
        this.ensureEditorForCell(record, cellId, editorForCell);
    }
    this.records.add(record);
    this.applyCells(record, cells).catch(() => {});
    const attach = this.ensureAttached(record);
    attach.catch(() => {});
    return {
      notebookUri: record.uri,
      uriForCell: (cellId) => record.uriForCell(cellId),
      attached: attach,
      updateCells: (nextCells) => this.updateCells(record, nextCells),
      didSave: () => this.didSave(record),
      dispose: () => this.disposeRecord(record),
    };
  }

  async ensureEditorForCell(record, cellId, editorForCell) {
    await record.updatePromise;
    if (record.disposed) return null;
    const index = record.cellIndexOf(cellId);
    const cell = record.cells[index];
    if (cell?.kind !== "code") return null;
    const existing = record.primaryEditor(cell);
    if (existing && !existing.isDestroyed?.()) return existing;
    const editor = editorForCell(cellId);
    if (!editor || editor.isDestroyed?.() || record.disposed) return null;
    const cells = record.cells.slice();
    cells[index] = { ...cell, editors: [editor] };
    await this.updateCells(record, cells);
    if (record.disposed || editor.isDestroyed?.()) return null;
    return editor;
  }

  async reattachAll() {
    for (const record of [...this.records]) {
      await this.ensureAttached(record).catch(() => {});
    }
  }

  hasDemand(controller) {
    for (const record of this.records) {
      if (record.disposed) continue;
      const rootPath = this.manager.rootForPath(record.filePath, controller.adapter);
      if (this.manager.controllerForRoute(controller.adapter, rootPath) !== controller) continue;
      for (const cell of record.cells) {
        if (cell.kind !== "code") continue;
        const editor = record.primaryEditor(cell);
        if (editor && this.manager.adaptersForEditor(editor).includes(controller.adapter))
          return true;
      }
    }
    return false;
  }

  // The adapters whose sessions serve an open notebook. Empty when no bridge
  // is open for the path, which is also the answer when nothing bridges
  // notebooks.
  adaptersForNotebook(filePath) {
    for (const record of this.records) {
      if (record.filePath === filePath) return [...record.attachedAdapters];
    }
    return [];
  }

  dispose() {
    for (const record of [...this.records]) this.disposeRecord(record);
    this.subscriptions.dispose();
  }

  // Reconciles the record to a new ordered cell list: routing registrations,
  // content-sync subscriptions, and the per-session structure deltas.
  async applyCells(record, nextCells) {
    if (record.disposed) return;
    const previous = record.cells;
    const previousById = new Map(previous.map((cell) => [cell.id, cell]));
    record.cells = nextCells.map((cell) => ({ ...cell }));
    this.manager.emitter.emit("did-change-notebook", { record });
    const nextById = new Map(record.cells.map((cell) => [cell.id, cell]));
    for (const cell of record.cells) {
      const old = previousById.get(cell.id);
      if (
        !old ||
        old.text !== cell.text ||
        old.textSource !== cell.textSource ||
        record.primaryEditor(old) !== record.primaryEditor(cell)
      )
        record.projectedLengths.delete(cell.id);
    }
    for (const id of record.projectedLengths.keys())
      if (!nextById.has(id)) record.projectedLengths.delete(id);

    // Routing: every live editor of a code cell answers to the cell URI. The
    // first editor is the binding's face — the buffer edits apply to.
    for (const [cellId, editors] of [...record.routedEditors]) {
      const cell = nextById.get(cellId);
      const keep = cell?.kind === "code" ? new Set(this.editorsOf(cell)) : new Set();
      for (const editor of editors) {
        if (!keep.has(editor)) {
          Budget.unbindNotebookGroup(editor, record);
          this.manager.refreshDocumentAvailability?.(editor, { reattach: false });
          this.manager.workspaceDocuments.unbind(editor, record);
        }
      }
      if (!keep.size) record.routedEditors.delete(cellId);
    }
    // An editor-less cell's binding lives only in the URI map — no editor to
    // unregister through — so its removal has to clear that entry itself.
    for (const cell of previous) {
      if (nextById.get(cell.id)?.kind === "code") continue;
      const uri = record.uriForCell(cell.id);
      const binding = this.manager.workspaceDocuments.bindingForUri(uri);
      if (binding?.record === record && !binding.editor)
        this.manager.workspaceDocuments.unbindUri(uri, record);
    }
    for (const cell of record.cells) {
      if (cell.kind !== "code") continue;
      const editors = this.editorsOf(cell);
      const binding = {
        editor: editors[0] ?? null,
        uri: record.uriForCell(cell.id),
        cellId: cell.id,
        record,
      };
      for (const editor of editors) {
        Budget.bindNotebookGroup(editor, record);
        this.manager.workspaceDocuments.bind(editor, binding);
      }
      if (!editors.length) this.manager.workspaceDocuments.bindUri(binding);
      record.routedEditors.set(cell.id, editors);
      if (!record.cellVersions.has(cell.id)) record.cellVersions.set(cell.id, 1);
    }

    // Content sync follows the primary editor's buffer. A cell whose editor
    // just appeared (or changed identity) gets one full-text change so the
    // server's copy is grounded in the buffer before increments resume.
    for (const [cellId, entry] of [...record.contentSync]) {
      const cell = nextById.get(cellId);
      const editor = cell?.kind === "code" ? record.primaryEditor(cell) : null;
      if (entry.editor !== editor) {
        entry.subscription.dispose();
        record.contentSync.delete(cellId);
      }
    }
    const grounding = [];
    for (const cell of record.cells) {
      if (cell.kind !== "code") continue;
      const editor = record.primaryEditor(cell);
      if (record.contentSync.has(cell.id)) continue;
      const previous = previousById.get(cell.id);
      if (!editor && !record.primaryEditor(previous)) continue;
      // A cell can stay open on the wire when its editor is virtualized away.
      // Hand off both arrivals and departures before processing diagnostics.
      for (const [session, state] of record.sessionState) {
        if (!state.ids.has(cell.id)) continue;
        const document = session.documents.get(C.uriKey(record.uriForCell(cell.id)));
        if (document?.notebook === record) document.editor = editor;
      }
      if (!editor) continue;
      const subscription = new CompositeDisposable(
        editor.getBuffer().onDidChangeText((event) => {
          this.cellContentDidChange(record, cell.id, event);
        }),
        editor.onDidChangeGrammar(() => {
          record.projectedLengths.delete(cell.id);
          this.refreshTransportBudget(record);
          for (const state of record.sessionState.values()) state.languages?.delete(cell.id);
          const pending = record.updatePromise;
          queueMicrotask(() => {
            // A notebook owner may publish a language and structural change
            // together. Its explicit update already carries this grammar.
            if (record.disposed || record.updatePromise !== pending) return;
            this.updateCells(record, record.cells).catch(() => {});
          });
        }),
      );
      record.contentSync.set(cell.id, {
        editor,
        subscription,
        withinBudget: Budget.canSynchronizeEditor(editor),
      });
      // A newly visible editor can contain the exact model text already sent
      // on the wire. Keep the existing version for pending workspace edits.
      const unchanged =
        previous &&
        record.ensureEditorForCell &&
        !record.primaryEditor(previous) &&
        ![...record.sessionState.keys()].some((session) =>
          session.needsDocumentTransform(editor),
        ) &&
        sameSource(record.cellSource(previous), record.cellSource(cell));
      if (previous && !unchanged) grounding.push({ cellId: cell.id, editor });
    }
    for (const cell of record.cells) {
      const old = previousById.get(cell.id);
      if (
        cell.kind === "code" &&
        !record.primaryEditor(cell) &&
        old &&
        [...record.sessionState.values()].some((state) => state.ids.has(cell.id)) &&
        (old.text !== cell.text || old.textSource !== cell.textSource)
      )
        grounding.push({ cellId: cell.id, editor: null });
    }

    // Structure deltas, per session over its own projection. Compute every
    // projection first, then advance the logical notebook exactly once: the
    // number and iteration order of attached servers must not change its
    // version.
    if (!this.refreshTransportBudget(record)) return;
    const sessionChanges = [];
    for (const [session, state] of record.sessionState) {
      const synced = record.syncedCells(session);
      const nextIds = synced.map((cell) => cell.id);
      const diff = diffCellOrder([...state.ids], nextIds);
      const languages = new Map(
        synced.map((cell) => [cell.id, record.languageIdOf(cell, session.adapter)]),
      );
      const reopened = nextIds.filter(
        (id) => state.ids.has(id) && state.languages?.get(id) !== languages.get(id),
      );
      if (reopened.length) {
        const indexes = reopened.map((id) => nextIds.indexOf(id));
        let start = Math.min(...indexes);
        let end = Math.max(...indexes) + 1;
        let deleteCount = end - start;
        // Reopening a language-changed cell replaces its array entry as well
        // as its text document. Widen an existing splice rather than losing
        // simultaneous insertions, removals or moves outside that entry.
        if (diff.changed) {
          const previousEnd = diff.splice.start + diff.splice.deleteCount;
          const nextEnd = diff.splice.start + diff.splice.ids.length;
          start = Math.min(start, diff.splice.start);
          end = Math.max(end, nextEnd);
          deleteCount = previousEnd + end - nextEnd - start;
        }
        diff.changed = true;
        diff.splice = { start, deleteCount, ids: nextIds.slice(start, end) };
      }
      if (!diff.changed && !diff.added.length && !diff.removed.length && !reopened.length) continue;
      const syncedById = new Map(synced.map((cell) => [cell.id, cell]));
      sessionChanges.push({
        session,
        state,
        nextIds,
        diff,
        languages,
        reopened,
        syncedById,
      });
    }
    if (!sessionChanges.length) {
      for (const { cellId, editor } of grounding) this.sendFullCellText(record, cellId, editor);
      return;
    }
    const version = ++record.version;
    let finishStructure;
    const structural = new Promise((resolve) => (finishStructure = resolve));
    record.structurePromise = structural;
    try {
      await this.synchronizeStructure(record, sessionChanges, version);
      for (const { cellId, editor } of grounding) this.sendFullCellText(record, cellId, editor);
    } finally {
      if (record.structurePromise === structural) record.structurePromise = null;
      finishStructure();
    }
  }

  async synchronizeStructure(record, sessionChanges, version) {
    for (const {
      session,
      state,
      nextIds,
      diff,
      languages,
      reopened,
      syncedById,
    } of sessionChanges) {
      const opening = [...diff.added, ...reopened].map((id) => syncedById.get(id));
      if (!(await this.prepareCells(record, session, state, opening))) continue;
      const didOpen = record.toTextDocumentItems(opening, session);
      const change = {
        cells: {
          structure: {
            array: {
              start: diff.splice.start,
              deleteCount: diff.splice.deleteCount,
              cells: diff.splice.ids.map((id) => record.toNotebookCell(syncedById.get(id))),
            },
            didOpen,
            didClose: [...diff.removed, ...reopened].map((id) => ({
              uri: record.uriForCell(id),
            })),
          },
        },
      };
      if (!this.sendNotebookChange(record, session, state, version, change)) continue;
      for (const id of diff.removed) this.releaseCell(record, session, state, id);
      state.ids = new Set(nextIds);
      state.languages = languages;
      state.version = version;
      // The same stored diagnostics name different cells now; re-project them.
      this.manager.republishStoredDiagnostics(
        session,
        nextIds.map((id) => C.uriKey(record.uriForCell(id))),
      );
    }
  }

  editorsOf(cell) {
    if (Array.isArray(cell.editors)) return cell.editors.filter(Boolean);
    return cell.editor ? [cell.editor] : [];
  }

  async updateCells(record, nextCells) {
    if (record.disposed) return;
    const cells = nextCells.map((cell) => ({ ...cell }));
    return this.enqueueUpdate(record, async () => {
      // A structural update cannot overtake the initial open. Serializing
      // mutations also keeps every diff based on the last structure sent,
      // rather than abandoning an older update after it adopted documents.
      await Promise.all([...record.sessionState.values()].map((state) => state.openPromise));
      await this.waitForCellSync(record);
      if (record.disposed) return;
      await this.applyCells(record, cells);
      await this.ensureAttached(record);
    });
  }

  enqueueUpdate(record, update) {
    const pending = (record.updatePromise || Promise.resolve()).then(() => {
      if (!record.disposed) return update();
    });
    // A failed projection does not poison subsequent edits or saves. Keep the
    // caller's rejection while the queue itself remains ready for new work.
    record.updatePromise = pending.catch(() => {});
    return pending;
  }

  waitForCellSync(record) {
    return Promise.all(
      [...record.sessionState.keys()].flatMap((session) =>
        [...session.documents.values()]
          .filter((document) => document.notebook === record)
          .map((document) => document.syncPromise),
      ),
    );
  }

  sessionCurrent(record, session, state) {
    return (
      !record.disposed && session.state === "running" && record.sessionState.get(session) === state
    );
  }

  releaseCell(record, session, state, id) {
    if (!state.adoptedIds.delete(id)) return;
    const uri = record.uriForCell(id);
    if (session.documents.get(C.uriKey(uri))?.notebook === record) session.releaseNotebookCell(uri);
  }

  async prepareCells(record, session, state, cells) {
    if (!this.sessionCurrent(record, session, state)) return false;
    const added = cells.filter((cell) => !state.adoptedIds.has(cell.id));
    try {
      for (const cell of cells) {
        state.adoptedIds.add(cell.id);
        session.adoptNotebookCell({
          record,
          cellId: cell.id,
          editor: record.primaryEditor(cell),
          uri: record.uriForCell(cell.id),
        });
        const document = session.documents.get(C.uriKey(record.uriForCell(cell.id)));
        if (document && added.includes(cell) && record.updatePromise)
          document.openPromise = record.updatePromise;
      }
      const prepared = await Promise.all(
        cells.map((cell) =>
          session.prepareDocumentProjection(
            session.documents.get(C.uriKey(record.uriForCell(cell.id))),
          ),
        ),
      );
      if (this.sessionCurrent(record, session, state) && prepared.every(Boolean)) return true;
    } catch (error) {
      for (const cell of added) this.releaseCell(record, session, state, cell.id);
      throw error;
    }
    for (const cell of added) this.releaseCell(record, session, state, cell.id);
    return false;
  }

  cellContentDidChange(record, cellId, event) {
    if (record.disposed) return;
    const wasBlocked = !record.transportBudget.available;
    record.projectedLengths.delete(cellId);
    if (!this.refreshTransportBudget(record)) return;
    if (wasBlocked) {
      this.updateCells(record, record.cells).catch(() => {});
      return;
    }
    const cell = record.cells.find((candidate) => candidate.id === cellId);
    const entry = record.contentSync.get(cellId);
    const withinBudget = Budget.canSynchronizeEditor(record.primaryEditor(cell));
    if (entry && entry.withinBudget !== withinBudget) {
      entry.withinBudget = withinBudget;
      if (!withinBudget) this.retireCellPreparation(record, cellId);
      this.updateCells(record, record.cells).catch(() => {});
      return;
    }
    if (!withinBudget) return;
    if (record.primaryEditor(cell)?.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (event.changes.length > 1024) {
      this.sendFullCellText(record, cellId, record.primaryEditor(cell));
      return;
    }
    this.manager.emitter.emit("did-change-notebook", { record });
    record.cellVersions.set(cellId, record.cellVersion(cellId) + 1);
    record.version++;
    this.sendCellChange(record, cellId, record.primaryEditor(cell), () =>
      event.changes.toReversed().map((change) => ({
        range: C.rangeToLsp(change.oldRange),
        rangeLength: change.oldTextSource?.length ?? change.oldText?.length,
        text: change.newText,
      })),
    );
  }

  sendFullCellText(record, cellId, editor) {
    if (editor && !Budget.editorAvailable(editor)) return;
    const cell = record.cells.find((candidate) => candidate.id === cellId);
    if (!cell || (!editor && cellTextLength(cell) > Budget.textLimit())) return;
    if (![...record.sessionState.values()].some((state) => state.wireOpen && state.ids.has(cellId)))
      return;
    // Validate unmounted sources before advancing their version. Only a
    // mounted editor can provide a projection instead of its raw text.
    const storedText = editor ? null : record.cellText(cell);
    record.cellVersions.set(cellId, record.cellVersion(cellId) + 1);
    record.version++;
    this.sendCellChange(record, cellId, editor, () => [
      { text: storedText ?? record.cellText(cell) },
    ]);
  }

  refreshTransportBudget(record, message) {
    if (record.disposed) return false;
    const predicted = !message;
    let next;
    try {
      if (!message) {
        const cells = record.cells.filter(
          (cell) =>
            cell.kind === "code" &&
            (record.primaryEditor(cell)
              ? record.primaryEditor(cell).getGrammar?.() !== lumine.grammars.nullGrammar &&
                Budget.canSynchronizeSource(record.primaryEditor(cell))
              : cell.scopeName !== lumine.grammars.nullGrammar.scopeName &&
                cellTextLength(cell) <= Budget.textLimit()),
        );
        message = {
          jsonrpc: "2.0",
          method: "notebookDocument/didOpen",
          params: {
            notebookDocument: {
              uri: record.uri,
              notebookType: record.notebookType,
              version: record.version,
              metadata: record.metadata,
              cells: cells.map((cell) => record.toNotebookCell(cell)),
            },
            cellTextDocuments: cells.map((cell) => ({
              uri: record.uriForCell(cell.id),
              languageId: cell.scopeName || "plaintext",
              version: record.cellVersion(cell.id),
              text: new TextLength(
                Math.max(
                  record.projectedLengths.get(cell.id) || 0,
                  Budget.editorLength(record.primaryEditor(cell)) ?? cellTextLength(cell),
                ),
              ),
            })),
          },
        };
      }
      const prepared = prepareMessage(message, {
        ...this.messageBudget,
        allowTextLengths: predicted,
      });
      next = {
        available: true,
        length: prepared.units,
        limit: this.messageBudget.maxUnits ?? MAX_MESSAGE_UNITS,
      };
    } catch (error) {
      next = {
        available: false,
        length: error.length ?? MAX_MESSAGE_UNITS,
        limit: error.limit ?? this.messageBudget.maxUnits ?? MAX_MESSAGE_UNITS,
      };
    }
    return this.updateTransportAvailability(record, next);
  }

  updateTransportAvailability(record, next) {
    const previous = record.transportBudget;
    record.transportBudget = next;
    if (!next.available) {
      for (const [session, state] of [...record.sessionState]) {
        if (state.wireOpen)
          session.closeNotebook(
            { uri: record.uri },
            [...state.ids].map((id) => ({ uri: record.uriForCell(id) })),
          );
        state.wireOpen = false;
        for (const id of [...state.adoptedIds]) this.releaseCell(record, session, state, id);
        record.sessionState.delete(session);
        record.attachedAdapters.delete(session.adapter);
      }
    }
    if (previous.available !== next.available) {
      record.updatingTransportBudget = true;
      try {
        for (const editors of record.routedEditors.values()) {
          for (const editor of editors) this.manager.refreshDocumentAvailability?.(editor);
        }
        this.manager.emitter.emit("did-change-notebook", { record });
      } finally {
        record.updatingTransportBudget = false;
      }
    }
    return next.available;
  }

  prepareNotebookFrame(record, method, params) {
    if (!this.refreshTransportBudget(record)) return null;
    try {
      const prepared = prepareMessage({ jsonrpc: "2.0", method, params }, this.messageBudget);
      return prepared.value;
    } catch (error) {
      this.updateTransportAvailability(record, {
        available: false,
        length: error.length ?? MAX_MESSAGE_UNITS,
        limit: error.limit ?? this.messageBudget.maxUnits ?? MAX_MESSAGE_UNITS,
      });
      return null;
    }
  }

  sendNotebookChange(record, session, state, version, change) {
    const frame = this.prepareNotebookFrame(record, "notebookDocument/didChange", {
      notebookDocument: { uri: record.uri, version },
      change,
    });
    if (!frame || !this.sessionCurrent(record, session, state)) return false;
    session.changeNotebook(frame.params.notebookDocument, frame.params.change);
    state.version = version;
    return true;
  }

  retireCellPreparation(record, cellId) {
    for (const session of record.sessionState.keys()) {
      const document = session.documents.get(C.uriKey(record.uriForCell(cellId)));
      if (!document) continue;
      if (document.projection) session.markDiagnosticDocumentChanged?.(document.uri);
      document.syncAbortController?.abort();
      document.projection = null;
      document.wireProjection = null;
      document.pendingProjectionChanges = null;
    }
  }

  sendCellChange(record, cellId, editor, readChanges) {
    if (editor && !Budget.editorAvailable(editor)) return;
    const uri = record.uriForCell(cellId);
    const version = record.version;
    const cellVersion = record.cellVersion(cellId);
    let contentChanges;
    for (const [session, state] of record.sessionState) {
      if (!state.ids.has(cellId)) continue;
      session.markDiagnosticDocumentChanged?.(uri);
      // The opening frame takes the latest cell text and versions. An edit
      // while its projection is being prepared is already included there;
      // sending its increment now would precede the document it changes.
      if (!state.wireOpen) continue;
      if (session.needsDocumentTransform(editor)) {
        if (!editor) continue;
        this.queueProjectedCellChange(record, session, state, cellId, editor);
        continue;
      }
      // Capture the raw change once for all plain sessions before a structural
      // update can defer delivery past the next edit. Projections own their text.
      contentChanges ??= readChanges();
      const send = () => {
        if (!this.sessionCurrent(record, session, state) || !state.ids.has(cellId)) return;
        if (editor && !Budget.editorAvailable(editor)) return;
        this.sendNotebookChange(record, session, state, version, {
          cells: {
            textContent: [{ document: { uri, version: cellVersion }, changes: contentChanges }],
          },
        });
      };
      if (record.structurePromise) record.structurePromise.then(send);
      else send();
    }
  }
  queueProjectedCellChange(record, session, state, cellId, editor) {
    const uri = record.uriForCell(cellId);
    const document = session.documents.get(C.uriKey(uri));
    if (!document) return;
    document.editor = editor;
    document.changePending = true;
    if (document.syncPromise) return;
    const pending = (async () => {
      await record.structurePromise;
      await state.openPromise;
      while (
        document.changePending &&
        !record.disposed &&
        state.ids.has(cellId) &&
        session.isCurrentDocument(document)
      ) {
        if (!(await session.prepareDocumentProjection(document))) return;
        document.changePending = false;
        const text = session.documentText(document);
        record.projectedLengths.set(cellId, text.length);
        if (
          !this.sendNotebookChange(record, session, state, record.version, {
            cells: {
              textContent: [
                {
                  document: { uri, version: record.cellVersion(cellId) },
                  changes: [{ text }],
                },
              ],
            },
          })
        )
          return;
      }
    })()
      .catch((error) =>
        this.manager.log(session, `Unable to synchronize notebook projection: ${error.message}`),
      )
      .finally(() => {
        if (document.syncPromise === pending) document.syncPromise = null;
      });
    document.syncPromise = pending;
  }

  // Finds or starts a capable session per adapter covering the notebook's
  // cells, and opens the notebook on each one that has not seen it yet.
  async ensureAttached(record) {
    if (record.disposed) return;
    if (!this.refreshTransportBudget(record)) return;
    const adapters = new Map();
    for (const cell of record.cells) {
      if (cell.kind !== "code") continue;
      const editor = record.primaryEditor(cell);
      if (!editor) continue;
      for (const adapter of this.manager.adaptersForEditor(editor))
        adapters.set(adapter.id, adapter);
    }
    for (const adapter of adapters.values()) {
      const rootPath = this.manager.rootForPath(record.filePath, adapter);
      let session;
      try {
        session = await this.manager.ensureSession(adapter, rootPath, {
          filePath: record.filePath,
        });
      } catch {
        continue;
      }
      if (!session) continue;
      try {
        await session.ready;
      } catch (error) {
        // The text-editor attach path removes an initial session that failed to
        // start; notebook-only sessions need the same ownership cleanup. Do it
        // only while this exact generation still owns the route, so a late
        // rejection cannot remove a replacement that already won the race.
        if (this.manager.sessionForRoute(adapter, rootPath) === session) {
          this.manager.forget(session);
          await this.manager.stopSession(session);
          this.manager.reportStartFailure(adapter, rootPath, error);
        }
        continue;
      }
      if (record.disposed) return;
      if (this.manager.sessions.get(this.manager.keyFor(adapter, rootPath)) !== session) continue;
      if (record.sessionState.has(session)) continue;
      const syncOptions = session.capabilities.notebookDocumentSync;
      const cellLanguageIds = record.cells
        .filter((cell) => cell.kind === "code")
        .map((cell) => record.languageIdOf(cell, adapter));
      if (
        !notebookSyncMatches(syncOptions, {
          notebookType: record.notebookType,
          filePath: record.filePath,
          cellLanguageIds,
        })
      )
        continue;
      await this.openNotebookOn(record, session, syncOptions);
    }
  }

  openNotebookOn(record, session, syncOptions) {
    const synced = record.syncedCells(session);
    const state = {
      ids: new Set(synced.map((cell) => cell.id)),
      languages: new Map(
        synced.map((cell) => [cell.id, record.languageIdOf(cell, session.adapter)]),
      ),
      save: !!syncOptions.save,
      version: record.version,
      adoptedIds: new Set(),
      wireOpen: false,
    };
    record.sessionState.set(session, state);
    state.openPromise = (async () => {
      if (!(await this.prepareCells(record, session, state, synced))) return;
      const cellTextDocuments = record.toTextDocumentItems(synced, session);
      if (!this.refreshTransportBudget(record)) return;
      const notebookDocument = {
        uri: record.uri,
        notebookType: record.notebookType,
        version: record.version,
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
        cells: synced.map((cell) => record.toNotebookCell(cell)),
      };
      const frame = this.prepareNotebookFrame(record, "notebookDocument/didOpen", {
        notebookDocument,
        cellTextDocuments,
      });
      if (!frame) return;
      session.openNotebook(frame.params.notebookDocument, frame.params.cellTextDocuments);
      state.wireOpen = true;
      state.version = record.version;
      record.attachedAdapters.add(session.adapter);
    })()
      .catch((error) => {
        if (error.code !== "IDE_DOCUMENT_SIZE_LIMIT") throw error;
      })
      .finally(() => {
        if (state.wireOpen || record.sessionState.get(session) !== state) return;
        for (const id of [...state.adoptedIds]) this.releaseCell(record, session, state, id);
        record.sessionState.delete(session);
        record.attachedAdapters.delete(session.adapter);
      });
    for (const cell of synced) {
      const document = session.documents.get(C.uriKey(record.uriForCell(cell.id)));
      if (document) document.openPromise = state.openPromise;
    }
    return state.openPromise;
  }

  didSave(record) {
    if (record.disposed) return;
    const saved = this.enqueueUpdate(record, async () => {
      await this.waitForCellSync(record);
      for (const [session, state] of record.sessionState) {
        await state.openPromise;
        if (state.save && state.wireOpen && this.sessionCurrent(record, session, state))
          session.saveNotebook({ uri: record.uri });
      }
    });
    saved.catch(() => {});
    return saved;
  }

  disposeRecord(record) {
    if (record.disposed) return;
    record.disposed = true;
    for (const [session, state] of record.sessionState) {
      if (state.wireOpen)
        session.closeNotebook(
          { uri: record.uri },
          [...state.ids].map((id) => ({ uri: record.uriForCell(id) })),
        );
      // Releasing publishes empty diagnostics per cell, which is what evicts
      // the notebook's messages from the linter.
      for (const id of [...state.adoptedIds]) this.releaseCell(record, session, state, id);
    }
    record.sessionState.clear();
    for (const entry of record.contentSync.values()) entry.subscription.dispose();
    record.contentSync.clear();
    for (const editors of record.routedEditors.values()) {
      for (const editor of editors) {
        Budget.unbindNotebookGroup(editor, record);
        this.manager.refreshDocumentAvailability?.(editor, { reattach: false });
        this.manager.workspaceDocuments.unbind(editor, record);
      }
    }
    for (const uri of record.cellUris.values()) {
      this.manager.workspaceDocuments.unbindUri(uri, record);
    }
    record.routedEditors.clear();
    this.records.delete(record);
    this.manager.pruneUndemandedControllers();
  }
};

module.exports.notebookSyncMatches = notebookSyncMatches;
module.exports.selectorLanguages = selectorLanguages;
module.exports.diffCellOrder = diffCellOrder;
