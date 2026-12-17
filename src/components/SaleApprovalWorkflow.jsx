import React, { useEffect, useMemo, useState } from 'react';
import { useCRM, TELEGRAM_REVIEW_STATUS, isOldClientSale, OLD_CLIENT_STATUS } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { 
  CheckCircle, 
  XCircle, 
  Clock, 
  FileCheck, 
  ShieldCheck, 
  ArrowRight, 
  Mail, 
  PhoneCall, 
  FileSignature, 
  Paperclip,
  FastForward,
  Bot,
  Sparkles,
  Trash2
} from 'lucide-react';
import { SuperAdminEmailReviewModal } from './SuperAdminEmailReviewModal';
import { VoiceAgentCallModal } from './VoiceAgentCallModal';
import { LiveLeegalityDispatchModal } from './LiveLeegalityDispatchModal';
import { isRealLeegalityDispatch, getEKycLight, getSignatureTypes } from '../services/leegalityService';
import { SaleSignatureTypeToggle } from './SaleSignatureTypeToggle';
import { confirmAsync } from './ConfirmDialog';
import { FilterBar, DateRangeFilter, SelectFilter, TablePager, usePagination, inDayRange } from './ListControls';

const LIGHTS = ['red', 'yellow', 'green'];

// Every status the e-KYC & E-Sign column can show, by client type (the pipeline's "Client Type" filter)
const PIPELINE_STATUSES = [
  { value: 'new', label: 'New Client · every status' },
  { value: 'new:red', label: 'New Client · e-KYC not sent' },
  { value: 'new:declined', label: 'New Client · client declined' },
  { value: 'new:expired', label: 'New Client · invitation expired' },
  { value: 'new:rejected', label: 'New Client · rejected by Super Admin' },
  { value: 'new:yellow', label: 'New Client · awaiting client' },
  { value: 'new:green', label: 'New Client · e-KYC completed' },
  { value: 'old', label: 'Old Client · every status' },
  { value: 'old:awaiting', label: 'Old Client · awaiting Telegram approval' },
  { value: 'old:approved', label: 'Old Client · invoice emailed' },
  { value: 'old:declined', label: 'Old Client · declined in Telegram' },
];
const STAGE_LIGHTS = [
  { value: 'red', label: '🔴 Red · not sent / declined' },
  { value: 'yellow', label: '🟡 Yellow · awaiting' },
  { value: 'green', label: '🟢 Green · completed' },
];

/** The traffic light a pipeline row shows (an Old Client's Telegram approval maps onto the same three colours). */
const pipelineLight = (s) => {
  if (isOldClientSale(s)) {
    if (s.status === OLD_CLIENT_STATUS.approved) return 'green';
    if (s.status === OLD_CLIENT_STATUS.declined) return 'red';
    return 'yellow';
  }
  return getEKycLight(s);
};

/** 'new:green', 'old:declined', ...: the row's client type and its status in the e-KYC & E-Sign column. */
const pipelineStatus = (s) => {
  if (isOldClientSale(s)) {
    return `old:${s.status === OLD_CLIENT_STATUS.approved ? 'approved' : s.status === OLD_CLIENT_STATUS.declined ? 'declined' : 'awaiting'}`;
  }
  const light = getEKycLight(s);
  if (light !== 'red') return `new:${light}`;
  if (s.stage === 'Rejected' || s.status?.includes('Rejected by Super Admin')) return 'new:rejected';
  if (s.eSignStatus === 'Rejected by Client') return 'new:declined';
  if (s.eSignStatus === 'Invitation Expired') return 'new:expired';
  return 'new:red';
};

