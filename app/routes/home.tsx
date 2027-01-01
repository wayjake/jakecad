import { useEffect, useRef, useState } from "react";
import { createEditor, type Editor } from "~/cad/editor";
import { connectLink } from "~/cad/link";
import { EditorContext, useUI } from "~/components/editor-context";
import { Header } from "~/components/Header";
import { Inspector } from "~/components/Inspector";
import { ModelView } from "~/components/ModelView";
import { BoardOptions, ExampleNote, OffsetOptions, SliceOptions, Toast, ZoomControls } from "~/components/StageOverlays";
import { StatusBar } from "~/components/StatusBar";
import { ToolRail } from "~/components/ToolRail";

export default function Home() {
  const stage = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLInputElement>(null);
  const [editor, setEditor] = useState<Editor | null>(null);

  useEffect(() => {
    const ed = createEditor(canvas.current!, stage.current!, text.current!);
    const stopLink = connectLink(ed);
    setEditor(ed);
    return () => {
      stopLink();
      ed.destroy();
      setEditor(null);
    };
  }, []);

  // The canvas must keep its place in the tree while the chrome mounts around it, or React would
  // replace the element the editor draws on. So the chrome slots switch, and <main> never moves.
  return (
    <div className="flex h-full flex-col">
      {editor ? (
        <EditorContext value={editor}>
          <Header />
        </EditorContext>
      ) : (
        <div className="min-h-[46px] border-b border-line bg-chrome" />
      )}
      <div className="relative flex min-h-0 flex-1">
        {editor ? (
          <EditorContext value={editor}>
            <ToolRail />
          </EditorContext>
        ) : (
          <div className="w-[52px] flex-none border-r border-line" />
        )}
        <div className="relative flex min-w-0 flex-1">
          <main ref={stage} className="relative min-w-0 flex-1 overflow-hidden bg-paper">
            <canvas ref={canvas} tabIndex={0} aria-label="Drawing sheet" className="absolute inset-0 block h-full w-full touch-none outline-none" />
            {editor && (
              <EditorContext value={editor}>
                <StageChrome />
              </EditorContext>
            )}
            <input
              ref={text}
              hidden
              aria-label="Label text"
              spellCheck={false}
              className="absolute z-[4] min-w-[90px] border border-dashed border-accent bg-paper px-[3px] font-sans font-medium text-ink outline-none"
            />
          </main>
          {editor && (
            <EditorContext value={editor}>
              <ModelSlot />
            </EditorContext>
          )}
        </div>
        {editor && (
          <EditorContext value={editor}>
            <InspectorSlot />
          </EditorContext>
        )}
      </div>
      {editor ? (
        <EditorContext value={editor}>
          <StatusBar />
        </EditorContext>
      ) : (
        <div className="min-h-[27px] border-t border-line" />
      )}
    </div>
  );
}

function StageChrome() {
  const ui = useUI();
  return (
    <>
      {ui.example && <ExampleNote />}
      {ui.tool === "board" && <BoardOptions />}
      {ui.tool === "offset" && <OffsetOptions />}
      {ui.tool === "slice" && <SliceOptions />}
      <ZoomControls />
      <Toast />
    </>
  );
}

/* One element for both layouts, so going from split to full keeps the camera. In full it covers the sheet,
   which stays mounted underneath because the editor owns its canvas. */
function ModelSlot() {
  const { layout } = useUI();
  if (layout === "sheet") return null;
  return (
    <div className={layout === "split" ? "relative w-[42%] flex-none border-l border-line" : "absolute inset-0 z-[7]"}>
      <ModelView />
    </div>
  );
}

function InspectorSlot() {
  const { inspectorOpen } = useUI();
  return inspectorOpen ? <Inspector /> : null;
}
