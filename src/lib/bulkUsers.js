/**
 * Bulk User import: every row is set up exactly like a user added one at a time on the Add User form
 * (same fields, same rules, same defaults), so a bulk-created user is indistinguishable from a single one.
 *
 * Rows are matched by their header names, in any column order; a file without a header row uses the
 * original 12-column order (Name … Branch) so older templates still import.
 */

export const EDUCATION_LEVELS = ['Graduate', 'Non-Graduate'];
export const PAY_TYPES = ['Commission', 'Salary', 'Salary plus Incentives'];
// Must match PAY_DETAIL_FIELDS in backend/main.py and UserModal.jsx
const PAY_FIELDS = {
  Commission: [{ key: 'commissionPercent', label: 'Commission %', max: 100 }],
  Salary: [{ key: 'fixedSalary', label: 'Fixed Salary' }, { key: 'targetValue', label: 'Target' }],
  'Salary plus Incentives': [
    { key: 'fixedSalary', label: 'Fixed Salary' }, { key: 'targetValue', label: 'Target' },
    { key: 'incentivePercent', label: 'Incentive %', max: 100 }
  ]
};
export const MIN_PASSWORD = 10; // backend/auth.py validate_password_strength
const MANAGEMENT_ROLES = ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Team Lead'];

// Column -> field, in the template's order. aliases are matched after lower-casing and dropping non-letters/digits.
export const BULK_COLUMNS = [
  { key: 'name', header: 'Name', aliases: ['username', 'fullname', 'employeename'] },
  { key: 'mobile', header: 'Contact Number', aliases: ['mobile', 'mobilenumber', 'phone', 'phonenumber', 'contact'] },
  { key: 'email', header: 'Email', aliases: ['emailid', 'loginemail'] },
  { key: 'password', header: 'Password', aliases: ['initialpassword'] },
  { key: 'role', header: 'Role', aliases: [] },
  { key: 'reportingTo', header: 'Reporting To', aliases: ['reportsto', 'manager', 'teamleader'] },
  { key: 'employeeId', header: 'Employee ID', aliases: ['empid', 'employeecode'] },
  { key: 'officeNumber', header: 'Office Number', aliases: ['officephone'] },
  { key: 'officialEmail', header: 'Official Email', aliases: ['officialemailid', 'officeemail'] },
  { key: 'dateOfBirth', header: 'Date of Birth', aliases: ['dob', 'birthdate'] },
  { key: 'dateOfJoining', header: 'Date of Joining', aliases: ['doj', 'joiningdate'] },
  { key: 'aadhaarNumber', header: 'Aadhaar Number', aliases: ['aadhaar', 'aadhar', 'aadharnumber'] },
  { key: 'panNumber', header: 'PAN Number', aliases: ['pan'] },
  { key: 'uanNumber', header: 'UAN Number', aliases: ['uan'] },
  { key: 'currentAddress', header: 'Current Address', aliases: ['address'] },
  { key: 'correspondenceAddress', header: 'Correspondence Address', aliases: ['permanentaddress'] },
  { key: 'education', header: 'Education', aliases: ['educationbackground'] },
  { key: 'bankAccountNumber', header: 'Bank Account Number', aliases: ['accountnumber', 'bankaccount'] },
  { key: 'ifscCode', header: 'IFSC Code', aliases: ['ifsc'] },
  { key: 'bankNameAndBranch', header: 'Bank Name and Branch', aliases: ['bankname', 'banknamebranch'] },
  { key: 'familyReferenceNumber', header: 'Family Reference Number', aliases: ['familyreference'] },
  { key: 'referredBy', header: 'Referred By', aliases: ['reference'] },
  { key: 'branch', header: 'Branch', aliases: ['branchname'] },
  { key: 'payType', header: 'Pay Type', aliases: [] },
  { key: 'commissionPercent', header: 'Commission %', aliases: ['commission', 'commissionpercentage'] },
  { key: 'fixedSalary', header: 'Fixed Salary', aliases: ['salary', 'fixedsalaryvalue'] },
  { key: 'targetValue', header: 'Target', aliases: ['targetvalue'] },
  { key: 'incentivePercent', header: 'Incentive %', aliases: ['incentive', 'incentivepercentage'] },
  // "Laptop: SN-4471; SIM Card: 9876543210; ID Card" (asset names from the Asset List, each with an optional device ID)
  { key: 'companyAssets', header: 'Company Assets', aliases: ['companyassetsprovided', 'assets', 'assetsprovided'] }
];
// The original template, used when a file has no header row
const LEGACY_ORDER = ['name', 'mobile', 'email', 'role', 'reportingTo', 'employeeId', 'bankAccountNumber', 'ifscCode',
  'bankNameAndBranch', 'familyReferenceNumber', 'referredBy', 'branch'];

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9%]/g, '').replace(/%/g, 'percent');
const HEADER_INDEX = new Map();
BULK_COLUMNS.forEach(c => [c.header, ...c.aliases].forEach(h => HEADER_INDEX.set(norm(h), c.key)));