// Red: not sent (click sends e-KYC & E-Sign). Yellow: sent, waiting on the client. Green: completed and moved to Paid.
const EKycTrafficLight = ({ sale, canTrigger, isDispatching, onTrigger, onViewStatus }) => {
  const light = getEKycLight(sale);
  const isRejectedSale = sale.stage === 'Rejected' || !!sale.status?.includes('Rejected by Super Admin');

  let title;
  let label;
  let onClick = null;
  if (light === 'green') {
    title = 'e-KYC completed';
    label = 'Client signed · moved to Paid';
    onClick = onViewStatus;
  } else if (light === 'yellow') {
    title = 'Awaiting client';
    label = 'Request sent · client yet to complete e-KYC';
    onClick = onViewStatus;
  } else if (isRejectedSale) {
    title = 'Not triggered';
    label = 'Sale rejected by Super Admin';
  } else {
    title = sale.eSignStatus === 'Rejected by Client' ? 'Client declined'
      : sale.eSignStatus === 'Invitation Expired' ? 'Invitation expired'
      : 'e-KYC not triggered';
    label = canTrigger
      ? (sale.eSignStatus === 'Rejected by Client' || sale.eSignStatus === 'Invitation Expired' ? 'Click to re-send e-KYC & E-Sign' : 'Click to send e-KYC & E-Sign')
      : 'Awaiting Super Admin';
    if (canTrigger) onClick = onTrigger;
  }

  const content = (
    <>
      <span className="ekyc-light-housing" aria-hidden="true">
        {LIGHTS.map(l => <span key={l} className={`ekyc-lamp ${l}${l === light ? ' lit' : ''}`} />)}
      </span>
      <span className="ekyc-light-text">
        <span className="ekyc-light-title">{title}</span>
        <span className="ekyc-light-label">{label}</span>
      </span>
    </>
  );

  return onClick ? (
    <button
      type="button"
      className={`ekyc-light ${light}`}
      onClick={onClick}
      disabled={light === 'red' && isDispatching}
      title={light === 'red' ? "Create the real Leegality signing request with this client's signature type" : 'Live status from Leegality'}
    >
      {content}
    </button>
  ) : (
    <span className={`ekyc-light ${light}`}>{content}</span>
  );
};

