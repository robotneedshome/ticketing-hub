/** Parse "£1,234.50" → 123450 (pence). */
export const pence = (s) => {
  if (s == null) return null;
  const m = String(s).replace(/[,\s]/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Math.round(parseFloat(m[0]) * 100) : null;
};
export const num = (s) => { const m = String(s ?? '').replace(/[,\s]/g, '').match(/-?\d+/); return m ? parseInt(m[0], 10) : null; };