/** One CSV line -> cells, honouring quoted values with commas and "" escapes. */
export const parseCSVLine = (line) => {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
};

/** A first row whose cells are column names (Name / Contact Number …). */
export const isHeaderRow = (cells) => {
  const known = cells.filter(c => HEADER_INDEX.has(norm(c))).length;
  return known >= 2 && HEADER_INDEX.get(norm(cells[0])) !== undefined;
};

/** YYYY-MM-DD from YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY (Indian order); '' when blank, null when unreadable. */
export const toIsoDate = (value) => {
  const v = String(value || '').trim();
  if (!v) return '';
  let m = v.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  let y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = v.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [, d, mo, y] = m;
  else return null;
  const date = new Date(Date.UTC(+y, +mo - 1, +d));
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +mo - 1 || date.getUTCDate() !== +d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

const digits = (s) => String(s || '').replace(/\D/g, '');
// The same address the Add User form gives a user saved without an Email ID
export const autoEmail = (name) => `${String(name || 'user').trim().toLowerCase().replace(/[^a-z0-9]/g, '')}@company.com`;
const pick = (list, value) => list.find(x => x.toLowerCase() === String(value || '').trim().toLowerCase()) || '';

/** Text -> [{ cells by field key, line }] (header row skipped). */
export const readRows = (text) => {
  const lines = String(text || '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return { rows: [], hasHeader: false, unknownColumns: [] };
  const first = parseCSVLine(lines[0]);
  const hasHeader = isHeaderRow(first);
  const keys = hasHeader ? first.map(h => HEADER_INDEX.get(norm(h)) || null) : LEGACY_ORDER;
  const unknownColumns = hasHeader ? first.filter((h, i) => h && !keys[i]) : [];
  const rows = [];
  lines.slice(hasHeader ? 1 : 0).forEach((line, i) => {
    const cells = parseCSVLine(line);
    if (!cells.some(Boolean)) return;
    const raw = {};
    keys.forEach((k, j) => { if (k && cells[j] !== undefined && raw[k] === undefined) raw[k] = cells[j]; });
    rows.push({ raw, line: i + (hasHeader ? 2 : 1) });
  });
  return { rows, hasHeader, unknownColumns };
};

/**
 * Rows -> records ready for POST /api/users, each with the errors that would stop it (the Add User form's
 * rules plus the server's), so nothing is sent until every row is right.
 *   users: the existing users; branches: Branch Profiles; defaults: { branchId, password }; roles: allowed role names
 */
export const buildRecords = (rows, { users = [], branches = [], defaults = {}, roles = [], assets = [] } = {}) => {
  const existing = {
    name: new Set(users.map(u => String(u.name || '').trim().toLowerCase())),
    email: new Set(users.map(u => String(u.email || '').trim().toLowerCase())),
    mobile: new Set(users.map(u => digits(u.mobile)).filter(Boolean)),
    employeeId: new Set(users.map(u => String(u.employeeId || '').trim().toLowerCase()).filter(Boolean))
  };
  const seen = { name: new Map(), email: new Map(), mobile: new Map(), employeeId: new Map() };
  const roleOf = new Map(users.map(u => [String(u.name || '').trim().toLowerCase(), u.role]));
  rows.forEach(({ raw }) => {
    const n = String(raw.name || '').trim().toLowerCase();
    if (n && !roleOf.has(n)) roleOf.set(n, pick(roles, raw.role) || 'Executive');
  });
  const canonicalName = new Map([...users.map(u => [String(u.name || '').trim().toLowerCase(), u.name]),
    ...rows.map(({ raw }) => [String(raw.name || '').trim().toLowerCase(), String(raw.name || '').trim()])]);

  return rows.map(({ raw, line }) => {
    const errors = [];
    const v = (k) => String(raw[k] ?? '').trim();
    const name = v('name').replace(/\s+/g, ' ');
    const mobile = v('mobile');
    if (!name) errors.push('Name is required');
    if (!mobile) errors.push('Contact Number is required');
    else if (digits(mobile).length < 10) errors.push('Contact Number must have at least 10 digits');

    const role = v('role') ? pick(roles, v('role')) : 'Executive';
    if (!role) errors.push(`Role "${v('role')}" is not a CRM role`);

    // Reporting To: an existing user, or someone created earlier in this same upload
    let reportingTo = v('reportingTo');
    if (reportingTo) {
      const key = reportingTo.toLowerCase();
      if (!canonicalName.has(key)) errors.push(`Reporting To "${reportingTo}" is not a user`);
      else {
        reportingTo = canonicalName.get(key);
        if (key === name.toLowerCase()) errors.push('A user cannot report to themselves');
        else if (role === 'Executive' && !MANAGEMENT_ROLES.includes(roleOf.get(key))) errors.push(`${reportingTo} is not a Team Leader or Manager`);
        else if (['Team Leader', 'Team Lead'].includes(role) && !['Manager', 'Admin', 'Super Admin'].includes(roleOf.get(key))) errors.push(`${reportingTo} is not a Manager`);
      }
    } else if (role === 'Executive') errors.push('Reporting To (Team Leader or Manager) is required for an Executive');
    else if (['Team Leader', 'Team Lead'].includes(role)) errors.push('Reporting To (Manager) is required for a Team Leader');

    const email = (v('email') || (name ? autoEmail(name) : '')).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push(`Email "${email}" is not valid`);
    const officialEmail = v('officialEmail').toLowerCase();
    if (officialEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(officialEmail)) errors.push(`Official Email "${officialEmail}" is not valid`);

    const password = v('password') || defaults.password || '';
    if (!password) errors.push('Password is required (fill the Password column or the initial password above)');
    else if (password.length < MIN_PASSWORD) errors.push(`Password must be at least ${MIN_PASSWORD} characters`);

    const employeeId = v('employeeId');
    const unique = { name: name.toLowerCase(), email, mobile: digits(mobile), employeeId: employeeId.toLowerCase() };
    const labels = { name: 'Name', email: 'Email', mobile: 'Contact Number', employeeId: 'Employee ID' };
    Object.entries(unique).forEach(([k, val]) => {
      if (!val) return;
      if (existing[k].has(val)) errors.push(`${labels[k]} already belongs to a user`);
      else if (seen[k].has(val)) errors.push(`${labels[k]} repeats row ${seen[k].get(val)}`);
      else seen[k].set(val, line);
    });

    const dateOfBirth = toIsoDate(v('dateOfBirth'));
    if (dateOfBirth === null) errors.push('Date of Birth must be a date (DD-MM-YYYY or YYYY-MM-DD)');
    else if (dateOfBirth && dateOfBirth >= new Date().toISOString().slice(0, 10)) errors.push('Date of Birth must be in the past');
    const dateOfJoining = toIsoDate(v('dateOfJoining'));
    if (dateOfJoining === null) errors.push('Date of Joining must be a date (DD-MM-YYYY or YYYY-MM-DD)');

    const aadhaarNumber = v('aadhaarNumber').replace(/[\s-]/g, '');
    if (aadhaarNumber && !/^[2-9][0-9]{11}$/.test(aadhaarNumber)) errors.push('Aadhaar Number must be 12 digits (not starting with 0 or 1)');
    const panNumber = v('panNumber').toUpperCase();
    if (panNumber && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panNumber)) errors.push('PAN Number must look like ABCDE1234F');
    const uanNumber = v('uanNumber').replace(/[\s-]/g, '');
    if (uanNumber && !/^[0-9]{12}$/.test(uanNumber)) errors.push('UAN Number must be 12 digits');
    const ifscCode = v('ifscCode').toUpperCase();

    const education = v('education') ? pick(EDUCATION_LEVELS, v('education')) : '';
    if (v('education') && !education) errors.push(`Education must be ${EDUCATION_LEVELS.join(' or ')}`);
    const payType = v('payType') ? pick(PAY_TYPES, v('payType')) : '';
    if (v('payType') && !payType) errors.push(`Pay Type must be ${PAY_TYPES.join(', ')}`);
    const payDetails = {};
    (PAY_FIELDS[payType] || []).forEach(({ key, label, max }) => {
      const cell = v(key).replace(/[₹,\s%]/g, '');
      if (!cell) return;
      const n = Number(cell);
      if (!Number.isFinite(n) || n < 0 || (max !== undefined && n > max)) {
        errors.push(`${label} must be ${max !== undefined ? `between 0 and ${max}` : '0 or more'}`);
      } else payDetails[key] = n;
    });

    const assetCell = parseCompanyAssets(v('companyAssets'), assets);
    errors.push(...assetCell.errors);

    let branchId = defaults.branchId || '';
    let unknownBranch = '';
    if (v('branch')) {
      const match = branches.find(b => String(b.name || '').trim().toLowerCase() === v('branch').toLowerCase());
      if (match) branchId = match.id;
      else { branchId = ''; unknownBranch = v('branch'); errors.push(`Branch "${unknownBranch}" is not in Branch Profiles`); }
    }

    return {
      line, errors, unknownBranch,
      user: {
        name, mobile, email, password, role: role || 'Executive', reportingTo, employeeId,
        officeNumber: v('officeNumber'), officialEmail, dateOfBirth: dateOfBirth || '', dateOfJoining: dateOfJoining || '',
        aadhaarNumber, panNumber, uanNumber, currentAddress: v('currentAddress'), correspondenceAddress: v('correspondenceAddress'),
        education, bankAccountNumber: v('bankAccountNumber'), ifscCode, bankNameAndBranch: v('bankNameAndBranch'),
        familyReferenceNumber: v('familyReferenceNumber'), referredBy: v('referredBy'), branchId,
        payType, payDetails, nism: {}, companyAssets: assetCell.ids, companyAssetDeviceIds: assetCell.deviceIds,
        documents: [], customFieldValues: {}
      }
    };
  });
};

/**
 * "Laptop: SN-4471; SIM Card | ID Card: EMP-9" -> { ids, deviceIds, errors } against the Asset List [{id, name}].
 * Items are split on ';' or '|'; text after the first ':' is that device's ID.
 */
export const parseCompanyAssets = (cell, assetList = []) => {
  const ids = [];
  const deviceIds = {};
  const errors = [];
  String(cell || '').split(/[;|]/).map(x => x.trim()).filter(Boolean).forEach(item => {
    const at = item.indexOf(':');
    const name = (at >= 0 ? item.slice(0, at) : item).trim();
    const deviceId = (at >= 0 ? item.slice(at + 1) : '').trim();
    const asset = assetList.find(a => String(a.name || '').trim().toLowerCase() === name.toLowerCase());
    if (!asset) { errors.push(`Company Asset "${name}" is not in the Asset List`); return; }
    if (ids.includes(asset.id)) { errors.push(`Company Asset "${asset.name}" is listed twice`); return; }
    if (deviceId.length > 100) { errors.push(`Device ID for "${asset.name}" is longer than 100 characters`); return; }
    ids.push(asset.id);
    if (deviceId) deviceIds[asset.id] = deviceId;
  });
  if (ids.length > 10) errors.push('At most 10 Company Assets per user');
  return { ids, deviceIds, errors };
};

const RANK = { 'Super Admin': 0, Admin: 1, Manager: 2, 'Team Leader': 3, 'Team Lead': 3 };
/** Bosses first, so a Reporting To that is created in the same upload exists before the people under them. */
export const creationOrder = (records) => [...records].sort((a, b) => (RANK[a.user.role] ?? 4) - (RANK[b.user.role] ?? 4) || a.line - b.line);

/** The template's header row and one example row. */
export const templateRows = () => {
  const example = {
    name: 'ABHINAYA M', mobile: '+91 98765 43214', email: 'abhinaya@company.com', password: '', role: 'Executive',
    reportingTo: 'Priya Nair', employeeId: 'EXEC-301', officeNumber: '080 4123 4567', officialEmail: 'abhinaya@unitetech.trade',
    dateOfBirth: '14-02-1998', dateOfJoining: '01-12-2026', aadhaarNumber: '', panNumber: '', uanNumber: '',
    currentAddress: 'HSR Layout, Bengaluru', correspondenceAddress: '', education: 'Graduate',
    bankAccountNumber: '91234567890127', ifscCode: 'HDFC0000456', bankNameAndBranch: 'HDFC Bank, HSR Layout Branch',
    familyReferenceNumber: '+91 98765 43223', referredBy: 'Priya Nair (TL-201)', branch: '', payType: 'Salary plus Incentives',
    commissionPercent: '', fixedSalary: '25000', targetValue: '300000', incentivePercent: '2.5',
    companyAssets: ''
  };
  return [Object.fromEntries(BULK_COLUMNS.map(c => [c.header, example[c.key] ?? '']))];
};
