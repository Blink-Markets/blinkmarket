import { demoScript } from "./script.ts";

/** A corner tag on every demo section that draws run data, shown only while the run is the committed sample. */
export function SampleBadge({ show }: { show: boolean }) {
  if (!show) return null;
  return <div style={{ position: "absolute", right: 48, bottom: 30, zIndex: 9, padding: "6px 16px", borderRadius: 99, border: "2px solid #d4562f", color: "#d4562f", background: "#f4f1ea", fontSize: 24, letterSpacing: ".08em" }}>{demoScript.sampleBadge}</div>;
}
