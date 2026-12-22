import { safeCitationHref } from "@/lib/generation-citations";

type Citation = { url?: unknown; title?: unknown; citedText?: unknown };

export function GenerationCitations({ citations, label, sourceLabel }: { citations: unknown; label: string; sourceLabel: string }) {
  if (!Array.isArray(citations) || citations.length === 0) return null;
  return <details open className="generation-observation">
    <summary>{label}</summary>
    <ol>{citations.map((value, index) => {
      const citation: Citation = value && typeof value === "object" && !Array.isArray(value) ? value as Citation : {};
      const href = safeCitationHref(citation.url);
      const title = typeof citation.title === "string" && citation.title ? citation.title : typeof citation.url === "string" ? citation.url : sourceLabel;
      return <li key={`${href ?? "source"}-${index}`}>
        {href ? <a href={href} target="_blank" rel="noopener noreferrer">{title}</a> : <span>{title}</span>}
        {typeof citation.citedText === "string" && <p>{citation.citedText}</p>}
      </li>;
    })}</ol>
  </details>;
}
