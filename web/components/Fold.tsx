import { Fragment, type ReactNode } from "react";
import { moreSummary, splitRows } from "../lib/lists";

/** One row of a foldable list: its element, and the label its summary counts it under ("already open"). */
export interface FoldRow {
  key: string;
  node: ReactNode;
  label: string;
}

const nodes = (rows: readonly FoldRow[]): ReactNode => rows.map((row) => <Fragment key={row.key}>{row.node}</Fragment>);

const summaryOf = (rows: readonly FoldRow[], hidden: readonly FoldRow[]): string => moreSummary(rows.length, hidden.map((row) => row.label));

/** A table card that shows five rows of a long table and keeps the rest behind a native "show all". */
export function FoldTable({ caption, head, rows }: { caption: string; head: ReactNode; rows: readonly FoldRow[] }) {
  const { shown, hidden } = splitRows(rows);
  return (
    <div className="card table-card scroll-x">
      <table>
        <caption>{caption}</caption>
        <thead>{head}</thead>
        <tbody>{nodes(shown)}</tbody>
      </table>
      {hidden.length === 0 ? null : (
        <details className="fold">
          <summary>{summaryOf(rows, hidden)}</summary>
          <table>
            <caption className="sr">{caption}, the rest</caption>
            <thead>{head}</thead>
            <tbody>{nodes(hidden)}</tbody>
          </table>
        </details>
      )}
    </div>
  );
}

/** Cards in a stack: five stay, the rest go behind a "show all". */
export function FoldStack({ rows }: { rows: readonly FoldRow[] }) {
  const { shown, hidden } = splitRows(rows);
  return (
    <>
      {nodes(shown)}
      {hidden.length === 0 ? null : (
        <details className="disclosure">
          <summary>{summaryOf(rows, hidden)}</summary>
          <div className="stack">{nodes(hidden)}</div>
        </details>
      )}
    </>
  );
}

/** A plain list (`<li>` rows): five stay, the rest go behind a "show all". */
export function FoldList({ rows, className }: { rows: readonly FoldRow[]; className: string }) {
  const { shown, hidden } = splitRows(rows);
  return (
    <>
      <ul className={className}>{nodes(shown)}</ul>
      {hidden.length === 0 ? null : (
        <details>
          <summary>{summaryOf(rows, hidden)}</summary>
          <ul className={className}>{nodes(hidden)}</ul>
        </details>
      )}
    </>
  );
}
