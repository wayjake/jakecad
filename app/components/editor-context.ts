import { createContext, useContext, useSyncExternalStore } from "react";
import type { Editor, UIState } from "~/cad/editor";

export const EditorContext = createContext<Editor | null>(null);

export function useEditor() {
  const ed = useContext(EditorContext);
  if (!ed) throw new Error("useEditor outside <EditorContext>");
  return ed;
}

/** The chrome's view of the editor. Re-renders only when something the chrome shows changes. */
export function useUI(): UIState {
  const ed = useEditor();
  return useSyncExternalStore(ed.subscribe, ed.getUI, ed.getUI);
}

export function useReadout(): string {
  const ed = useEditor();
  return useSyncExternalStore(ed.subscribeReadout, ed.getReadout, ed.getReadout);
}
