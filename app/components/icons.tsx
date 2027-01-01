import type { ReactNode } from "react";

export function Icon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 20 20" className="icon-svg" aria-hidden="true">
      {children}
    </svg>
  );
}

export const icons = {
  select: <path d="M4.5 2.5V15l3.4-2.9 2.3 5 2-.9-2.3-5 4.6-.2z" />,
  pan: (
    <path d="M10 2.5v15M2.5 10h15M10 2.5L7.7 4.8M10 2.5l2.3 2.3M10 17.5l-2.3-2.3M10 17.5l2.3-2.3M2.5 10l2.3-2.3M2.5 10l2.3 2.3M17.5 10l-2.3-2.3M17.5 10l-2.3 2.3" />
  ),
  line: (
    <>
      <path d="M4.5 15.5l11-11" />
      <circle cx="4.5" cy="15.5" r="1.5" fill="currentColor" />
      <circle cx="15.5" cy="4.5" r="1.5" fill="currentColor" />
    </>
  ),
  rect: <rect x="3" y="5" width="14" height="10" />,
  board: (
    <>
      <path d="M2.5 13l12-9 3 4-12 9z" />
      <path d="M6.4 13.4l8-6" />
    </>
  ),
  circle: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <circle cx="10" cy="10" r=".9" fill="currentColor" />
    </>
  ),
  offset: (
    <>
      <path d="M3.5 13l9.5-9.5" />
      <path d="M7 16.5L16.5 7" strokeDasharray="2.2 2.6" />
    </>
  ),
  dim: <path d="M3 4v12M17 4v12M3 10h14M5.5 7.5L3 10l2.5 2.5M14.5 7.5L17 10l-2.5 2.5" />,
  measure: (
    <>
      <path d="M3 13.5L13.5 3 17 6.5 6.5 17z" />
      <path d="M6.6 9.9l1.6 1.6M9.1 7.4l1.6 1.6M11.6 4.9l1.6 1.6" />
    </>
  ),
  slice: (
    <>
      <path d="M3 7.5h14v9H3z" strokeDasharray="2.4 2" />
      <path d="M3 4h7" strokeWidth="3" />
    </>
  ),
  text: <path d="M4.5 5.5V4h11v1.5M10 4v12M7.5 16h5" />,
  undo: <path d="M7 4.5L3.5 8 7 11.5M4 8h7.5a4.25 4.25 0 010 8.5H9" />,
  redo: <path d="M13 4.5L16.5 8 13 11.5M16 8H8.5a4.25 4.25 0 000 8.5H11" />,
  panel: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="1.5" />
      <path d="M12.5 4v12" />
    </>
  ),
  minus: <path d="M5 10h10" />,
  plus: <path d="M5 10h10M10 5v10" />,
};
