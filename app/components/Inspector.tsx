import { useEffect, useRef, useState } from "react";
import type { FieldView } from "~/cad/editor";
import { useEditor, useUI } from "./editor-context";

export function Inspector() {
  const ed = useEditor();
  const { inspector: v, parts } = useUI();

  const acts = (
    <div className="mt-3 flex flex-wrap gap-1.5">
      <button className="btn border-line text-[13px]" title="Ctrl/⌘ D" onClick={() => (ed.duplicateSel(), ed.focus())}>
        Duplicate
      </button>
      <button className="btn border-line text-[13px]" title="Delete key" onClick={() => (ed.deleteSel(), ed.focus())}>
        Delete
      </button>
    </div>
  );

  return (
    <aside
      aria-label="Properties"
      className="flex w-[268px] flex-none flex-col gap-[18px] overflow-y-auto border-l border-line bg-chrome px-3 pb-[22px] pt-3.5 max-[820px]:absolute max-[820px]:inset-y-0 max-[820px]:right-0 max-[820px]:z-[5] max-[820px]:max-w-[86%] max-[820px]:shadow-[-8px_0_24px_rgb(0_0_0/.18)]"
    >
      <section>
        {v.mode === "none" && (
          <>
            <h2 className="m-0 mb-2.5 font-display text-[21px] font-semibold uppercase leading-[1.1] tracking-[0.03em]">Nothing selected</h2>
            <p className="m-0 text-[13px] text-muted">
              Pick a tool on the left and click on the sheet. Select a part to see its exact size here and type a new one.
            </p>
          </>
        )}
        {v.mode === "multi" && (
          <>
            <h2 className="m-0 mb-2.5 font-display text-[21px] font-semibold uppercase leading-[1.1] tracking-[0.03em]">{v.count} things selected</h2>
            <div className="flex flex-col gap-[3px] text-xs text-muted">
              <span>Overall size</span>
              <div className="flex min-h-[30px] items-center text-sm tabular-nums text-ink">{v.size}</div>
            </div>
            {acts}
          </>
        )}
        {v.mode === "one" && (
          <>
            <h2 className="m-0 mb-2.5 font-display text-[21px] font-semibold uppercase leading-[1.1] tracking-[0.03em]">{v.kind}</h2>
            <div className="grid grid-cols-2 gap-2">
              {v.fields.map((f) => (
                <Field key={v.id + ":" + f.k} f={f} />
              ))}
            </div>
            {acts}
          </>
        )}
      </section>

      {parts.length > 0 && (
        <section>
          <h2 className="eyebrow">Parts on the sheet</h2>
          <ul className="-mx-2 m-0 list-none p-0">
            {parts.map((g) => (
              <li key={g.key}>
                <button
                  title="Select on the sheet"
                  onClick={() => ed.selectIds(g.ids)}
                  className="flex w-full cursor-pointer items-baseline justify-between gap-2.5 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[13px] hover:bg-chrome-2"
                >
                  <span className="[overflow-wrap:anywhere]">
                    <b className="font-semibold tabular-nums">{g.count} × </b>
                    {g.name}
                  </span>
                  <span className="whitespace-nowrap tabular-nums text-muted">{g.size}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2 className="eyebrow">With Claude</h2>
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-[13px] text-muted">
          <li>
            <b className="font-semibold text-ink">Point at it:</b> select a part here, then ask Claude about “this one”. It sees your selection live.
          </li>
          <li>
            <b className="font-semibold text-ink">Watch it build:</b> what Claude adds or changes flashes on the sheet. <span className="kbd">⌘ Z</span> undoes it.
          </li>
        </ul>
      </section>

      <section>
        <h2 className="eyebrow">Working fast</h2>
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-[13px] text-muted">
          <li>
            <b className="font-semibold text-ink">Exact sizes:</b> start a shape, type <span className="kbd">36</span>, <span className="kbd">3' 2 1/2</span> or{" "}
            <span className="kbd">900mm</span>, press <span className="kbd">Enter</span>. Rectangles take <span className="kbd">24,36</span>.
          </li>
          <li>
            <b className="font-semibold text-ink">Parallel copies:</b> pick Offset <span className="kbd">O</span>, click a line, type the distance, press{" "}
            <span className="kbd">Enter</span>. Each further <span className="kbd">Enter</span> adds another.
          </li>
          <li>
            <b className="font-semibold text-ink">See it in 3D:</b> frame each view with Slice <span className="kbd">W</span>, then press <span className="kbd">3</span>. Parts with the same name in two views join up.
          </li>
          <li>
            <b className="font-semibold text-ink">Straight lines:</b> hold <span className="kbd">Shift</span> to lock to 45° steps.
          </li>
          <li>
            <b className="font-semibold text-ink">Move around:</b> scroll or pinch to zoom, hold <span className="kbd">Space</span> and drag to pan.
          </li>
          <li>
            <b className="font-semibold text-ink">Copy a part:</b> hold <span className="kbd">Alt</span> while dragging it.
          </li>
          <li>
            <b className="font-semibold text-ink">Ignore snapping once:</b> hold <span className="kbd">Ctrl</span> or <span className="kbd">⌘</span>.
          </li>
        </ul>
      </section>
    </aside>
  );
}

/** One property. Shows the live value until you type; Enter or leaving the field applies it. */
function Field({ f }: { f: FieldView }) {
  const ed = useEditor();
  const [draft, setDraft] = useState(String(f.value));
  const [bad, setBad] = useState(false);
  const focused = useRef(false);
  const cancelled = useRef(false); // Escape: the blur that follows must not apply the draft
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focused.current) setDraft(String(f.value));
  }, [f.value]);

  const flagBad = () => {
    setBad(true);
    setTimeout(() => setBad(false), 1000);
  };
  const commit = () => {
    const r = ed.commitField(f.k, draft);
    if (r.text !== undefined) setDraft(r.text);
    if (!r.ok) flagBad();
  };

  if (f.type === "ro")
    return (
      <div className={"flex min-w-0 flex-col gap-[3px] text-xs text-muted " + (f.wide ? "col-span-2" : "")}>
        <span>{f.label}</span>
        <div className="flex min-h-[30px] items-center text-sm tabular-nums text-ink">{String(f.value)}</div>
      </div>
    );

  if (f.type === "choice")
    return (
      <label className={"flex min-w-0 flex-col gap-[3px] text-xs text-muted " + (f.wide ? "col-span-2" : "")}>
        <span>{f.label}</span>
        <select value={String(f.value)} onChange={(e) => ed.commitField(f.k, e.target.value)} className="h-[30px] rounded-md border border-line bg-paper px-1.5 text-sm text-ink">
          {f.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );

  if (f.type === "bool")
    return (
      <label className="col-span-2 flex min-h-[30px] items-center gap-2 text-[13px] text-ink">
        <input type="checkbox" checked={!!f.value} onChange={(e) => ed.commitField(f.k, e.target.checked)} />
        <span>{f.label}</span>
      </label>
    );

  return (
    <label title={f.tip} className={"flex min-w-0 flex-col gap-[3px] text-xs text-muted " + (f.wide ? "col-span-2" : "")}>
      <span>{f.label}</span>
      <div
        className={
          "flex h-[30px] items-center rounded-md border bg-paper focus-within:border-accent " +
          (bad ? "border-accent shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]" : "border-line")
        }
      >
        <input
          ref={input}
          value={draft}
          placeholder={f.placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => {
            focused.current = true;
            e.target.select();
          }}
          onBlur={() => {
            focused.current = false;
            if (cancelled.current) cancelled.current = false;
            else if (draft !== String(f.value)) commit();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              commit();
              requestAnimationFrame(() => input.current?.select());
            } else if (e.key === "Escape") {
              cancelled.current = true;
              setDraft(String(f.value));
              ed.focus();
            } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && f.type !== "text") {
              e.preventDefault();
              const r = ed.stepField(f.k, draft, e.key === "ArrowUp" ? 1 : -1);
              if (r?.text !== undefined) setDraft(r.text);
              requestAnimationFrame(() => input.current?.select());
            }
          }}
          className="h-full w-full min-w-0 flex-1 border-0 bg-transparent px-2 text-sm tabular-nums text-ink outline-none"
        />
        {f.unit && <i className="pr-2 text-xs not-italic text-muted">{f.unit}</i>}
      </div>
    </label>
  );
}
