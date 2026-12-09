import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function extractChangelogSection(markdown, version) {
  const cleanVer = String(version || '').replace(/^v/i, '').trim();
  if (!cleanVer || !markdown) return '';
  const escaped = cleanVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = String(markdown).split(/\r?\n/);
  const headingRe = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s|$|\\s*-)`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return '';
  const out = [];
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [, , versionArg, outputPath] = process.argv;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const changelogPath = path.join(root, 'CHANGELOG.md');
  const md = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '';
  const notes = extractChangelogSection(md, versionArg);
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, notes ? `${notes}\n` : '', 'utf8');
  } else if (notes) {
    process.stdout.write(`${notes}\n`);
  }
}
