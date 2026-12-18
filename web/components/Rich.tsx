import { parseMarkdown, type Inline } from "../lib/text";

function Inlines({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "bold" ? <strong key={index}>{part.text}</strong> : part.kind === "code" ? <code key={index}>{part.text}</code> : part.text,
      )}
    </>
  );
}

/** Renders the safe markdown subset as React nodes: nothing is ever injected as HTML. */
export function Rich({ text }: { text: string }) {
  return (
    <>
      {parseMarkdown(text).map((block, index) =>
        block.kind === "p" ? (
          <p key={index}><Inlines parts={block.inline} /></p>
        ) : (
          <ul key={index}>{block.items.map((item, at) => <li key={at}><Inlines parts={item} /></li>)}</ul>
        ),
      )}
    </>
  );
}
