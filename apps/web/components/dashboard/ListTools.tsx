import styles from "./Records.module.css";

/**
 * The search and the sort menu of a tab, the site's only controls outside its one form (tests/showcase-claims.ts holds
 * them to this): no form and no name, so nothing can send them, and nothing is kept. What is typed or chosen only filters
 * and orders the rows that are already on the page.
 */
export function ListTools({ what, search, onSearch, sort, sorts, onSort }: { what: "markets" | "roles"; search: string; onSearch: (text: string) => void; sort: number; sorts: readonly string[]; onSort: (place: number) => void }) {
  return (
    <div className={styles.tools}>
      <input className={styles.search} type="search" aria-label={`Search ${what}`} placeholder={`Search ${what}`} autoComplete="off" value={search} onChange={(event) => onSearch(event.target.value)} />
      <select className={styles.sort} aria-label="Sort" autoComplete="off" value={sort} onChange={(event) => onSort(Number(event.target.value))}>
        {sorts.map((label, place) => (
          <option key={label} value={place}>{label}</option>
        ))}
      </select>
    </div>
  );
}
