import React, { useMemo } from 'react';
import { useCRM } from '../context/CRMContext';
import { DashboardOverview } from './DashboardOverview';
import { buildDescendants } from '../lib/teamScope';

/**
 * The CRM Dashboard: the overview only. The agent's working tools (assigned leads, disposition
 * shortcuts, lead assignment history) live in "My Workspace" under the Leads block.
 */
export const CRMDashboard = ({ onOpenBlock }) => {
  const { simulatedRole, currentUser, users, hasPermission } = useCRM();

  const hasReports = useMemo(() => simulatedRole !== 'Executive' && buildDescendants((users || []).filter(u => String(u.status || '').toLowerCase() !== 'inactive'))((users || []).find(u => u.id === currentUser?.id) || currentUser).length > 0, [users, currentUser, simulatedRole]);

  // Leads by Stage opens My Workspace filtered to that stage when both show the same leads
  // (own leads for everyone, the whole company for Super Admin, whose workspace starts on "All")
  const stageMatchesWorkspace = hasPermission('my-workspace') &&
    (simulatedRole === 'Super Admin' || (!['Super Admin', 'Admin'].includes(simulatedRole) && !hasReports));
  const handlePickStage = (stageName) => onOpenBlock?.('my-workspace', stageName);

  return (
    <div className="dash-page">
      <DashboardOverview onOpenBlock={onOpenBlock} onPickStage={stageMatchesWorkspace ? handlePickStage : undefined} />
    </div>
  );
};
