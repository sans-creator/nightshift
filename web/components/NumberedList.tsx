import type { CSSProperties, ReactNode } from "react";
import { numberColumnWidth } from "../lib/lists";

export interface NumberedItem {
  key: string | number;
  node: ReactNode;
}

/**
 * An <ol> that draws its own numbers in a right-aligned, tabular column sized to the widest number,
 * so 1 to 999 line up and none is clipped; long text wraps under the text, not the number.
 */
export function NumberedList({ items, className }: { items: readonly NumberedItem[]; className?: string }) {
  const style = { "--num-w": numberColumnWidth(items.length) } as CSSProperties;
  return (
    <ol className={className ? `numbered ${className}` : "numbered"} style={style}>
      {items.map((item, index) => (
        <li key={item.key}>
          <span className="n" aria-hidden="true">{index + 1}.</span>
          <span className="t">{item.node}</span>
        </li>
      ))}
    </ol>
  );
}
