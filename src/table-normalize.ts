/** Comparison keys only. The diff always displays and restores the original lines. */
interface TableRow {
  prefix: string;
  cells: string[];
  leading: boolean;
  trailing: boolean;
}

function parseRow(line: string): TableRow | undefined {
  const prefix = /^(?: {0,3}>[ \t]?)* {0,3}/.exec(line)![0];
  const body = line.slice(prefix.length).trimEnd();
  if (!body.includes('|') || /^[ \t]/.test(body)) return;
  let start = 0;
  const cells: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    if (body[i] !== '|') continue;
    cells.push(body.slice(start, i).trim());
    start = i + 1;
  }
  if (!cells.length) return;
  const leading = body.startsWith('|');
  const trailing = start === body.length;
  if (leading) cells.shift();
  if (!trailing) cells.push(body.slice(start).trim());
  if (!cells.length) return;
  return { prefix, cells, leading, trailing };
}

function comparisonLine(row: TableRow, delimiter = false): string {
  const cells = delimiter ? row.cells.map((cell) => cell.replace(/-+/, '---')) : row.cells;
  return row.prefix + (row.leading ? '|' : '') + cells.join('|') + (row.trailing ? '|' : '');
}

/** Preserve line numbers, escaped pipes, column alignment and fenced examples. */
export function tableComparison(lines: readonly string[]): string {
  const output = [...lines];
  let fence: string | undefined;
  let header: TableRow | undefined;
  let table: TableRow | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const body = line.replace(/^(?: {0,3}>[ \t]?)* {0,3}/, '');
    if (fence) {
      const close = /^(`+|~+)[ \t]*$/.exec(body)?.[1];
      if (close && close.startsWith(fence)) fence = undefined;
      continue;
    }
    fence = /^(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(body)?.[1];
    const row = !fence ? parseRow(line) : undefined;
    if (!row) { header = table = undefined; continue; }
    if (table && row.prefix === table.prefix && row.cells.length === table.cells.length) {
      output[i] = comparisonLine(row);
      continue;
    }
    table = undefined;
    if (header && row.prefix === header.prefix && row.cells.length === header.cells.length
      && row.cells.every((cell) => /^:?-+:?$/.test(cell))) {
      output[i - 1] = comparisonLine(header);
      output[i] = comparisonLine(row, true);
      table = header;
      header = undefined;
    } else header = row;
  }
  return output.join('\n');
}
