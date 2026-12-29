import type { ReactNode } from "react";
import styles from "./Skeleton.module.css";

// The shape of what is being read, drawn while it is read. It carries no words: the page says in one status
// line that it is reading, and assistive technology skips the shape.

export function Placeholder({ children }: { children: ReactNode }) {
  return <div className={styles.placeholder} aria-hidden="true" data-testid="skeleton">{children}</div>;
}

export function Bone({ width = "100%", height = 16 }: { width?: number | string; height?: number | string }) {
  return <span className={styles.bone} style={{ width, height }} />;
}
