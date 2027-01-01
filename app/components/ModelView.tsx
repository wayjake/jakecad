import { Component, lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { VIEW_ORDER, VIEWS } from "~/cad/views";
import { useEditor, useUI } from "./editor-context";
import type { Camera, Look } from "./ModelCanvas";

const ModelCanvas = lazy(() => import("./ModelCanvas"));

const chip = "h-[26px] cursor-pointer rounded-[5px] border border-line bg-chrome px-2 text-[13px] hover:bg-chrome-2";

/** The slices on the sheet, put together as solid parts. Fills whatever box it is placed in. */
export function ModelView() {
  const ed = useEditor();
  const { model, selection, units, modelDims } = useUI();
  const [look, setLook] = useState<Look>({ from: "iso" });
  const pick = useCallback((ids: string[], add: boolean) => ed.selectIds(add ? [...ed.core.selection(), ...ids] : ids), [ed]);

  const count = model?.solids.length ?? 0,
    views = model?.views.length ?? 0;
  const cams: [Camera, string, string][] = [["iso", "3D", "From the front corner"], ...VIEW_ORDER.map((v) => [v, VIEWS[v].short, `From the ${VIEWS[v].label.toLowerCase()} (${VIEWS[v].also})`] as [Camera, string, string])];

  return (
    <section aria-label="3D model" className="absolute inset-0 overflow-hidden bg-paper">
      {model && count > 0 && (
        <Guard fallback={<Message title="3D isn't available">The 3D view could not start in this browser. The sheet still works as usual.</Message>}>
          <Suspense fallback={null}>
            <ModelCanvas model={model} selection={selection} look={look} dims={modelDims ? units : null} onPick={pick} />
          </Suspense>
        </Guard>
      )}
      {count === 0 ? (
        <Message title={views ? "Nothing in the slices yet" : "No slices yet"}>
          {views
            ? "Draw parts inside a slice and they show up here."
            : "Frame each view of the piece with the Slice tool, such as the front (South) and a side (East). Parts with the same name and matching sizes join up into one solid."}
          <button
            className="btn mt-3 border-line"
            onClick={() => {
              ed.setLayout("split");
              ed.setTool(views ? "rect" : "slice");
            }}
          >
            {views ? "Draw a part" : "Add a slice"} <span className="kbd">{views ? "R" : "W"}</span>
          </button>
        </Message>
      ) : (
        <div className="absolute left-3 top-3 flex flex-wrap gap-1" role="group" aria-label="Look from">
          {cams.map(([cam, label, tip]) => (
            <button key={cam} title={tip} className={chip} onClick={() => setLook({ from: cam })}>
              {label}
            </button>
          ))}
          <button
            aria-pressed={modelDims}
            title="Show sizes: of the whole piece, or of the part you pick"
            className={"ml-1.5 " + (modelDims ? chip.replace("bg-chrome ", "!border-ink !bg-ink text-chrome ") : chip)}
            onClick={() => ed.toggleModelDims()}
          >
            Sizes
          </button>
        </div>
      )}
      {model && (count > 0 || model.issues.length > 0) && (
        <div className="absolute bottom-3 left-3 flex max-h-[40%] max-w-[min(360px,calc(100%-24px))] flex-col gap-1 overflow-y-auto rounded-lg border border-line bg-chrome px-3 py-2 text-[13px]">
          <b className="font-semibold tabular-nums">
            {count} {count === 1 ? "part" : "parts"} from {views} {views === 1 ? "view" : "views"}
          </b>
          {model.issues.map((i) => (
            <button
              key={i.text}
              title={i.ids.length ? "Select on the sheet" : undefined}
              disabled={!i.ids.length}
              onClick={() => ed.selectIds(i.ids)}
              className={"border-0 bg-transparent p-0 text-left enabled:cursor-pointer enabled:hover:underline " + (i.level === "warn" ? "text-accent" : "text-muted")}
            >
              {i.text}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** Shows the fallback if WebGL can't start or the 3D code fails to load. */
class Guard extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="absolute inset-0 grid place-items-center p-6">
      <div className="flex max-w-[300px] flex-col items-start text-[13px] text-muted">
        <h2 className="m-0 mb-1.5 font-display text-[21px] font-semibold uppercase leading-[1.1] tracking-[0.03em] text-ink">{title}</h2>
        {children}
      </div>
    </div>
  );
}
