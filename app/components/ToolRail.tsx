import type { Tool } from "~/cad/types";
import { Icon, icons } from "./icons";
import { useEditor, useUI } from "./editor-context";

const GROUPS: { tool: Tool; key: string; label: string; title: string }[][] = [
  [
    { tool: "select", key: "V", label: "Select", title: "Select and move (V)" },
    { tool: "pan", key: "H", label: "Pan", title: "Pan the sheet (H, or hold Space)" },
  ],
  [
    { tool: "line", key: "L", label: "Line", title: "Line (L)" },
    { tool: "rect", key: "R", label: "Rectangle", title: "Rectangle (R)" },
    { tool: "board", key: "B", label: "Board", title: "Board: a fixed-width plank drawn at any angle (B)" },
    { tool: "circle", key: "C", label: "Circle", title: "Circle (C)" },
    { tool: "offset", key: "O", label: "Offset", title: "Offset: copy a line or an edge in parallel at an exact distance (O)" },
  ],
  [
    { tool: "dim", key: "D", label: "Dimension", title: "Dimension: a measurement that stays on the drawing (D)" },
    { tool: "measure", key: "M", label: "Tape measure", title: "Tape measure: check a distance without adding anything (M)" },
    { tool: "text", key: "T", label: "Text label", title: "Text label (T)" },
  ],
  [
    { tool: "slice", key: "W", label: "Slice", title: "Slice: frame one view of the piece (front, side, top…) to build the 3D model (W)" },
  ],
];

export function ToolRail() {
  const ed = useEditor();
  const { tool } = useUI();
  return (
    <nav className="scrollbar-none flex w-[52px] flex-none flex-col gap-[3px] overflow-y-auto border-r border-line p-1.5" aria-label="Drawing tools">
      {GROUPS.map((group, gi) => (
        <div key={gi} className="contents">
          {gi > 0 && <hr className="mx-auto my-1 w-[26px] border-0 border-t border-line" />}
          {group.map((t) => {
            const on = tool === t.tool;
            return (
              <button
                key={t.tool}
                aria-pressed={on}
                aria-label={t.label}
                title={t.title}
                onClick={() => ed.setTool(t.tool)}
                className={
                  "relative grid h-10 w-10 flex-none cursor-pointer place-items-center rounded-[7px] border-0 " +
                  (on ? "bg-accent text-on-accent" : "bg-transparent hover:bg-chrome-2")
                }
              >
                <Icon>{icons[t.tool]}</Icon>
                <kbd className={"absolute bottom-0.5 right-[3px] font-display text-[10px] font-semibold leading-none " + (on ? "text-inherit opacity-85" : "text-muted")}>
                  {t.key}
                </kbd>
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
