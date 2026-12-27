import React, { useMemo } from 'react';
import styles from './MarkdownView.module.css';

interface MarkdownViewProps {
  content: string;
  variant?: 'default' | 'article' | 'compact';
  className?: string;
}

export interface MarkdownHeading {
  id: string;
  level: number;
  text: string;
}

export function extractMarkdownHeadings(content: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const lines = (content || '').replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  let idx = 0;
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = raw.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (m) {
      idx += 1;
      headings.push({
        id: `md-h-${idx}`,
        level: m[1].length,
        text: m[2].replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim(),
      });
    }
  }
  return headings;
}

function isSafeHref(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches: [label](url), `code`, **bold**, ~~del~~, *italic*, or bare https:// URL
  const tokenRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|\*([^*\n]+?)\*|(https?:\/\/[^\s<>()]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${k++}`;
    if (match[1] !== undefined && match[2] !== undefined) {
      if (isSafeHref(match[2])) {
        nodes.push(
          <a key={key} href={match[2]} target="_blank" rel="noopener noreferrer" className={styles.link}>
            {match[1]}
          </a>
        );
      } else {
        nodes.push(match[1]);
      }
    } else if (match[3] !== undefined) {
      nodes.push(<code key={key} className={styles.inlineCode}>{match[3]}</code>);
    } else if (match[4] !== undefined) {
      nodes.push(<strong key={key} className={styles.strong}>{renderInline(match[4], `${key}-b`)}</strong>);
    } else if (match[5] !== undefined) {
      nodes.push(<del key={key} className={styles.del}>{match[5]}</del>);
    } else if (match[6] !== undefined) {
      nodes.push(<em key={key} className={styles.em}>{match[6]}</em>);
    } else if (match[7] !== undefined) {
      const cleanUrl = match[7].replace(/[.,;!?。、」』）)]+$/, '');
      const trailing = match[7].slice(cleanUrl.length);
      if (isSafeHref(cleanUrl)) {
        nodes.push(
          <React.Fragment key={key}>
            <a href={cleanUrl} target="_blank" rel="noopener noreferrer" className={styles.link}>
              {cleanUrl}
            </a>
            {trailing}
          </React.Fragment>
        );
      } else {
        nodes.push(match[7]);
      }
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

const MarkdownView: React.FC<MarkdownViewProps> = ({ content, variant = 'default', className = '' }) => {
  const blocks = useMemo(() => {
    const lines = (content || '').replace(/\r\n/g, '\n').split('\n');
    const out: React.ReactNode[] = [];
    let i = 0;
    let headingIdx = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Skip blank lines
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Fenced code block
      if (/^\s*```/.test(line)) {
        const start = i;
        i += 1;
        const codeLines: string[] = [];
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push(
          <pre key={`code-${start}`} className={styles.codeBlock}>
            <code>{codeLines.join('\n')}</code>
          </pre>
        );
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
        out.push(<hr key={`hr-${i}`} className={styles.hr} />);
        i += 1;
        continue;
      }

      // Heading (# to ####)
      const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
      if (hMatch) {
        headingIdx += 1;
        const level = hMatch[1].length;
        const id = `md-h-${headingIdx}`;
        const children = renderInline(hMatch[2], `h-${i}`);
        if (level === 1) out.push(<h1 key={`h-${i}`} id={id} className={styles.h1}>{children}</h1>);
        else if (level === 2) out.push(<h2 key={`h-${i}`} id={id} className={styles.h2}>{children}</h2>);
        else if (level === 3) out.push(<h3 key={`h-${i}`} id={id} className={styles.h3}>{children}</h3>);
        else out.push(<h4 key={`h-${i}`} id={id} className={styles.h4}>{children}</h4>);
        i += 1;
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const start = i;
        const quoteLines: string[] = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push(
          <blockquote key={`bq-${start}`} className={styles.blockquote}>
            {quoteLines.map((ql, qi) => (
              <React.Fragment key={qi}>
                {renderInline(ql, `bq-${start}-${qi}`)}
                {qi < quoteLines.length - 1 ? <br /> : null}
              </React.Fragment>
            ))}
          </blockquote>
        );
        continue;
      }

      // Markdown table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const start = i;
        const splitRow = (r: string) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        const headers = splitRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        out.push(
          <div key={`tbl-${start}`} className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>{headers.map((h, hi) => <th key={hi}>{renderInline(h, `th-${start}-${hi}`)}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((r, ri) => (
                  <tr key={ri}>{headers.map((_, ci) => <td key={ci}>{renderInline(r[ci] || '', `td-${start}-${ri}-${ci}`)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*•]\s+/.test(line)) {
        const start = i;
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*•]\s+/, ''));
          i += 1;
        }
        out.push(
          <ul key={`ul-${start}`} className={styles.ul}>
            {items.map((it, ii) => <li key={ii}>{renderInline(it, `ul-${start}-${ii}`)}</li>)}
          </ul>
        );
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const start = i;
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i += 1;
        }
        out.push(
          <ol key={`ol-${start}`} className={styles.ol}>
            {items.map((it, ii) => <li key={ii}>{renderInline(it, `ol-${start}-${ii}`)}</li>)}
          </ol>
        );
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const start = i;
      const paraLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*```/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*[-*•]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      out.push(
        <p key={`p-${start}`} className={styles.p}>
          {paraLines.map((pl, pi) => (
            <React.Fragment key={pi}>
              {renderInline(pl, `p-${start}-${pi}`)}
              {pi < paraLines.length - 1 ? <br /> : null}
            </React.Fragment>
          ))}
        </p>
      );
    }

    return out;
  }, [content]);

  const variantClass = variant === 'article' ? styles.article : variant === 'compact' ? styles.compact : '';
  return <div className={`${styles.markdown} ${variantClass} ${className}`.trim()}>{blocks}</div>;
};

export default MarkdownView;
