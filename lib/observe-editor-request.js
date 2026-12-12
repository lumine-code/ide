const { CompositeDisposable } = require("lumine");
const Budget = require("./document-budget");

// A request owns its source context from invocation, including the wait for
// server startup. Stop observing once it settles so ordinary later edits do
// not retain request controllers or their editors.
module.exports = (editor, controller, { cursor = false, abortReason } = {}) => {
  const subscriptions = new CompositeDisposable();
  const cancel = () => {
    if (!controller.signal.aborted) controller.abort(abortReason?.());
  };
  subscriptions.add(
    lumine.config.onDidChange(Budget.SETTING, () => {
      if (!Budget.canSynchronizeEditor(editor)) cancel();
    }),
  );
  const cursorEvent = editor.onDidChangeCursorBufferPosition
    ? "onDidChangeCursorBufferPosition"
    : "onDidChangeCursorPosition";
  for (const [owner, event] of [
    [editor.getBuffer?.(), "onDidChange"],
    [editor, "onDidChangePath"],
    [editor, "onDidChangeGrammar"],
    [editor, "onDidDestroy"],
    ...(cursor ? [[editor, cursorEvent]] : []),
  ]) {
    const subscription = owner?.[event]?.(cancel);
    if (subscription) subscriptions.add(subscription);
  }
  return subscriptions;
};
