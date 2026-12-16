import { useReadout, useUI } from "./editor-context";

export function StatusBar() {
  const ui = useUI();
  return (
    <footer className="flex min-h-[27px] flex-none flex-wrap items-center gap-x-4 gap-y-0.5 border-t border-line px-2.5 py-1 text-[12.5px] text-muted">
      <span className="min-w-0 flex-[1_1_260px]">{ui.hint}</span>
      <ClaudeLink />
      <span className="whitespace-nowrap" title={ui.sync.tip}>
        {ui.sync.text}
      </span>
      <Readout />
    </footer>
  );
}

/** Whether Claude can reach this tab, and what it last did. */
function ClaudeLink() {
  const { link, activity } = useUI();
  let dot = "bg-muted/50",
    text = "Claude: not connected",
    tip = "The realtime link to the dev server is down, so Claude's JakeCAD tools can't reach this tab.";
  if (link.status === "connecting") {
    text = "Claude: connecting…";
    tip = "Connecting to the realtime hub on the dev server.";
  } else if (link.status === "live" && link.agents === 0) {
    dot = "bg-dim";
    text = "Claude: ready";
    tip = "Linked to the dev server. Start a Claude Code session in this project to use the jakecad MCP tools.";
  } else if (link.status === "live") {
    dot = "bg-claude";
    text = link.agents > 1 ? `Claude: ${link.agents} sessions` : "Claude: connected";
    tip = "Claude can see your selection and edit this drawing. Its changes flash on the sheet.";
  }
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap" title={tip}>
      <i className={"inline-block h-2 w-2 rounded-full " + dot} aria-hidden="true" />
      {activity ? <span className="font-medium text-claude">{activity}</span> : <span>{text}</span>}
    </span>
  );
}

function Readout() {
  const r = useReadout();
  return <span className="whitespace-nowrap tabular-nums text-ink">{r}</span>;
}
