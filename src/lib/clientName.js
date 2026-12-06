/**
 * The name a client goes by everywhere in the CRM (kept in step with backend/client_names.py):
 * a Non-Individual (Corporate / Firm) client is its Firm Name, never the person who registered it;
 * an Individual client is "<Title> <Client Name>". Sources are read in order, first non-blank value wins.
 */
const text = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

export const clientDisplayName = (...sources) => {
  const first = (key) => {
    for (const s of sources) if (s && text(s[key])) return text(s[key]);
    return '';
  };
  const firm = first('firmName');
  if (first('clientCategory') === 'Non-Individual' && firm) return firm;
  return [first('clientPrefix'), first('clientName')].filter(Boolean).join(' ');
};

export default clientDisplayName;
