import { useSelectedLayoutSegments } from "next/navigation";

/**
 * The path of the docs page on screen, as the registry has it: "/docs", "/docs/agents". For a component of the docs layout.
 * `usePathname` begins with the browser's address, which is already another one when a person went back before the
 * scripts ran: what is drawn from it then does not match the page that was loaded. This follows the page. It also has no
 * slash at the end in the static export.
 */
export const useDocsPath = (): string => ["/docs", ...useSelectedLayoutSegments()].join("/");
