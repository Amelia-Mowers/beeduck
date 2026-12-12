// Strict checks for files whose type says they hold data. Tree-sitter grammars
// are forgiving (they are built to keep going through broken text), so a file
// can look fine to the grammar and still be rejected by the game. These checks
// use the same rules the game does.
import type { DataFormat } from '../../shared/filetypes.ts';

export type Problem = { from: number; to: number; message: string; severity: 'error' | 'warning' };

function jsonProblems(text: string): Problem[] {
  if (text.trim() === '') return []; // an empty file is not an error yet
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let at = 0;
    const position = /position (\d+)/.exec(message);
    const lineColumn = /line (\d+) column (\d+)/.exec(message);
    if (position) at = Number(position[1]);
    else if (lineColumn) {
      const lines = text.split('\n');
      at = lines.slice(0, Number(lineColumn[1]) - 1).reduce((sum, line) => sum + line.length + 1, 0) + Number(lineColumn[2]) - 1;
    }
    at = Math.min(Math.max(at, 0), text.length);
    return [{ from: at, to: Math.min(at + 1, text.length), severity: 'error', message: message.replace(/ in JSON at position.*| at line \d+ column \d+ of the JSON data/, '') }];
  }
  if (typeof value !== 'object' || value === null) {
    return [{ from: 0, to: Math.min(text.length, 1), severity: 'error', message: 'The top level must be an object or an array for a game to read it as properties' }];
  }
  return [];
}

function csvProblems(text: string): Problem[] {
  const problems: Problem[] = [];
  let width = -1;
  let cells = 1;
  let rowStart = 0;
  let quoteAt = -1;
  let cellEmpty = true;
  const endRow = (end: number): void => {
    const blank = cells === 1 && text.slice(rowStart, end).trim() === '';
    if (!blank) {
      if (width < 0) width = cells;
      else if (cells !== width && problems.length < 50) {
        problems.push({ from: rowStart, to: Math.max(end, rowStart + 1), severity: 'warning', message: `This row has ${cells} cell${cells === 1 ? '' : 's'}; the header row has ${width}` });
      }
    }
    cells = 1;
    cellEmpty = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoteAt >= 0) {
      if (c === '"' && text[i + 1] === '"') i++;
      else if (c === '"') quoteAt = -1;
    } else if (c === '"' && cellEmpty) {
      quoteAt = i;
      cellEmpty = false;
    } else if (c === ',') {
      cells++;
      cellEmpty = true;
    } else if (c === '\n') {
      endRow(text[i - 1] === '\r' ? i - 1 : i);
      rowStart = i + 1;
    } else if (c !== '\r') cellEmpty = false;
  }
  if (quoteAt >= 0) problems.push({ from: quoteAt, to: quoteAt + 1, severity: 'error', message: 'This quote is never closed' });
  else if (rowStart < text.length) endRow(text.length);
  return problems;
}

/** Problems a game would hit reading this text as `format`. */
export function dataProblems(format: DataFormat, text: string): Problem[] {
  if (format === 'json') return jsonProblems(text);
  if (format === 'csv') return csvProblems(text);
  return [];
}
