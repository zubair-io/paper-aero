import TurndownService from 'turndown';

const DOCUMENT_CHARACTERS = 2_000;
const DOCUMENT_LINES = 25;

/** Headings, lists and tables survive a paste. Ordinary text is left exactly as it was copied. */
export function readPaste(data: DataTransfer): string {
  const plain = data.getData('text/plain').replace(/\r\n?/g, '\n');
  const html = data.getData('text/html');
  if (!html) return plain;
  const page = new DOMParser().parseFromString(html, 'text/html');
  page.querySelectorAll('style, script, meta, link').forEach((element) => element.remove());
  if (!page.querySelector('h1, h2, h3, h4, li, table')) return plain;
  if (/^(#{1,4} |[-*] |\d+\. |\|)/m.test(plain)) return plain;
  const turndown = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });
  turndown.addRule('cell', {
    filter: ['td', 'th'],
    replacement: (content) =>
      ` ${content
        .trim()
        .replace(/\s*\n\s*/g, ' ')
        .replace(/\|/g, '\\|')} |`,
  });
  turndown.addRule('row', {
    filter: 'tr',
    replacement: (content, node) => {
      const first = node.closest('table')?.querySelector('tr') === node;
      const cells = node.querySelectorAll('td, th').length;
      return `\n|${content}${first ? `\n|${' --- |'.repeat(cells)}` : ''}`;
    },
  });
  turndown.addRule('table', { filter: 'table', replacement: (content) => `\n\n${content.trim()}\n\n` });
  turndown.addRule('table parts', { filter: ['thead', 'tbody', 'tfoot'], replacement: (content) => content });
  return turndown.turndown(page.body).trim() || plain;
}

export function isDocument(text: string): boolean {
  return text.length > DOCUMENT_CHARACTERS || text.split('\n').length > DOCUMENT_LINES;
}

export function nameDocument(text: string): string {
  const heading = /^#{1,3}\s+(.+)$/m.exec(text)?.[1];
  const first = text.split('\n').find((line) => line.trim());
  const name = (heading ?? first ?? '').replace(/[#*_`[\]\\/:]/g, '').trim();
  return `${name.length > 60 ? `${name.slice(0, 57).trimEnd()}…` : name || 'Pasted text'}.md`;
}
