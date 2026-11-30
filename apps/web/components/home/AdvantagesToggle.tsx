"use client";

import { useState } from "react";
import styles from "./AdvantagesToggle.module.css";

export function AdvantagesToggle({ total }: { total: number }) {
  const [expanded, setExpanded] = useState(false);

  function toggle() {
    const next = !expanded;
    setExpanded(next);
    const section = document.getElementById("why-blink");
    if (next) section?.setAttribute("data-expanded", "true");
    else section?.removeAttribute("data-expanded");
  }

  return (
    <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={toggle}>
      {expanded ? "Show fewer advantages" : `Show all ${total} advantages`}
    </button>
  );
}
