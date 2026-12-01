import {budgetLimit} from './utils.mjs';

export function pdfOcrPagesPerDay(env){
  return budgetLimit(env.MAX_PDF_OCR_PAGES_PER_DAY,50);
}

export function pdfOcrPagesPerMonth(env){
  return budgetLimit(env.MAX_PDF_OCR_PAGES_PER_MONTH,1000);
}

export async function reservePages(env,count){
  const daily=pdfOcrPagesPerDay(env),monthly=pdfOcrPagesPerMonth(env);
  if(!Number.isSafeInteger(count)||count<1)throw new Error('Invalid OCR budget');
  const day=new Date().toISOString().slice(0,10),month=day.slice(0,7);
  const [,reservation]=await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO pdf_ocr_budget(id,day,month) VALUES (1,?,?)').bind(day,month),
    env.DB.prepare(`UPDATE pdf_ocr_budget SET day=?,month=?,day_pages=CASE WHEN day=? THEN day_pages+? ELSE ? END,month_pages=CASE WHEN month=? THEN month_pages+? ELSE ? END
      WHERE id=1 AND (?=0 OR (CASE WHEN day=? THEN day_pages ELSE 0 END)+?<=?) AND (?=0 OR (CASE WHEN month=? THEN month_pages ELSE 0 END)+?<=?)`)
      .bind(day,month,day,count,count,month,count,count,daily,day,count,daily,monthly,month,count,monthly),
    // The preceding UPDATE claims the budget for both UTC periods.
    env.DB.prepare(`WITH periods(period) AS (VALUES (?), (?))
      INSERT INTO pdf_ocr_usage(period,reserved_pages) SELECT period,? FROM periods WHERE changes()>0
      ON CONFLICT(period) DO UPDATE SET reserved_pages=reserved_pages+excluded.reserved_pages`).bind(day,month,count),
  ]);
  if(!reservation.meta.changes)throw new Error('PDF OCR budget exhausted');
  return {day,month};
}
