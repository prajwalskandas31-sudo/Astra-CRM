import React, { useState, useMemo } from 'react';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import {
  ShieldCheck,
  Shield,
  Key,
  Users,
  Search,
  Filter,
  CheckCircle2,
  XCircle,
  RotateCcw,
  Sparkles,
  Lock,
  Unlock,
  Sliders,
  ChevronDown,
  ChevronUp,
  LayoutDashboard,
  History,
  Briefcase,
  Tag,
  Send,
  UserPlus,
  Trash2,
  FileText,
  FileSignature,
  Layers,
  TrendingUp,
  Upload,
  PieChart,
  CheckCircle,
  Eye,
  Settings,
  HelpCircle,
  Check,
  X,
  Copy,
  Activity,
  Receipt,
  BookOpen,
  FileSpreadsheet,
  ClipboardList,
  ScrollText,
  Cloud,
  ShieldAlert,
  MailCheck,
  PackagePlus,
  CalendarCheck,
  Inbox
} from 'lucide-react';

const FEATURE_ICONS = {
  dashboard: LayoutDashboard,
  'my-workspace': Briefcase,
  'lead-history': History,
  'disposition-shortcuts': Tag,
  'request-leads': Send,
  directory: Users,
  'user-management': UserPlus,
  'delete-user': Trash2,
  'employee-documents': FileText,
  dispositions: Layers,
  'team-monitoring': TrendingUp,
  'team-performance': Activity,
  attendance: CalendarCheck,
  'lead-reassignment': Layers,
  'lead-upload': Upload,
  'lead-upload-bulk': Upload,
  'lead-upload-reports': FileText,
  'sale-approvals': CheckCircle,
  'esign-block': FileSignature,
  'kra-block': ShieldCheck,
  'send-welcome-kit': MailCheck,
  'extended-service': PackagePlus,
  'invoice-block': Receipt,
  'running-account': BookOpen,
  'payslip-block': FileSpreadsheet,
  'audit-reports': ClipboardList,
  'ra-periodic-report': ScrollText,
  'annexure-a-saas': Cloud,
  'ra-compliance': ShieldAlert,
  'surveillance-reports': Eye,
  'register-sale': CheckCircle2,
  'lead-summary': PieChart,
  'unassigned-leads': Inbox,
  'system-settings': Settings,
  'custom-roles': Shield,
  'feature-access': Key
};

