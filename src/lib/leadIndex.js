// A one-pass index of the lead list for the Super Admin lead screens.
//
// Those screens show many counts at once (unassigned per language, assigned per user, the leads of every
// assignment batch). Computing each with its own pass over all leads cost users x leads work on every
// keystroke: seconds per keystroke with 50,000+ leads. Build this once per lead-list change (useMemo on
// `leads`) and read the counts from it.
import { isUnassignedLead } from './teamScope';

/** A big batch, or one to an admin account, asks for confirmation before it is assigned. */
export const LARGE_BATCH = 1000;
export const ADMIN_TARGET_ROLES = new Set(['Super Admin', 'Admin']);

const langKey = (value) => String(value || '').trim().toLowerCase();

// `pool` ({total, byLanguage}, from /api/leads/pool) gives the unassigned counts when the unassigned leads stay
// on the server (hosted); the browser's own list then holds assigned leads only. Without it (demo mode) the
// counts come from the list.
export const buildLeadIndex = (leads = [], pool = null) => {
  const byId = new Map();
  const unassignedByLang = new Map();
  const ownerCount = new Map();     // user id -> leads assigned to them
  const nameOnlyCount = new Map();  // older leads that carry only the owner's name
  const totalByLang = new Map();
  const newLeadByOwner = new Map(); // 'New Lead' (not yet called) per owner id or, for older leads, name
  let unassignedTotal = 0;
  let newLeadTotal = 0;
  let unassignedNew = 0;
  for (const l of leads) {
    if (!l) continue;
    if (l.id) byId.set(l.id, l);
    const lk = langKey(l.language);
    totalByLang.set(lk, (totalByLang.get(lk) || 0) + 1);
    const isNew = l.disposition === 'New Lead';
    if (isNew) newLeadTotal += 1;
    if (isUnassignedLead(l)) {
      unassignedTotal += 1;
      if (isNew) unassignedNew += 1;
      unassignedByLang.set(lk, (unassignedByLang.get(lk) || 0) + 1);
      continue;
    }
    const a = l.assignedToId;
    const b = l.assigned_user_id;
    if (a || b) {
      if (a) ownerCount.set(a, (ownerCount.get(a) || 0) + 1);
      if (b && b !== a) ownerCount.set(b, (ownerCount.get(b) || 0) + 1);
      if (isNew) {
        if (a) newLeadByOwner.set(a, (newLeadByOwner.get(a) || 0) + 1);
        if (b && b !== a) newLeadByOwner.set(b, (newLeadByOwner.get(b) || 0) + 1);
      }
    } else if (l.assignedToName) {
      nameOnlyCount.set(l.assignedToName, (nameOnlyCount.get(l.assignedToName) || 0) + 1);
      if (isNew) newLeadByOwner.set(`name:${l.assignedToName}`, (newLeadByOwner.get(`name:${l.assignedToName}`) || 0) + 1);
    }
  }
  let totalLeads = leads.length;
  if (pool && pool.loaded) {
    totalLeads = leads.length - unassignedTotal + (pool.total || 0);
    // Any unassigned lead still in the browser is also in the server's count: use the server's numbers alone
    for (const [lk, n] of unassignedByLang) totalByLang.set(lk, (totalByLang.get(lk) || 0) - n);
    unassignedByLang.clear();
    for (const [lk, n] of Object.entries(pool.byLanguage || {})) {
      unassignedByLang.set(lk, n);
      totalByLang.set(lk, (totalByLang.get(lk) || 0) + n);
    }
    unassignedTotal = pool.total || 0;
    newLeadTotal += (pool.newLeads || 0) - unassignedNew;
  }
  return { leads, totalLeads, byId, unassignedByLang, unassignedTotal, ownerCount, nameOnlyCount, totalByLang, newLeadByOwner,
    newLeadTotal, ownerLists: null };
};

/** Unassigned leads of a language ('all' = every language). */
export const unassignedCountFor = (index, language) => {
  const key = langKey(language);
  return key === 'all' ? index.unassignedTotal : (index.unassignedByLang.get(key) || 0);
};

/** Leads currently assigned to a user. */
export const assignedCountFor = (index, user) =>
  (index.ownerCount.get(user?.id) || 0) + (index.nameOnlyCount.get(user?.name) || 0);

/** Leads of a language, assigned or not. */
export const totalCountFor = (index, language) => index.totalByLang.get(langKey(language)) || 0;

/** A user's leads still at 'New Lead' (not called yet). */
export const newLeadCountFor = (index, user) =>
  (index.newLeadByOwner.get(user?.id) || 0) + (index.newLeadByOwner.get(`name:${user?.name}`) || 0);

const ownedBy = (lead, userId) => lead.assignedToId === userId || lead.assigned_user_id === userId;

/** The leads of an assignment batch that are still with the user it was given to. */
export const batchLeads = (index, inst) => {
  if (!inst) return [];
  const userId = inst.assignedToId;
  if (Array.isArray(inst.leadIds) && inst.leadIds.length > 0) {
    const out = [];
    for (const id of inst.leadIds) {
      const lead = index.byId.get(id);
      if (lead && ownedBy(lead, userId)) out.push(lead);
    }
    return out;
  }
  // Older batches without lead ids: every lead the user holds
  if (!index.ownerLists) {
    index.ownerLists = new Map();
    for (const l of index.leads) {
      if (!l || isUnassignedLead(l)) continue;
      for (const id of new Set([l.assignedToId, l.assigned_user_id])) {
        if (!id) continue;
        if (!index.ownerLists.has(id)) index.ownerLists.set(id, []);
        index.ownerLists.get(id).push(l);
      }
    }
  }
  return index.ownerLists.get(userId) || [];
};
