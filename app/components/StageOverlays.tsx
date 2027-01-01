import { useEffect, useRef, useState } from "react";
import type { BoardSide } from "~/cad/types";
import { VIEW_ORDER, VIEWS } from "~/cad/views";
import { Icon, icons } from "./icons";
import { useEditor, useUI } from "./editor-context";

const panel = "rounded-lg border border-line bg-chrome shadow-[0_2px_10px_rgb(0_0_0/.1)]";
const opts =
  "absolute bottom-3 left-1/2 flex w-max max-w-[calc(100%-150px)] -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-1.5 px-2.5 py-1.5 text-[13px] " + panel;
const chip = (on: boolean) =>
  "h-[26px] cursor-pointer rounded-[5px] border px-2 tabular-nums " + (on ? "border-ink bg-ink text-chrome" : "border-line bg-transparent");
const smallInput = "h-[26px] w-16 rounded-[5px] border border-line bg-paper px-1.5";

/** A text field that shows the editor's value until you type in it. */
function useDraft(value: string) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);
  return { draft, setDraft, focused };
}

export function ExampleNote() {
  const ed = useEditor();
  return (
    <div className="absolute left-[30px] top-[30px] flex max-w-[min(470px,calc(100%-44px))] flex-wrap items-center gap-x-3 gap-y-1.5 rounded border border-l-[3px] border-line border-l-accent bg-chrome py-2 pl-3 pr-2.5 text-[13px] shadow-[0_2px_10px_rgb(0_0_0/.1)]">
      <b className="font-display text-xs font-semibold uppercase leading-none tracking-[0.1em] text-accent">Example</b>
      <span className="flex-[1_1_200px]">A 60 in × 24 in workbench, front and side views, sliced for 3D. Change it, or clear the sheet.</span>
      <div className="flex gap-1.5">
        <button className="btn h-[26px] border-line text-[13px]" onClick={() => ed.startBlank()}>
          Start blank
        </button>
        <button className="btn h-[26px] border-line text-[13px]" onClick={() => ed.keepExample()}>
          Keep it
        </button>
      </div>
    </div>
  );
}

export function BoardOptions() {
  const ed = useEditor();
  const ui = useUI();
  const { draft, setDraft, focused } = useDraft(ui.boardCustom);
  const sides: [BoardSide, string, string][] = [
    ["left", "left", "Left of the line you draw"],
    ["center", "centered", "Centered on the line you draw"],
    ["right", "right", "Right of the line you draw"],
  ];
  return (
    <div className={opts}>
      <span className="text-muted">Board width</span>
      <div className="flex flex-wrap gap-1">
        {ui.boardChips.map((c) => (
          <button key={c.value} title={c.tip} aria-pressed={c.active} className={chip(c.active)} onClick={() => ed.setBoardWidth(c.value)}>
            {c.label}
          </button>
        ))}
      </div>
      <input
        aria-label="Custom board width"
        placeholder="custom"
        spellCheck={false}
        className={smallInput}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          ed.setBoardWidthText(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
            ed.focus();
          }
        }}
      />
      <span className="text-muted">Body sits</span>
      <div className="flex flex-wrap gap-1">
        {sides.map(([side, label, tip]) => (
          <button key={side} title={tip} aria-pressed={ui.boardSide === side} className={chip(ui.boardSide === side)} onClick={() => ed.setBoardSide(side)}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function SliceOptions() {
  const ed = useEditor();
  const { sliceView, slicePiece, pieces } = useUI();
  const all = pieces.includes(slicePiece) ? pieces : [...pieces, slicePiece];
  return (
    <div className={opts}>
      <span className="text-muted">Shows the piece from</span>
      <div className="flex flex-wrap gap-1">
        {VIEW_ORDER.map((v) => (
          <button key={v} title={VIEWS[v].also} aria-pressed={sliceView === v} className={chip(sliceView === v)} onClick={() => ed.setSliceView(v)}>
            {VIEWS[v].label}
          </button>
        ))}
      </div>
      {pieces.length > 0 && (
        <>
          <span className="text-muted">of</span>
          <div className="flex flex-wrap gap-1">
            {all.map((p) => (
              <button key={p} aria-pressed={slicePiece === p} className={chip(slicePiece === p)} onClick={() => ed.setSlicePiece(p)}>
                {p || "This piece"}
              </button>
            ))}
            {pieces.includes(slicePiece) && (
              <button className={chip(false)} title="Start another build on the same sheet. Name it in the panel once its first slice is drawn." onClick={() => ed.setSlicePiece()}>
                New piece
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function OffsetOptions() {
  const ed = useEditor();
  const ui = useUI();
  const { draft, setDraft, focused } = useDraft(ui.offsetText);
  return (
    <div className={opts}>
      <label className="text-muted" htmlFor="offsetDist">
        Distance
      </label>
      <input
        id="offsetDist"
        placeholder="3 1/2"
        spellCheck={false}
        autoComplete="off"
        className={smallInput}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          ed.setOffsetText(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") {
            e.currentTarget.blur();
            ed.focus();
          }
        }}
      />
      <span className="text-muted">Enter, or a click on the dashed line, reuses it</span>
    </div>
  );
}

export function ZoomControls() {
  const ed = useEditor();
  const refocus = (fn: () => void) => () => {
    fn();
    ed.focus();
  };
  return (
    <div className={"absolute bottom-3 right-3 flex " + panel} role="group" aria-label="Zoom">
      <button className="btn h-8 min-w-8 !p-0" title="Zoom out (−)" aria-label="Zoom out" onClick={refocus(ed.zoomOut)}>
        <Icon>{icons.minus}</Icon>
      </button>
      <button className="btn h-8 text-[13px]" title="Fit the whole drawing (F)" onClick={refocus(ed.zoomFit)}>
        Fit
      </button>
      <button className="btn h-8 min-w-8 !p-0" title="Zoom in (+)" aria-label="Zoom in" onClick={refocus(ed.zoomIn)}>
        <Icon>{icons.plus}</Icon>
      </button>
    </div>
  );
}

export function Toast() {
  const ed = useEditor();
  const { toast } = useUI();
  if (!toast) return null;
  return (
    <div
      role="status"
      className="absolute bottom-[58px] left-1/2 z-[6] flex w-max max-w-[calc(100%-24px)] -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-ink px-3 py-2 text-[13px] text-chrome shadow-[0_6px_20px_rgb(0_0_0/.2)]"
    >
      <span>{toast.msg}</span>
      {toast.actions.map((label, i) => (
        <button key={label} className="h-[26px] cursor-pointer rounded-[5px] border border-current bg-transparent px-[9px] text-inherit" onClick={() => ed.toastAction(i)}>
          {label}
        </button>
      ))}
    </div>
  );
}
