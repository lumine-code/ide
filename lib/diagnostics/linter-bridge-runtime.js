const { ASYNC_THRESHOLD } = require("./prepare-diagnostics");

module.exports = ({ C, Messages }) => {
  const projectCell = (entry, resolved) => ({
    entry,
    cellIndex: resolved.cellIndex,
    messages: entry.diagnostics?.length
      ? Messages.toNotebookLinterMessages(resolved, entry.diagnostics).messages
      : [],
    omittedCount: entry.omittedCount ?? 0,
  });

  class DiagnosticRuntime {
    publish(entry) {
      const { session, uri, diagnostics, omittedCount = 0 } = entry;
      const hasFindings = diagnostics?.length > 0 || omittedCount > 0;
      const adapter = session?.adapter;
      const delegate = this.delegateFor(adapter);
      if (!delegate) return;
      const manager = this.manager;
      const key = C.uriKey(uri);
      const stored = manager.diagnostics.get(session)?.get(key);
      if ((stored && stored !== entry) || (!stored && hasFindings)) return;
      let resolved = manager.resolveUri(uri);
      // Notebook structure changes may unbind a removed cell before its clear.
      if (!resolved && !hasFindings && this.owners.get(adapter)?.get(key) === session) {
        for (const [notebookPath, cells] of this.notebookBuckets.get(adapter.id) || []) {
          if (!cells.has(key)) continue;
          resolved = { kind: "cell", notebookPath, cellIndex: -1 };
          break;
        }
      }
      if (resolved?.kind !== "file" && resolved?.kind !== "cell") return;
      let byOwner = this.owners.get(adapter);
      if (!byOwner) this.owners.set(adapter, (byOwner = new Map()));
      const owner = byOwner.get(key);
      // An old process's final clear cannot erase a replacement's file or cell.
      if (!hasFindings && owner && owner !== session && manager.diagnostics.get(owner)?.has(key))
        return;
      byOwner.set(key, session);
      const releaseOwner = () => {
        if (
          !hasFindings &&
          byOwner.get(key) === session &&
          (manager.diagnostics.get(session)?.get(key) === entry ||
            !manager.diagnostics.get(session)?.has(key))
        )
          byOwner.delete(key);
        if (!byOwner.size && this.owners.get(adapter) === byOwner) this.owners.delete(adapter);
      };
      const revision = this.featureRevisions.get(adapter);
      if (resolved.kind === "cell") {
        try {
          const enabled =
            hasFindings &&
            resolved.cellIndex >= 0 &&
            manager.featureEnabled(adapter, "diagnostics", resolved.editor);
          // Feature availability can synchronously publish a newer report.
          if (
            this.disposed ||
            byOwner.get(key) !== session ||
            manager.adapters.get(adapter.id) !== adapter ||
            this.featureRevisions.get(adapter) !== revision ||
            manager.diagnostics.get(session)?.get(key) !== stored
          )
            return;
          return this.publishCellDiagnostics({ entry, key, resolved, enabled, delegate });
        } finally {
          releaseOwner();
        }
      }
      const filePath = resolved.path;
      let byUri = this.pending.get(adapter);
      if (!byUri) this.pending.set(adapter, (byUri = new Map()));
      byUri.get(key)?.controller?.abort();
      const job = { controller: new AbortController() };
      byUri.set(key, job);
      const diagnosticSource = hasFindings ? manager.diagnosticSources?.get(entry) : undefined;
      let sourceEditor = diagnosticSource
        ? manager.editorForDiagnosticUri(session, uri)
        : hasFindings
          ? this.editorForUri(filePath, key)
          : null;
      const reportBuffer = diagnosticSource?.buffer;
      const sourceBuffer = reportBuffer ?? sourceEditor?.getBuffer?.();
      const sourceRevision = sourceBuffer?.getTextRevision?.();
      const sourcePath = sourceBuffer?.getPath?.();
      const current = () =>
        !this.disposed &&
        !job.controller.signal.aborted &&
        manager.adapters.get(adapter.id) === adapter &&
        byUri.get(key) === job &&
        this.featureRevisions.get(adapter) === revision &&
        (manager.diagnostics.get(session)?.get(key) === entry ||
          (!hasFindings && !manager.diagnostics.get(session)?.has(key)));
      const presentationCurrent = () => {
        if (!current()) return false;
        if (!sourceBuffer) return this.editorForUri(filePath, key) == null;
        if (
          sourceBuffer.isDestroyed() ||
          sourceBuffer.getTextRevision() !== sourceRevision ||
          sourceBuffer.getPath() !== sourcePath ||
          (diagnosticSource && diagnosticSource.document.editor?.getBuffer?.() !== reportBuffer)
        )
          return false;
        if (!sourceEditor || sourceEditor.isDestroyed()) {
          // A split can take over presentation; a path alias may have its own text.
          const replacement = lumine.workspace
            .getTextEditorsForBuffer(sourceBuffer)
            .find((editor) => !editor.isDestroyed());
          if (!replacement || !manager.featureEnabled(adapter, "diagnostics", replacement))
            return false;
          sourceEditor = replacement;
        }
        return true;
      };
      const release = () => {
        if (byUri.get(key) === job) byUri.delete(key);
        if (!byUri.size && this.pending.get(adapter) === byUri) this.pending.delete(adapter);
      };
      const finish = (enabled) => {
        if (!current() || (hasFindings && !presentationCurrent())) {
          release();
          return;
        }
        if (enabled && diagnostics?.length >= ASYNC_THRESHOLD) {
          return (async () => {
            try {
              const converted = await Messages.toLinterMessagesAsync(uri, diagnostics, {
                signal: job.controller.signal,
                isCurrent: presentationCurrent,
                buffer: reportBuffer,
              });
              if (!converted || !presentationCurrent()) return;
              if (typeof delegate.setMessagesAsync === "function") {
                await delegate.setMessagesAsync(filePath, converted.messages, {
                  omittedCount,
                  signal: job.controller.signal,
                  isCurrent: presentationCurrent,
                });
              } else {
                delegate.setMessages(filePath, converted.messages, { omittedCount });
              }
            } catch (error) {
              if (presentationCurrent() && error?.name !== "AbortError") {
                try {
                  manager.log(session, `Unable to present diagnostics: ${error.message}`);
                } catch (loggingError) {
                  console.error(
                    "Unable to report diagnostic presentation error",
                    error,
                    loggingError,
                  );
                }
              }
            } finally {
              releaseOwner();
              release();
            }
          })();
        }
        try {
          delegate.setMessages(
            filePath,
            enabled && diagnostics?.length
              ? Messages.toLinterMessages(uri, diagnostics, { buffer: reportBuffer }).messages
              : [],
            { omittedCount: enabled ? omittedCount : 0 },
          );
        } finally {
          releaseOwner();
          release();
        }
      };
      // Feature switches affect presentation rather than discarding push-only data.
      const enabled = !hasFindings
        ? false
        : sourceEditor
          ? manager.featureEnabled(adapter, "diagnostics", sourceEditor)
          : manager.featureEnabledForPath(adapter, "diagnostics", filePath);
      if (enabled?.then) {
        enabled
          .then(
            (enabled) => {
              if (!current()) return release();
              this.ready.set(`${adapter.id}\0${key}`, {
                adapter,
                present: () => {
                  try {
                    const pending = finish(enabled);
                    if (pending?.then) return pending;
                  } catch (error) {
                    manager.log(session, `Unable to present diagnostics: ${error.message}`);
                    release();
                  }
                },
              });
              this.schedulePresentation();
            },
            (error) => {
              if (error.name !== "AbortError" && current()) {
                manager.log(session, `Unable to resolve diagnostic grammar: ${error.message}`);
                finish(false);
              }
              release();
            },
          )
          .catch(release);
      } else return finish(enabled);
    }
    editorForUri(filePath, key) {
      return lumine.workspace.getTextEditorsForPath(filePath).find((editor) => {
        const path = editor.getPath();
        return !editor.isDestroyed() && path && C.uriKey(C.pathToUri(path)) === key;
      });
    }
    publishCellDiagnostics({ entry, key, resolved, enabled, delegate }) {
      const adapterKey = entry.session.adapter.id;
      let byNotebook = this.notebookBuckets.get(adapterKey);
      let byCell = byNotebook?.get(resolved.notebookPath);
      const previous = byCell?.get(key);
      if (enabled) {
        if (previous?.entry === entry && previous.cellIndex === resolved.cellIndex) return;
        if (!byNotebook) this.notebookBuckets.set(adapterKey, (byNotebook = new Map()));
        if (!byCell) byNotebook.set(resolved.notebookPath, (byCell = new Map()));
        byCell.set(key, projectCell(entry, resolved));
      } else {
        if (!previous) return;
        byCell.delete(key);
      }

      // Structure changes clear removed cells before replaying surviving
      // reports. Publish the final positions on the first clear or move.
      if (previous && previous.cellIndex !== resolved.cellIndex) {
        for (const [otherKey, cell] of byCell) {
          if (otherKey === key || cell.entry.session !== entry.session) continue;
          const next = this.manager.resolveUri(cell.entry.uri);
          if (!next && resolved.cellIndex < 0) {
            // Routing already unbound all the cells deleted by this splice.
            byCell.delete(otherKey);
            const owners = this.owners.get(entry.session.adapter);
            if (owners?.get(otherKey) === entry.session) owners.delete(otherKey);
            continue;
          }
          if (
            next?.kind !== "cell" ||
            next.notebookPath !== resolved.notebookPath ||
            next.cellIndex < 0 ||
            next.cellIndex === cell.cellIndex
          )
            continue;
          byCell.set(otherKey, projectCell(cell.entry, next));
        }
      }
      if (!byCell.size) byNotebook.delete(resolved.notebookPath);
      if (!byNotebook.size) this.notebookBuckets.delete(adapterKey);
      const notebookMessages = [];
      let notebookOmittedCount = 0;
      for (const cell of byCell.values()) {
        notebookMessages.push(...cell.messages);
        notebookOmittedCount += cell.omittedCount;
      }
      delegate.setMessages(resolved.notebookPath, notebookMessages, {
        omittedCount: notebookOmittedCount,
      });
    }
  }
  return DiagnosticRuntime.prototype;
};
