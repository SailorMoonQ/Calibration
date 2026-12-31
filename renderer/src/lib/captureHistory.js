// All capture tabs undo with pop(). Keep the newest action at the end.
export function pushCaptureUndo(stack, entry) {
  stack.push(entry);
  if (stack.length > 20) stack.shift();
}