export const FeatureAccessBlock = () => {
  const {
    users = [],
    currentUser,
    simulatedRole,
    customRoles = [],
    CRM_FEATURES = [],
    FEATURE_CATEGORIES = [],
    PERMISSION_ROLES = [],
    permissionRole = (r) => r,
    roleHasPermission,
    updateRolePermission,
    setRoleFeatures,
    grantAllRolePermissions,
    revokeOptionalRolePermissions,
    resetRolePermissions,
    rolePermissions = {}
  } = useCRM();

  const { showToast } = useToast();

  const isSuperAdmin = simulatedRole === 'Super Admin' || currentUser?.role === 'Super Admin';

  // Every role that can be given access: the built-in ones, custom roles, and any other role a user has
  const roles = useMemo(() => {
    const names = [...PERMISSION_ROLES, ...customRoles.map(r => (r.roleName || '').trim()), ...users.map(u => permissionRole(u.role))];
    return [...new Set(names.filter(r => r && r !== 'Super Admin'))];
  }, [PERMISSION_ROLES, customRoles, users, permissionRole]);

  const usersByRole = useMemo(() => {
    const map = {};
    users.forEach(u => {
      const r = permissionRole(u.role);
      (map[r] = map[r] || []).push(u);
    });
    return map;
  }, [users, permissionRole]);

  // Navigation / View modes: 'inspector' or 'matrix'
  const [viewMode, setViewMode] = useState('inspector');
  const [selectedRoleName, setSelectedRoleName] = useState('');
  const selectedRole = roles.includes(selectedRoleName) ? selectedRoleName : roles[0];
  const roleUsers = usersByRole[selectedRole] || [];

  const [roleSearch, setRoleSearch] = useState('');
  const [featureSearch, setFeatureSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [showCopyModal, setShowCopyModal] = useState(false);
  const [sourceCopyRole, setSourceCopyRole] = useState('');

  const filteredRoles = useMemo(() => {
    const q = roleSearch.trim().toLowerCase();
    if (!q) return roles;
    return roles.filter(r => r.toLowerCase().includes(q) || (usersByRole[r] || []).some(u => (u.name || '').toLowerCase().includes(q)));
  }, [roles, roleSearch, usersByRole]);

  const filteredFeatures = useMemo(() => {
    const q = featureSearch.trim().toLowerCase();
    return CRM_FEATURES.filter(f => {
      if (selectedCategory !== 'All' && f.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q) ||
        f.category.toLowerCase().includes(q)
      );
    });
  }, [CRM_FEATURES, featureSearch, selectedCategory]);

  const countFor = (role) => CRM_FEATURES.filter(f => roleHasPermission(role, f.id)).length;

  const statsForSelectedRole = useMemo(() => {
    if (!selectedRole) return { enabled: 0, total: 0, percent: 0 };
    const total = CRM_FEATURES.length;
    const enabled = countFor(selectedRole);
    const percent = total > 0 ? Math.round((enabled / total) * 100) : 0;
    return { enabled, total, percent };
  }, [selectedRole, CRM_FEATURES, rolePermissions]);  // eslint-disable-line react-hooks/exhaustive-deps

  const appliesTo = (role) => {
    const n = (usersByRole[role] || []).length;
    return n === 1 ? '1 user' : `${n} users`;
  };

  const denied = () => {
    if (isSuperAdmin) return false;
    showToast('Permission Denied: Only Super Admin can modify feature access.', 'error');
    return true;
  };

  // Handlers
  const handleToggle = (featureId, role = selectedRole) => {
    if (denied()) return;
    const newVal = !roleHasPermission(role, featureId);
    updateRolePermission(role, featureId, newVal);
    showToast(
      `${newVal ? 'Enabled' : 'Disabled'} '${CRM_FEATURES.find(f => f.id === featureId)?.name}' for the ${role} role (${appliesTo(role)})`,
      newVal ? 'success' : 'info'
    );
  };

  const handleGrantAll = () => {
    if (denied()) return;
    grantAllRolePermissions(selectedRole);
    showToast(`All ${CRM_FEATURES.length} features enabled for the ${selectedRole} role (${appliesTo(selectedRole)}).`, 'success');
  };

  const handleRevokeAll = () => {
    if (denied()) return;
    revokeOptionalRolePermissions(selectedRole);
    showToast(`Optional features revoked for the ${selectedRole} role. Core dashboard only.`, 'info');
  };

  const handleResetDefaults = () => {
    if (denied()) return;
    resetRolePermissions(selectedRole);
    showToast(`The ${selectedRole} role is back to its default features.`, 'info');
  };

  const handleCategoryToggle = (category, enable) => {
    if (denied()) return;
    const catFeatures = CRM_FEATURES.filter(f => f.category === category);
    setRoleFeatures(selectedRole, Object.fromEntries(catFeatures.map(f => [f.id, enable])));
    showToast(`${enable ? 'Enabled' : 'Disabled'} all ${catFeatures.length} features in '${category}' for the ${selectedRole} role`, 'info');
  };

  const handleCopyPermissions = () => {
    if (denied()) return;
    if (!sourceCopyRole) {
      showToast('Please select a role to copy from.', 'warning');
      return;
    }
    setRoleFeatures(selectedRole, Object.fromEntries(CRM_FEATURES.map(f => [f.id, roleHasPermission(sourceCopyRole, f.id)])));
    showToast(`Copied the ${sourceCopyRole} role's features to the ${selectedRole} role.`, 'success');
    setShowCopyModal(false);
  };

  // Group features by category for inspector view
  const categorizedFeatures = useMemo(() => {
    const groups = {};
    FEATURE_CATEGORIES.forEach(cat => {
      groups[cat] = filteredFeatures.filter(f => f.category === cat);
    });
    return groups;
  }, [FEATURE_CATEGORIES, filteredFeatures]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* ── Top Master Banner ─────────────────────────────────────────────────── */}
      <div className="directory-card" style={{ padding: '20px 24px', background: 'linear-gradient(135deg, rgba(139,92,246,0.12) 0%, rgba(59,130,246,0.06) 100%)', border: '1px solid var(--accent-border, rgba(139,92,246,0.3))' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'var(--accent-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', boxShadow: '0 4px 12px rgba(139,92,246,0.3)' }}>
                <ShieldCheck size={20} />
              </div>
              <div>
                <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Feature Access &amp; Permissions Master Block
                </h2>
                <p style={{ margin: '4px 0 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                  Access is set <strong>per role</strong>: switching a block, sub-block or feature on or off for a role applies at once to every user with that role. The Super Admin always has everything.
                </p>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', background: 'var(--bg-input)', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '2px' }}>
              <button
                type="button"
                onClick={() => setViewMode('inspector')}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--radius-sm)',
                  border: 'none',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: viewMode === 'inspector' ? 'var(--accent-primary)' : 'transparent',
                  color: viewMode === 'inspector' ? '#fff' : 'var(--text-secondary)'
                }}
              >
                Role Permissions
              </button>
              <button
                type="button"
                onClick={() => setViewMode('matrix')}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--radius-sm)',
                  border: 'none',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: viewMode === 'matrix' ? 'var(--accent-primary)' : 'transparent',
                  color: viewMode === 'matrix' ? '#fff' : 'var(--text-secondary)'
                }}
              >
                All Roles Matrix Grid
              </button>
            </div>

            {isSuperAdmin && (
              <span className="badge" style={{ background: 'rgba(16,185,129,0.15)', color: '#10b981', border: '1px solid rgba(16,185,129,0.3)', padding: '6px 12px', fontSize: '0.78rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Key size={13} /> Super Admin Control Active
              </span>
            )}
          </div>
        </div>

        {/* Informative Rule Callout */}
        <div style={{ marginTop: '16px', padding: '10px 14px', background: 'var(--bg-input)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', gap: '10px', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
          <Sparkles size={16} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span>
            <strong>How it works:</strong> pick a role and switch features on or off. Every user with that role sees the change within seconds (no sign-out needed): an enabled block appears in their menu and opens; a disabled one is hidden and locked. To give one person different access, change their role or create a Custom Role.
          </span>
        </div>
      </div>

      {viewMode === 'inspector' ? (
        /* ═══════════════════════════════════════════════════════════════════════
           VIEW MODE 1: USER PERMISSION INSPECTOR
           ═══════════════════════════════════════════════════════════════════════ */
        <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: '20px', alignItems: 'start' }}>
          {/* Left Column: Role Selection */}
          <div className="directory-card" style={{ padding: '16px', position: 'sticky', top: '20px' }}>
            <div style={{ marginBottom: '14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <h4 style={{ margin: 0, fontSize: '0.92rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Shield size={15} color="var(--accent-primary)" /> Select Role
                </h4>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{filteredRoles.length} Roles</span>
              </div>

              <div style={{ position: 'relative', marginBottom: '8px' }}>
                <Search size={13} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                <input
                  type="text"
                  placeholder="Search role or user name..."
                  value={roleSearch}
                  onChange={e => setRoleSearch(e.target.value)}
                  style={{ width: '100%', paddingLeft: '30px', paddingRight: '10px', fontSize: '0.8rem', height: '32px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-primary)', boxSizing: 'border-box' }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '580px', overflowY: 'auto', paddingRight: '4px' }}>
              {filteredRoles.map(r => {
                const isSelected = r === selectedRole;
                const enabledCount = countFor(r);
                const isAllGranted = enabledCount === CRM_FEATURES.length;
                return (
                  <div
                    key={r}
                    onClick={() => setSelectedRoleName(r)}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-md)',
                      border: isSelected ? '1px solid var(--accent-primary)' : '1px solid var(--border-color)',
                      background: isSelected ? 'var(--accent-soft)' : 'var(--bg-input)',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontWeight: 600, fontSize: '0.84rem', color: isSelected ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                        {r}
                      </span>
                      <span className="badge" style={{ fontSize: '0.68rem', padding: '1px 6px' }}>
                        {appliesTo(r)}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                      <span>{rolePermissions[r] ? 'Customised' : 'Role defaults'}</span>
                      <span style={{ fontWeight: 600, color: isAllGranted ? '#10b981' : 'var(--text-secondary)' }}>
                        {enabledCount} / {CRM_FEATURES.length} features
                      </span>
                    </div>
                  </div>
                );
              })}
              <div style={{ padding: '10px 12px', borderRadius: 'var(--radius-md)', border: '1px dashed var(--border-color)', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                <strong style={{ color: 'var(--text-secondary)' }}>Super Admin</strong> · {appliesTo('Super Admin')} · always all {CRM_FEATURES.length} features
              </div>
            </div>
          </div>

          {/* Right Column: Selected User Permissions Matrix & Controls */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {selectedRole && (
              <div className="directory-card" style={{ padding: '20px' }}>
                {/* Role banner: who this applies to */}
                <div style={{ borderBottom: '1px solid var(--border-color)', paddingBottom: '16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700 }}>{selectedRole}</h3>
                    <span className="badge badge-role" style={{ fontSize: '0.76rem' }}>Role</span>
                    <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>Applies to {appliesTo(selectedRole)}</span>
                  </div>
                  <p style={{ margin: '6px 0 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                    {roleUsers.length
                      ? roleUsers.map(u => `${u.name}${u.status && u.status !== 'Active' ? ` (${u.status})` : ''}`).join(', ')
                      : 'No user has this role yet. The switches apply as soon as someone is given it.'}
                  </p>
                </div>

                {/* Progress bar & Preset Actions */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px', margin: '16px 0' }}>
                  <div style={{ flex: '1 1 240px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', marginBottom: '4px' }}>
                      <span><strong>Feature Access Coverage:</strong> {statsForSelectedRole.enabled} of {statsForSelectedRole.total} enabled</span>
                      <span style={{ fontWeight: 700, color: statsForSelectedRole.percent === 100 ? '#10b981' : 'var(--accent-primary)' }}>
                        {statsForSelectedRole.percent}%
                      </span>
                    </div>
                    <div style={{ width: '100%', height: '8px', background: 'var(--bg-input)', borderRadius: '4px', overflow: 'hidden', border: '1px solid var(--border-color)' }}>
                      <div
                        style={{
                          height: '100%',
                          width: `${statsForSelectedRole.percent}%`,
                          background: statsForSelectedRole.percent === 100 ? '#10b981' : 'var(--accent-primary)',
                          transition: 'width 0.3s ease'
                        }}
                      />
                    </div>
                  </div>

                  {/* Bulk Action Buttons */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={handleGrantAll}
                      style={{ fontSize: '0.78rem', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '5px' }}
                      title="Enable every CRM feature for this role"
                    >
                      <Sparkles size={13} /> Grant All Features
                    </button>

                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleRevokeAll}
                      style={{ fontSize: '0.78rem', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '5px' }}
                      title="Revoke all optional features for this role, leaving only the dashboard"
                    >
                      <Lock size={13} /> Revoke Optional
                    </button>

                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleResetDefaults}
                      style={{ fontSize: '0.78rem', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '5px' }}
                      title="Restore the default features of this role"
                    >
                      <RotateCcw size={13} /> Reset to Defaults
                    </button>

                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setShowCopyModal(true)}
                      style={{ fontSize: '0.78rem', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '5px' }}
                      title="Copy the features of another role"
                    >
                      <Copy size={13} /> Copy From...
                    </button>
                  </div>
                </div>

                {/* Filter and Search Bar for features */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '12px 16px', background: 'var(--bg-input)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-color)', marginBottom: '18px' }}>
                  <div style={{ position: 'relative', flex: '1 1 200px' }}>
                    <Search size={13} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input
                      type="text"
                      placeholder="Filter features by name or keyword..."
                      value={featureSearch}
                      onChange={e => setFeatureSearch(e.target.value)}
                      style={{ width: '100%', paddingLeft: '30px', paddingRight: '10px', fontSize: '0.8rem', height: '32px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-card, #1e1e2d)', border: '1px solid var(--border-color)', color: 'var(--text-primary)', boxSizing: 'border-box' }}
                    />
                  </div>

                  <select
                    value={selectedCategory}
                    onChange={e => setSelectedCategory(e.target.value)}
                    style={{ fontSize: '0.8rem', padding: '4px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-card, #1e1e2d)', border: '1px solid var(--border-color)', color: 'var(--text-primary)', height: '32px' }}
                  >
                    <option value="All">All Categories ({CRM_FEATURES.length})</option>
                    {FEATURE_CATEGORIES.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>

                {/* Categorized Features Accordion / Card Deck */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  {FEATURE_CATEGORIES.map(cat => {
                    const featuresInCat = categorizedFeatures[cat] || [];
                    if (featuresInCat.length === 0) return null;

                    const allCatEnabled = featuresInCat.every(f => roleHasPermission(selectedRole, f.id));
                    const someCatEnabled = featuresInCat.some(f => roleHasPermission(selectedRole, f.id));

                    return (
                      <div key={cat} style={{ background: 'var(--bg-input)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
                        {/* Category Header */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 16px', background: 'var(--bg-card, rgba(255,255,255,0.03))', borderBottom: '1px solid var(--border-color)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <Sliders size={14} color="var(--accent-primary)" />
                            <span style={{ fontWeight: 700, fontSize: '0.86rem', color: 'var(--text-primary)' }}>{cat}</span>
                            <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>({featuresInCat.length} features)</span>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => handleCategoryToggle(cat, true)}
                              style={{ background: 'none', border: 'none', color: '#10b981', fontSize: '0.72rem', cursor: 'pointer', padding: '2px 6px', fontWeight: 600 }}
                            >
                              Enable All
                            </button>
                            <span style={{ color: 'var(--border-color)' }}>|</span>
                            <button
                              type="button"
                              onClick={() => handleCategoryToggle(cat, false)}
                              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '0.72rem', cursor: 'pointer', padding: '2px 6px', fontWeight: 600 }}
                            >
                              Disable All
                            </button>
                          </div>
                        </div>

                        {/* Features List */}
                        <div style={{ display: 'flex', flexDirection: 'column', divideY: '1px solid var(--border-color)' }}>
                          {featuresInCat.map(f => {
                            const isEnabled = roleHasPermission(selectedRole, f.id);
                            const IconComp = FEATURE_ICONS[f.id] || Shield;
                            const isExplicitlyOverridden = typeof rolePermissions[selectedRole]?.[f.id] === 'boolean' && rolePermissions[selectedRole][f.id] !== !!f.defaultForRoles?.includes(selectedRole);

                            return (
                              <div
                                key={f.id}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  padding: '12px 16px',
                                  borderBottom: '1px solid var(--border-color)',
                                  background: isEnabled ? 'transparent' : 'rgba(0,0,0,0.1)',
                                  transition: 'background 0.15s'
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: 1, paddingRight: '16px' }}>
                                  <div
                                    style={{
                                      width: '32px',
                                      height: '32px',
                                      borderRadius: '8px',
                                      background: isEnabled ? 'var(--accent-soft)' : 'var(--bg-card, #1a1a2e)',
                                      border: isEnabled ? '1px solid var(--accent-primary)' : '1px solid var(--border-color)',
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      color: isEnabled ? 'var(--accent-primary)' : 'var(--text-muted)',
                                      flexShrink: 0,
                                      marginTop: '2px'
                                    }}
                                  >
                                    <IconComp size={16} />
                                  </div>

                                  <div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                      <span style={{ fontWeight: 600, fontSize: '0.84rem', color: isEnabled ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                                        {f.name}
                                      </span>
                                      <span
                                        className="badge"
                                        style={{
                                          fontSize: '0.68rem',
                                          padding: '1px 6px',
                                          background: isEnabled ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.1)',
                                          color: isEnabled ? '#10b981' : '#ef4444',
                                          border: isEnabled ? '1px solid rgba(16,185,129,0.3)' : '1px solid rgba(239,68,68,0.2)'
                                        }}
                                      >
                                        {isEnabled ? 'ENABLED' : 'DISABLED'}
                                      </span>
                                      {isExplicitlyOverridden && (
                                        <span style={{ fontSize: '0.66rem', color: 'var(--accent-primary)', background: 'var(--accent-soft)', padding: '1px 5px', borderRadius: '3px' }}>
                                          Changed from default
                                        </span>
                                      )}
                                    </div>
                                    <p style={{ margin: '3px 0 0 0', fontSize: '0.76rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                                      {f.description}
                                    </p>
                                  </div>
                                </div>

                                {/* Custom Animated Toggle Switch */}
                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                                  <label
                                    style={{
                                      position: 'relative',
                                      display: 'inline-block',
                                      width: '46px',
                                      height: '24px',
                                      cursor: isSuperAdmin ? 'pointer' : 'not-allowed'
                                    }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isEnabled}
                                      disabled={!isSuperAdmin}
                                      onChange={() => handleToggle(f.id)}
                                      style={{ opacity: 0, width: 0, height: 0 }}
                                    />
                                    <span
                                      style={{
                                        position: 'absolute',
                                        top: 0,
                                        left: 0,
                                        right: 0,
                                        bottom: 0,
                                        borderRadius: '24px',
                                        backgroundColor: isEnabled ? 'var(--accent-primary)' : '#4b5563',
                                        transition: 'background-color 0.2s ease',
                                        boxShadow: isEnabled ? '0 0 8px rgba(139,92,246,0.4)' : 'none'
                                      }}
                                    >
                                      <span
                                        style={{
                                          position: 'absolute',
                                          height: '18px',
                                          width: '18px',
                                          left: isEnabled ? '24px' : '3px',
                                          bottom: '3px',
                                          backgroundColor: '#ffffff',
                                          borderRadius: '50%',
                                          transition: 'left 0.2s ease',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'center'
                                        }}
                                      >
                                        {isEnabled ? (
                                          <Check size={11} color="var(--accent-primary)" strokeWidth={3} />
                                        ) : (
                                          <X size={10} color="#6b7280" strokeWidth={3} />
                                        )}
                                      </span>
                                    </span>
                                  </label>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* ═══════════════════════════════════════════════════════════════════════
           VIEW MODE 2: ALL USERS PERMISSION MATRIX GRID
           ═══════════════════════════════════════════════════════════════════════ */
        <div className="directory-card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>
                Role Permissions Matrix
              </h3>
              <p style={{ margin: '4px 0 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Click any checkbox to switch that feature for the whole role. Changes save automatically and reach every user of the role.
              </p>
            </div>

          </div>

          <div className="table-responsive" style={{ maxHeight: '650px', overflow: 'auto' }}>
            <table className="crm-table" style={{ fontSize: '0.78rem' }}>
              <thead>
                <tr>
                  <th style={{ position: 'sticky', left: 0, background: 'var(--bg-card)', zIndex: 3, minWidth: '180px' }}>
                    Role
                  </th>
                  <th style={{ position: 'sticky', left: '180px', background: 'var(--bg-card)', zIndex: 3, minWidth: '90px' }}>
                    Users
                  </th>
                  {CRM_FEATURES.map(f => (
                    <th key={f.id} style={{ minWidth: '120px', textAlign: 'center', padding: '8px 4px' }} title={f.description}>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' }}>
                        <span>{f.name.split(' ')[0]}</span>
                        <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400 }}>{f.id}</span>
                      </div>
                    </th>
                  ))}
                  <th style={{ minWidth: '100px', textAlign: 'center' }}>Total</th>
                </tr>
              </thead>
              <tbody>
                {roles.map(r => {
                  const roleEnabledCount = countFor(r);
                  return (
                    <tr key={r}>
                      <td style={{ position: 'sticky', left: 0, background: 'var(--bg-card)', zIndex: 2, fontWeight: 600 }}>
                        {r}
                      </td>
                      <td style={{ position: 'sticky', left: '180px', background: 'var(--bg-card)', zIndex: 2 }}>
                        <span className="badge" style={{ fontSize: '0.7rem' }} title={(usersByRole[r] || []).map(u => u.name).join(', ')}>{appliesTo(r)}</span>
                      </td>
                      {CRM_FEATURES.map(f => {
                        const permitted = roleHasPermission(r, f.id);
                        return (
                          <td key={f.id} style={{ textAlign: 'center', padding: '6px' }}>
                            <input
                              type="checkbox"
                              checked={permitted}
                              disabled={!isSuperAdmin}
                              onChange={() => handleToggle(f.id, r)}
                              style={{ width: '15px', height: '15px', cursor: isSuperAdmin ? 'pointer' : 'not-allowed', accentColor: 'var(--accent-primary)' }}
                              title={`${f.name} - ${permitted ? 'Enabled' : 'Disabled'} for ${r}`}
                            />
                          </td>
                        );
                      })}
                      <td style={{ textAlign: 'center', fontWeight: 700, color: roleEnabledCount === CRM_FEATURES.length ? '#10b981' : 'var(--text-primary)' }}>
                        {roleEnabledCount} / {CRM_FEATURES.length}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Modal: Copy Permissions From Another User ───────────────────────── */}
      {showCopyModal && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '440px' }}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Copy size={16} color="var(--accent-primary)" /> Copy Features From a Role
              </h3>
              <button className="modal-close-btn" onClick={() => setShowCopyModal(false)}>×</button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', marginBottom: '16px' }}>
                Copy the complete set of enabled and disabled features from another role to the <strong>{selectedRole}</strong> role ({appliesTo(selectedRole)}).
              </p>

              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>Source Role:</label>
                <select
                  value={sourceCopyRole}
                  onChange={e => setSourceCopyRole(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-primary)', marginTop: '6px' }}
                >
                  <option value="">Select a role to copy from...</option>
                  {roles.filter(r => r !== selectedRole).map(r => (
                    <option key={r} value={r}>{r} ({countFor(r)} / {CRM_FEATURES.length} features)</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button type="button" className="btn-secondary" onClick={() => setShowCopyModal(false)}>
                Cancel
              </button>
              <button type="button" className="btn-primary" onClick={handleCopyPermissions}>
                Copy &amp; Apply to Role
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
