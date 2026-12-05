import { Component, Fragment, useMemo, type ReactNode } from "react";
import { parseMarkdown, stripMarkdown, type Block, type Inline } from "../markdown.ts";

/**
 * Shows `fallback` (the raw text) if rendering user content throws: a description
 * written by someone else must never blank the whole board.
 */
export class SafeContent extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <span className="md-raw">{this.props.fallback}</span> : this.props.children;
  }
}

/** A task card's one-line preview: plain text of the first part of a description. */
export function DescriptionPreview({ source }: { source: string }) {
  const text = useMemo(() => stripMarkdown(source.slice(0, 1000)), [source]);
  return <>{text}</>;
}

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return <Fragment key={i}>{n.v}</Fragment>;
      case "code":
        return <code key={i}>{n.v}</code>;
      case "strong":
        return <strong key={i}>{inline(n.c)}</strong>;
      case "em":
        return <em key={i}>{inline(n.c)}</em>;
      case "del":
        return <del key={i}>{inline(n.c)}</del>;
      case "link":
        // href is already limited to http(s) / mailto by safeHref().
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {inline(n.c)}
          </a>
        );
    }
  });
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case "h": {
      const Tag = (["h3", "h4", "h5"] as const)[b.level - 1];
      return <Tag key={i}>{inline(b.c)}</Tag>;
    }
    case "p":
      return (
        <p key={i}>
          {b.lines.map((l, j) => (
            <Fragment key={j}>
              {j > 0 && <br />}
              {inline(l)}
            </Fragment>
          ))}
        </p>
      );
    case "ul":
    case "ol": {
      const Tag = b.t;
      return (
        <Tag key={i} className={b.items.some((it) => it.check !== undefined) ? "md-checks" : undefined}>
          {b.items.map((it, j) => (
            <li key={j} className={it.check ? "done" : undefined}>
              {it.check !== undefined && <span aria-hidden="true">{it.check ? "☑ " : "☐ "}</span>}
              {inline(it.c)}
            </li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return <blockquote key={i}>{b.c.map(block)}</blockquote>;
    case "pre":
      return (
        <pre key={i}>
          <code>{b.v}</code>
        </pre>
      );
    case "hr":
      return <hr key={i} />;
  }
}

/** A task description in Markdown, as React elements (no HTML strings). */
export function Markdown({ source, className }: { source: string; className?: string }) {
  return (
    <SafeContent fallback={source}>
      <MarkdownBody source={source} className={className} />
    </SafeContent>
  );
}

function MarkdownBody({ source, className }: { source: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className={`md${className ? ` ${className}` : ""}`}>{blocks.map(block)}</div>;
}
