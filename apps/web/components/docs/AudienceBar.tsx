import { AudienceSeg } from "./AudienceSeg";
import { ThemeToggle } from "./ThemeToggle";

export function AudienceBar() {
  return (
    <div className="docs-audience">
      <AudienceSeg />
      <ThemeToggle />
    </div>
  );
}