export const SaleApprovalWorkflow = () => {
  const { 
    sales, 
    simulatedRole,
    rejectSale,
    hasPermission,
    voiceAgentSettings,
    triggerEKycAndESign,
    deleteESignLink,
    setSaleSignatureType,
    currentUser
  } = useCRM();
  const { showToast } = useToast();

  // Per-client signature type (Aadhaar or Virtual Sign, never both). A client without a choice yet
  // starts from the E-Sign Block's setting: Aadhaar when only Aadhaar is on there, otherwise Virtual Sign.
  const [defaultSignatureType, setDefaultSignatureType] = useState('virtualSign');
  useEffect(() => {
    if (currentUser?.role !== 'Super Admin') return;
    getSignatureTypes()
      .then(cfg => setDefaultSignatureType(cfg.aadhaar && !cfg.virtualSign ? 'aadhaar' : 'virtualSign'))
      .catch(() => {});
  }, [currentUser?.role]);
  const sentCombo = (s) => s.eSignDetails?.signatureTypes?.combo;
  const signatureTypeOf = (s) =>
    s.signatureType || (['aadhaar', 'virtualSign'].includes(sentCombo(s)) ? sentCombo(s) : defaultSignatureType);
  const signatureTypeLocked = (s) =>
    isRealLeegalityDispatch(s) && !['Rejected by Client', 'Invitation Expired'].includes(s.eSignStatus);
  const handleSignatureTypeChange = (s, type) => {
    setSaleSignatureType(s.id, type);
    showToast(`'${s.clientName}' will sign with ${type === 'aadhaar' ? 'Aadhaar' : 'Virtual Sign'}.`, 'info');
  };
  const SignatureTypeCell = ({ sale }) => (
    <SaleSignatureTypeToggle
      value={signatureTypeOf(sale)}
      onChange={type => handleSignatureTypeChange(sale, type)}
      disabled={!hasPermission('sale-approvals') || isDispatchingDirect}
      locked={signatureTypeLocked(sale)}
    />
  );

  const [selectedReviewSale, setSelectedReviewSale] = useState(null);
  const [selectedVoiceSale, setSelectedVoiceSale] = useState(null);
  const [liveDispatchData, setLiveDispatchData] = useState(null); // { sale, result }
  const [isDispatchingDirect, setIsDispatchingDirect] = useState(false);

  const handleReject = (id, name) => {
    rejectSale(id, 'Super Admin declined sale details.');
    showToast(`Sale for '${name}' rejected.`, 'info');
  };

  // Delete: only a Super Admin, only for a link that was sent and not yet signed
  const [deletingId, setDeletingId] = useState(null);
  const canDeleteLink = (s) => currentUser?.role === 'Super Admin' && isRealLeegalityDispatch(s) && s.eSignStatus !== 'Completed';
  const handleDeleteLink = async (s) => {
    const docId = s.eSignDocumentId || s.eSignDetails?.documentId;
    if (!await confirmAsync(`Delete the e-sign link sent to '${s.clientName}' (Leegality Doc ID: ${docId})?

The client will no longer be able to sign it. The sale goes back to the pending queue so e-KYC & E-Sign can be sent again.`, { danger: true, confirmLabel: 'Delete link' })) return;
    setDeletingId(s.id);
    try {
      await deleteESignLink(s.id);
      showToast(`E-sign link for '${s.clientName}' deleted on Leegality.`, 'success');
    } catch (err) {
      showToast(`E-sign link not deleted: ${err.message}`, 'error');
    } finally {
      setDeletingId(null);
    }
  };

  const DeleteLinkButton = ({ sale }) => (
    <button
      className="btn-danger"
      style={{ padding: '3px 8px', fontSize: '0.74rem', gap: '4px', display: 'inline-flex', alignItems: 'center' }}
      onClick={() => handleDeleteLink(sale)}
      disabled={deletingId === sale.id}
      title="Delete the e-sign link already sent on Leegality (Super Admin)"
    >
      <Trash2 size={12} /> {deletingId === sale.id ? 'Deleting…' : 'Delete'}
    </button>
  );

  const handleDirectTriggerEKycAndESign = async (targetSale) => {
    setIsDispatchingDirect(true);
    const signatureType = signatureTypeOf(targetSale);
    showToast(`Dispatching live Leegality e-KYC & E-Sign package for '${targetSale.clientName}' (${signatureType === 'aadhaar' ? 'Aadhaar' : 'Virtual Sign'})...`, 'info');
    try {
      const res = await triggerEKycAndESign(targetSale.id, signatureType);
      setIsDispatchingDirect(false);
      setLiveDispatchData({ sale: targetSale, result: res.apiResult });
      showToast(`Leegality created document ${res.apiResult.documentId} for '${targetSale.clientName}'.`, 'success');
    } catch (err) {
      setIsDispatchingDirect(false);
      showToast(`Leegality Dispatch Notice: ${err.message}`, 'error');
    }
  };

  // Sales already sent to Leegality move down to the pipeline, where the traffic light tracks them.
  // Submissions still waiting on (or rejected in) the Telegram review group are not in either list.
  const inTelegramReview = (s) => s.status === TELEGRAM_REVIEW_STATUS || s.status === 'Rejected in Telegram Review';
  const awaitingTelegram = sales.filter(s => s.status === TELEGRAM_REVIEW_STATUS);
  const pendingSales = sales.filter(s =>
    !inTelegramReview(s) && (
      // A record without a status (bad or partial data) must not take the whole page down
      String(s.status || '').includes('Pending') ||
      String(s.status || '').includes('Voice Call Pending')
    )
  );
  const processedSales = sales.filter(s => !inTelegramReview(s) && !pendingSales.some(p => p.id === s.id));

  // Pipeline filters: date range, submitted by, traffic light, client type (with every e-KYC / E-Sign status)
  const [pipeFrom, setPipeFrom] = useState('');
  const [pipeTo, setPipeTo] = useState('');
  const [pipeBy, setPipeBy] = useState('');
  const [pipeLight, setPipeLight] = useState('');
  const [pipeType, setPipeType] = useState('');
  const pipeActive = !!(pipeFrom || pipeTo || pipeBy || pipeLight || pipeType);
  const submitters = useMemo(
    () => [...new Set(processedSales.map(s => s.employeeName).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sales]
  );
  const filteredPipeline = useMemo(() => processedSales.filter(s => {
    if (!inDayRange(s.date, pipeFrom, pipeTo)) return false;
    if (pipeBy && s.employeeName !== pipeBy) return false;
    if (pipeLight && pipelineLight(s) !== pipeLight) return false;
    if (pipeType) {
      const status = pipelineStatus(s);
      if (pipeType.includes(':') ? status !== pipeType : !status.startsWith(`${pipeType}:`)) return false;
    }
    return true;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [sales, pipeFrom, pipeTo, pipeBy, pipeLight, pipeType]);
  const pipePager = usePagination(filteredPipeline, `${pipeFrom}|${pipeTo}|${pipeBy}|${pipeLight}|${pipeType}`);
  const clearPipeFilters = () => { setPipeFrom(''); setPipeTo(''); setPipeBy(''); setPipeLight(''); setPipeType(''); };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div className="metrics-grid">
        <div className="metric-card">
          <div className="metric-info">
            <h4>Pending Approvals</h4>
            <div className="value" style={{ color: 'var(--status-warning)' }}>{pendingSales.length}</div>
          </div>
          <div className="metric-icon" style={{ backgroundColor: 'var(--status-warning-bg)', color: 'var(--status-warning)', borderColor: 'var(--status-warning-border)' }}>
            <Clock size={18} />
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-info">
            <h4>E-Signed & Finalized</h4>
            <div className="value" style={{ color: 'var(--status-success)' }}>
              {sales.filter(s => getEKycLight(s) === 'green').length}
            </div>
          </div>
          <div className="metric-icon" style={{ backgroundColor: 'var(--status-success-bg)', color: 'var(--status-success)', borderColor: 'var(--status-success-border)' }}>
            <FileSignature size={18} />
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-info">
            <h4>Total Registered Sales</h4>
            <div className="value">{sales.length}</div>
          </div>
          <div className="metric-icon">
            <FileCheck size={18} />
          </div>
        </div>
      </div>

      <div className="directory-card">
        <div className="directory-toolbar">
          <div className="directory-title-area">
            <h3>Sale Approval & Automated Verification Queue</h3>
            <p>Super Admin reviews submissions, manages Voice Agent verification, and monitors Leegality digital E-Sign.</p>
          </div>
        </div>

        {/* Pending Approvals Table */}
        <div style={{ padding: '12px 20px', background: 'var(--bg-table-head)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h4 style={{ fontSize: '0.86rem', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
            <Clock size={15} /> Pending Super Admin Approval Queue ({pendingSales.length})
            {awaitingTelegram.length > 0 && (
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 500 }}>
                · {awaitingTelegram.length} awaiting Telegram group approval
              </span>
            )}
          </h4>
          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            Voice Agent: <strong>{voiceAgentSettings?.enabled ? 'Enabled' : 'Disabled'}</strong>
          </span>
        </div>

        <div className="table-responsive">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Client Name</th>
                <th>Sale Amount</th>
                <th>Submitted By</th>
                <th>Attachments</th>
                <th>Workflow Stage</th>
                <th>Signature Type</th>
                <th>Super Admin Action</th>
              </tr>
            </thead>
            <tbody>
              {pendingSales.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                    No pending sales awaiting Super Admin approval.
                  </td>
                </tr>
              ) : (
                pendingSales.map(s => {
                  const attachmentsCount = (s.transactionAttachments || s.fullClientInfo?.transactionAttachments || []).length;
                  const isVoicePending = String(s.status || '').includes('Voice Call Pending');

                  return (
                    <tr key={s.id}>
                      <td>{s.date}</td>
                      <td style={{ fontWeight: 600 }}>{s.clientName}</td>
                      <td style={{ fontWeight: 700, color: 'var(--accent)' }}>{s.amount}</td>
                      <td>{s.employeeName}</td>
                      <td>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.76rem', color: attachmentsCount > 0 ? '#10b981' : 'var(--text-muted)' }}>
                          <Paperclip size={12} /> {attachmentsCount} File{attachmentsCount === 1 ? '' : 's'}
                        </span>
                      </td>
                      <td>
                        <span className="badge" style={{ 
                          background: isVoicePending ? 'rgba(59, 130, 246, 0.15)' : 'var(--status-warning-bg)', 
                          color: isVoicePending ? '#60a5fa' : 'var(--status-warning)', 
                          border: `1px solid ${isVoicePending ? 'rgba(59, 130, 246, 0.3)' : 'var(--status-warning-border)'}` 
                        }}>
                          {s.stage === 'Under Review by Super Admin' ? 'E-Sign is pending' : (s.stage || s.status)}
                        </span>
                      </td>
                      <td><SignatureTypeCell sale={s} /></td>
                      <td>
                        {hasPermission('sale-approvals') ? (
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            {/* Direct provision to trigger e-KYC & E-Sign process (or check status once dispatched) */}
                            {isRealLeegalityDispatch(s) ? (
                              <button
                                className="btn-secondary"
                                style={{ padding: '3px 10px', fontSize: '0.74rem', gap: '5px', fontWeight: 700, borderColor: '#0ea5e9', color: '#38bdf8' }}
                                onClick={() => setLiveDispatchData({ sale: s, result: s.eSignDetails?.documentId ? s.eSignDetails : { documentId: s.eSignDocumentId } })}
                                title="Live signing status from Leegality"
                              >
                                <ShieldCheck size={12} /> Leegality Status
                              </button>
                            ) : (
                            <button
                              className="btn-primary"
                              style={{
                                padding: '3px 10px',
                                fontSize: '0.74rem',
                                gap: '5px',
                                fontWeight: 700,
                                background: 'linear-gradient(135deg, #0ea5e9 0%, #10b981 100%)',
                                boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3)',
                                border: 'none',
                                color: '#ffffff'
                              }}
                              onClick={() => handleDirectTriggerEKycAndESign(s)}
                              disabled={isDispatchingDirect}
                              title="Send the real Leegality e-KYC & E-Sign request with this client's signature type"
                            >
                              <Sparkles size={12} /> Trigger e-KYC & E-Sign
                            </button>
                            )}

                            {/* Open Review Email Modal */}
                            <button
                              className="btn-secondary"
                              style={{ padding: '3px 8px', fontSize: '0.74rem', gap: '4px' }}
                              onClick={() => setSelectedReviewSale(s)}
                              title="Inspect Approval Email and decide Voice Call / Skip options"
                            >
                              <Mail size={12} /> Review Email
                            </button>

                            {isVoicePending ? (
                              <button
                                className="btn-secondary"
                                style={{ padding: '3px 8px', fontSize: '0.74rem', gap: '4px', borderColor: '#10b981', color: '#10b981' }}
                                onClick={() => setSelectedVoiceSale(s)}
                              >
                                <PhoneCall size={12} /> Launch Voice Call
                              </button>
                            ) : null}

                            <button
                              className="btn-danger"
                              style={{ padding: '3px 8px', fontSize: '0.74rem' }}
                              onClick={() => handleReject(s.id, s.clientName)}
                            >
                              <XCircle size={12} /> Reject
                            </button>

                            {canDeleteLink(s) && <DeleteLinkButton sale={s} />}
                          </div>
                        ) : (
                          <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                            Awaiting Approval Action
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Processed / Finalized Pipeline Table */}
        <div style={{ padding: '12px 20px', background: 'var(--bg-table-head)', borderTop: '1px solid var(--border-color)', borderBottom: '1px solid var(--border-color)', marginTop: '20px' }}>
          <h4 style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <ShieldCheck size={15} /> Verified & E-Sign Finalized Pipeline ({processedSales.length})
          </h4>
        </div>

        <div style={{ padding: '12px 20px 0' }}>
          <FilterBar active={pipeActive} onClear={clearPipeFilters} shown={filteredPipeline.length} total={processedSales.length} noun="sales">
            <DateRangeFilter label="Date" id="pipe-date" from={pipeFrom} to={pipeTo} onChange={(f, t) => { setPipeFrom(f); setPipeTo(t); }} />
            <SelectFilter label="Submitted by" value={pipeBy} onChange={setPipeBy} options={submitters} allLabel="Everyone" />
            <SelectFilter label="Current stage" value={pipeLight} onChange={setPipeLight} options={STAGE_LIGHTS} allLabel="All lights" />
            <SelectFilter label="Client type" value={pipeType} onChange={setPipeType} options={PIPELINE_STATUSES} allLabel="Old & New" />
          </FilterBar>
        </div>

        <div className="table-responsive">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Client Name</th>
                <th>Amount</th>
                <th>Submitted By</th>
                <th>Current Stage</th>
                <th>Signature Type</th>
                <th>e-KYC & E-Sign</th>
              </tr>
            </thead>
            <tbody>
              {filteredPipeline.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                    {processedSales.length === 0 ? 'No finalized sales yet.' : 'No sales match these filters.'}
                  </td>
                </tr>
              ) : (
                pipePager.pageItems.map(s => {
                  return (
                    <tr key={s.id}>
                      <td>{s.date}</td>
                      <td style={{ fontWeight: 600 }}>{s.clientName}</td>
                      <td>{s.amount}</td>
                      <td>{s.employeeName}</td>
                      <td>
                        <span className="badge badge-disposition">
                          <ArrowRight size={11} /> {s.stage || 'Approved'}
                        </span>
                      </td>
                      <td>
                        {isOldClientSale(s)
                          ? <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>Not sent for e-sign</span>
                          : <SignatureTypeCell sale={s} />}
                      </td>
                      <td>
                        {isOldClientSale(s) ? (
                          // Old Client: approved in the Telegram group, invoice emailed; never sent for e-KYC
                          <span
                            className="badge"
                            title={s.invoiceNumber ? `Invoice ${s.invoiceNumber} emailed to ${s.invoiceEmailedTo || 'the client'}` : undefined}
                            style={{
                              background: s.status === OLD_CLIENT_STATUS.declined ? 'rgba(239, 68, 68, 0.12)' : 'rgba(245, 158, 11, 0.12)',
                              color: s.status === OLD_CLIENT_STATUS.declined ? '#ef4444' : '#d97706',
                              border: '1px solid currentColor'
                            }}
                          >
                            Old Client · {s.status === OLD_CLIENT_STATUS.approved ? `Invoice ${s.invoiceNumber || ''} emailed`
                              : s.status === OLD_CLIENT_STATUS.declined ? 'Declined in Telegram'
                              : 'Awaiting Telegram approval'}
                          </span>
                        ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <EKycTrafficLight
                            sale={s}
                            canTrigger={hasPermission('sale-approvals')}
                            isDispatching={isDispatchingDirect}
                            onTrigger={() => handleDirectTriggerEKycAndESign(s)}
                            onViewStatus={() => setLiveDispatchData({ sale: s, result: s.eSignDetails?.documentId ? s.eSignDetails : { documentId: s.eSignDocumentId } })}
                          />
                          {canDeleteLink(s) && <DeleteLinkButton sale={s} />}
                        </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div style={{ padding: '0 20px 14px' }}>
          <TablePager pager={pipePager} label="sales" />
        </div>
      </div>

      {/* Super Admin Email Review Modal */}
      <SuperAdminEmailReviewModal
        isOpen={!!selectedReviewSale}
        sale={selectedReviewSale}
        onClose={() => setSelectedReviewSale(null)}
        onExecuteVoiceCall={(sale) => setSelectedVoiceSale(sale)}
        onSkipVoiceCall={(sale) => handleDirectTriggerEKycAndESign(sale)}
        onTriggerEKycAndESign={(sale) => handleDirectTriggerEKycAndESign(sale)}
      />

      {/* Automated Voice Agent Verification Modal */}
      <VoiceAgentCallModal
        isOpen={!!selectedVoiceSale}
        sale={selectedVoiceSale}
        onClose={() => setSelectedVoiceSale(null)}
        onProceedToESign={(sale) => handleDirectTriggerEKycAndESign(sale)}
      />

      {/* Leegality e-KYC & E-Sign status modal (live data via CRM backend) */}
      <LiveLeegalityDispatchModal
        isOpen={!!liveDispatchData}
        sale={liveDispatchData?.sale}
        dispatchResult={liveDispatchData?.result}
        onClose={() => setLiveDispatchData(null)}
      />

    </div>
  );
};
