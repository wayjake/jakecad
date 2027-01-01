import { useEffect, useRef, useState } from "react";
import type { Layout } from "~/cad/types";
import { Icon, icons } from "./icons";
import { useEditor, useUI } from "./editor-context";

const GRID_IN: [string, string][] = [["auto", "Auto"], ["1", "1″"], ["0.5", "1/2″"], ["0.25", "1/4″"], ["0.125", "1/8″"], ["0.0625", "1/16″"], ["off", "Off"]];
const GRID_MM: [string, string][] = [["auto", "Auto"], ["10", "10 mm"], ["5", "5 mm"], ["1", "1 mm"], ["0.5", "0.5 mm"], ["off", "Off"]];

const LAYOUTS: [Layout, string, string][] = [
  ["sheet", "Sheet", "The drawing alone"],
  ["split", "Split", "The drawing with the 3D model beside it"],
  ["model", "3D", "The 3D model alone"],
];

const sep = <span className="mx-[3px] h-[22px] w-px flex-none bg-line" />;
const toggle = (on: boolean) =>
  "btn flex-none border-line " + (on ? "!border-ink !bg-ink text-chrome hover:!bg-ink" : "");

export function Header() {
  const ed = useEditor();
  const ui = useUI();
  const [name, setName] = useState(ui.docName);
  const nameFocused = useRef(false);
  useEffect(() => {
    if (!nameFocused.current) setName(ui.docName);
  }, [ui.docName]);

  const gridOpts = ui.units === "mm" ? GRID_MM : GRID_IN;
  const gridValue = gridOpts.some(([v]) => v === ui.gridStep) ? ui.gridStep : "auto";

  return (
    <header className="flex min-h-[46px] flex-none items-center border-b border-line bg-chrome">
      <div className="scrollbar-none flex h-[46px] min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-2.5 [&>*]:flex-none">
        <div className="flex items-center gap-2 whitespace-nowrap font-display text-[19px] font-semibold uppercase leading-none tracking-[0.05em]">
          <i
            aria-hidden="true"
            className="h-[15px] w-[15px] border-[1.5px] border-ink"
            style={{ background: "linear-gradient(135deg, var(--color-accent) 50%, transparent 50%)" }}
          />
          <span className="max-[1100px]:hidden">JakeCAD</span>
        </div>
        <input
          aria-label="Drawing name"
          maxLength={80}
          spellCheck={false}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            ed.setDocName(e.target.value);
          }}
          onFocus={() => (nameFocused.current = true)}
          onBlur={() => (nameFocused.current = false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") ed.focus();
          }}
          className="h-[30px] w-[168px] rounded-md border border-transparent bg-transparent px-2 font-medium hover:border-line focus:border-accent focus:bg-paper focus:outline-none max-[900px]:w-[130px]"
        />
        {sep}
        <button className="btn !p-0" title="Undo (Ctrl/⌘ Z)" aria-label="Undo" disabled={!ui.canUndo} onClick={() => (ed.undo(), ed.focus())}>
          <Icon>{icons.undo}</Icon>
        </button>
        <button className="btn !p-0" title="Redo (Ctrl/⌘ Shift Z)" aria-label="Redo" disabled={!ui.canRedo} onClick={() => (ed.redo(), ed.focus())}>
          <Icon>{icons.redo}</Icon>
        </button>
        {sep}
        <div className="inline-flex overflow-hidden rounded-md border border-line" role="group" aria-label="Units">
          {(["in", "mm"] as const).map((u) => (
            <button
              key={u}
              aria-pressed={ui.units === u}
              title={u === "in" ? "Fractional inches" : "Millimetres"}
              onClick={() => (ed.setUnits(u), ed.focus())}
              className={"h-7 cursor-pointer border-0 px-2.5 font-medium " + (ui.units === u ? "bg-ink text-chrome" : "bg-transparent")}
            >
              {u}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-muted" title="How far apart points land when nothing else is nearby">
          <span className="max-[900px]:hidden">Grid snap</span>
          <select
            aria-label="Grid snap"
            value={gridValue}
            onChange={(e) => ed.setGridStep(e.target.value)}
            className="h-[30px] rounded-md border border-line bg-chrome px-1 text-ink"
          >
            {gridOpts.map(([v, t]) => (
              <option key={v} value={v}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <button
          className={toggle(ui.objSnap)}
          aria-pressed={ui.objSnap}
          title="Snap to corners, midpoints, centers and edges of what you have drawn (S)"
          onClick={() => (ed.toggleObjSnap(), ed.focus())}
        >
          <span className="max-[900px]:hidden">Snap to parts</span>
          <span className="min-[901px]:hidden">Snap</span>
        </button>
        <button className={toggle(ui.sizes)} aria-pressed={ui.sizes} title="Label every rectangle with its size" onClick={() => (ed.toggleSizes(), ed.focus())}>
          <span className="max-[900px]:hidden">Size labels</span>
          <span className="min-[901px]:hidden">Sizes</span>
        </button>
        {sep}
        <div className="inline-flex overflow-hidden rounded-md border border-line" role="group" aria-label="Layout">
          {LAYOUTS.map(([l, label, tip]) => (
            <button
              key={l}
              aria-pressed={ui.layout === l}
              title={tip + " (3 switches)"}
              onClick={() => ed.setLayout(l)}
              className={"h-7 cursor-pointer border-0 px-2.5 font-medium " + (ui.layout === l ? "bg-ink text-chrome" : "bg-transparent")}
            >
              {label}
            </button>
          ))}
        </div>
        {sep}
        <FileMenu />
        <button
          className={"btn !p-0 " + (ui.inspectorOpen ? "bg-chrome-2" : "")}
          aria-pressed={ui.inspectorOpen}
          title="Show or hide the properties panel"
          aria-label="Properties panel"
          onClick={() => ed.toggleInspector()}
        >
          <Icon>{icons.panel}</Icon>
        </button>
      </div>
    </header>
  );
}

function FileMenu() {
  const ed = useEditor();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const r = btn.current!.getBoundingClientRect();
    const w = menu.current?.offsetWidth || 240;
    setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) });
    menu.current?.querySelector("button")?.focus();
    const away = (e: PointerEvent) => {
      if (!(e.target as Element).closest("[data-file-menu]")) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const act = (k: "new" | "example" | "save" | "png" | "open") => {
    setOpen(false);
    if (k === "open") file.current?.click();
    else ed.fileAction(k);
  };
  const item = "flex w-full cursor-pointer justify-between gap-4 rounded-[5px] border-0 bg-transparent px-[9px] py-[7px] text-left hover:bg-chrome-2 focus:bg-chrome-2 focus:outline-none";

  return (
    <>
      <button ref={btn} data-file-menu className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        File
      </button>
      {open && (
        <div
          ref={menu}
          data-file-menu
          role="menu"
          className="fixed z-20 min-w-[230px] rounded-lg border border-line bg-chrome p-[5px] shadow-[0_10px_30px_rgb(0_0_0/.2)]"
          style={pos}
        >
          <button role="menuitem" className={item} onClick={() => act("new")}>
            New blank drawing
          </button>
          <button role="menuitem" className={item} onClick={() => act("example")}>
            Load the example bench
          </button>
          <hr className="my-1 border-0 border-t border-line" />
          <button role="menuitem" className={item} onClick={() => act("open")}>
            Open a drawing file… <small className="text-muted">.json</small>
          </button>
          <button role="menuitem" className={item} onClick={() => act("save")}>
            Save a drawing file <small className="text-muted">.json</small>
          </button>
          <button role="menuitem" className={item} onClick={() => act("png")}>
            Export a picture <small className="text-muted">.png</small>
          </button>
        </div>
      )}
      <input
        ref={file}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          const f = e.target.files && e.target.files[0];
          e.target.value = "";
          if (f) ed.openFile(f);
        }}
      />
    </>
  );
}
