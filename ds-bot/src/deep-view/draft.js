function fillComposerDraft(input, actions, text, replace) {
  if (!actions || input.phase !== "plain") return false;
  if (replace || input.draft.trim() === "") actions.setDraft(text);
  else {
    const captured = actions.captureInsertion();
    const span = captured !== null && typeof captured === "object" ? { ...captured, start: input.draft.length, end: input.draft.length } : captured;
    if (!actions.insertText(`

${text}`, span)) return false;
  }
  actions.persistDraft();
  return true;
}
export {
  fillComposerDraft
};
