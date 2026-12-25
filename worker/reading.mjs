import { removeReadingNoise } from '../shared/reading-noise.mjs';

// Keep the original PDF/HTML in R2; this only removes reader scaffolding from
// the derived, searchable reading text.
export function readingText(value) {
  let text = String(value ?? '');
  const pdfAt = text.search(/^# attachment-\d+\.pdf\s*$/m);
  // Legacy fallback text can include site navigation and PDF viewer controls.
  if (pdfAt >= 0 && text.startsWith('[![')) text = text.slice(pdfAt);
  const result = removeReadingNoise(text
    .replace(/^# attachment-\d+\.pdf\s*\n## Metadata\n[\s\S]*?^## Contents\s*$/gm, '')
    .replace(/^### Page \d+\s*$/gm, '')
    .replace(/如果您无法在线浏览此 PDF 文件，则可以[\s\S]*?下载此 PDF 文件/g, ''))
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
    .trim();
  return result || (pdfAt >= 0 ? 'PDF 正文暂未提取到可搜索文字；可在下方阅读原文件。' : '');
}
export const readingExcerpt = value => readingText(value).replace(/\s+/g, ' ').slice(0,180);

// Keep frozen revisions intact. The science site used .title for its footer,
// and captures before 2026-11-03 04:45 UTC could truncate titles to 18 characters.
export const readingTitleSql = (title, article, observedAt) =>
  `CASE WHEN ${title}='关于我们' AND ${article}.url GLOB 'https://sci.cqu.edu.cn/info/*'
          AND trim(${article}.title)<>'' THEN ${article}.title
        WHEN ${observedAt}<1793681100000 AND length(${title})=18 AND substr(${article}.title,1,18)=${title}
          THEN ${article}.title
        ELSE ${title} END`;
