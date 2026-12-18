'use client';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import api from '../../lib/api';
import { hasPerm, isOwnerUser } from '../../lib/permissions';
import { loadRazorpayScript } from '../../lib/razorpay';
import { Pencil, Trash2, Plus, GripVertical, Check, X } from 'lucide-react';
import { useToast } from '../../components/ToastProvider';
import { useConfirmDialog } from '../../components/ConfirmDialogProvider';

const COLOR_PALETTE = [
  '#2f9e6f', '#0066cc', '#b06a00', '#2a6fb0',
  '#7b5ea7', '#c8372f', '#6b6b6b', '#b0548c',
  '#3a8fd9', '#e06b3f', '#1e7d5c', '#8a6d00',
];

// Mirrors backend/utils/invoice.js's formatInvoiceNumber — kept in sync by
// hand since it's a small, stable piece of logic; this copy only drives the
// live preview, the backend's copy is what actually gets used.
function formatInvoicePreview(pattern, seq) {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = String(now.getFullYear());
  const yy = yyyy.slice(-2);
  const seqStr = String(seq).padStart(5, '0');

  let base = pattern && pattern.trim() ? pattern.trim() : 'INV-{seq}';
  // A pattern with no {seq} tag would otherwise show the same "number" for
  // every invoice — append the counter automatically, same as the backend.
  if (!base.includes('{seq}')) {
    base += /[-/_\s]$/.test(base) ? '{seq}' : '-{seq}';
  }

  return base
    .replace(/\{seq\}/g, seqStr)
    .replace(/\{yyyy\}/g, yyyy)
    .replace(/\{yy\}/g, yy)
    .replace(/\{dd\}/g, dd)
    .replace(/\{mm\}/g, mm);
}

const TABS = [
  { key: 'general',  label: 'General' },
  { key: 'pipeline', label: 'Pipeline' },
  { key: 'currency', label: 'Currency' },
  { key: 'billing',  label: 'Team & Billing' },
  { key: 'security', label: 'Security' },
];

export default function SettingsPage() {
  const router = useRouter();
  const showToast = useToast();
  const confirmDialog = useConfirmDialog();
  const [activeTab, setActiveTab]      = useState('general');
  const [currencies, setCurrencies]    = useState([]);
  const [settings, setSettings]        = useState({ currency: 'INR', currency_symbol: '₹', institute_name: '', order_fulfillment_stage: '' });
  const [loading, setLoading]          = useState(true);
  const [saving, setSaving]            = useState(false);
  const [saved, setSaved]              = useState(false);
  const [user, setUser]                = useState(null);

  // Organisation details — set during onboarding (logo/website/address etc),
  // editable here by the owner. Name/email are deliberately excluded (name
  // mirrors Business Name above, email isn't shown/editable here at all).
  const [org, setOrg]           = useState({ phone: '', address: '', city: '', state: '', website: '', logo_url: '' });
  const [orgLoaded, setOrgLoaded] = useState(false);
  const [orgSaving, setOrgSaving] = useState(false);
  const [orgSaved, setOrgSaved]   = useState(false);

  // Stages
  const [stages, setStages]            = useState([]);
  const [stagesLoading, setStagesLoading] = useState(true);
  const [editingStage, setEditingStage]   = useState(null);
  const [newStage, setNewStage]           = useState({ name: '', color: '#0066cc' });
  const [addingStage, setAddingStage]     = useState(false);
  const [stageError, setStageError]       = useState('');
  const [stageSaving, setStageSaving]     = useState(false);

  // Lead Categories — what a lead is actually about (e.g. "Stone",
  // "Thyroid") as opposed to Stage, which tracks where it is in the
  // pipeline. Same CRUD shape as Stages above, minus sort_order.
  const [categories, setCategories]           = useState([]);
  const [categoriesLoading, setCategoriesLoading] = useState(true);
  const [editingCategory, setEditingCategory]     = useState(null);
  const [newCategory, setNewCategory]             = useState({ name: '', color: '#0066cc' });
  const [addingCategory, setAddingCategory]       = useState(false);
  const [categoryError, setCategoryError]         = useState('');
  const [categorySaving, setCategorySaving]       = useState(false);

  // Order stages — same shape as lead stages above, but for customer_orders
  const [orderStages, setOrderStages]            = useState([]);
  const [orderStagesLoading, setOrderStagesLoading] = useState(true);
  const [editingOrderStage, setEditingOrderStage]   = useState(null);
  const [newOrderStage, setNewOrderStage]           = useState({ name: '', color: '#0066cc', stock_action: 'none', is_default: false, excludes_dues: false, is_delivered: false, enables_invoice: true });
  const [addingOrderStage, setAddingOrderStage]     = useState(false);
  const [orderStageError, setOrderStageError]       = useState('');
  const [orderStageSaving, setOrderStageSaving]     = useState(false);

  // Change password
  const [pwForm, setPwForm]     = useState({ old_password: '', new_password: '', confirm_password: '' });
  const [pwSaving, setPwSaving] = useState(false);
  const [pwError, setPwError]   = useState('');
  const [pwSuccess, setPwSuccess] = useState(false);

  // Team & Billing — seat usage + self-serve add-on purchase
  const [sub, setSub]                 = useState(null);
  const [employeeCount, setEmployeeCount] = useState(0);
  const [addonPrice, setAddonPrice]   = useState(499);
  const [bundles, setBundles]         = useState(1);
  const [buyingAddon, setBuyingAddon] = useState(false);
  const [billingLoaded, setBillingLoaded] = useState(false);
  const [addonMsg, setAddonMsg]       = useState('');
  const [enablingAutoRenew, setEnablingAutoRenew] = useState(false);
  const [cancellingAutoRenew, setCancellingAutoRenew] = useState(false);

  useEffect(() => {
    if (!localStorage.getItem('crm_token')) { router.push('/login'); return; }
    const u = localStorage.getItem('crm_user');
    const parsed = u ? JSON.parse(u) : null;
    if (parsed && !hasPerm(parsed, 'manage_settings')) { router.push('/dashboard'); return; }
    setUser(parsed);
    loadAll();
    loadStages();
    loadCategories();
    loadOrderStages();
  }, []);

  // Lazily loaded — only once General is open, and only for the owner
  // (organisation details belong to the account, not a per-employee thing).
  useEffect(() => {
    if (activeTab !== 'general' || orgLoaded || !user) return;
    if (!isOwnerUser(user)) { setOrgLoaded(true); return; }
    setOrgLoaded(true);
    api.get('/auth/me').then(({ data }) => {
      const o = data.organisation || {};
      setOrg({
        phone: o.phone || '',
        address: o.address || '',
        city: o.city || '',
        state: o.state || '',
        website: o.website || '',
        logo_url: o.logo_url || '',
      });
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, user]);

  const saveOrg = async () => {
    setOrgSaving(true);
    try {
      await api.put('/auth/organisation', org);
      setOrgSaved(true);
      setTimeout(() => setOrgSaved(false), 2500);
    } catch {}
    setOrgSaving(false);
  };

  // Lazily loaded — only once the Team & Billing tab is opened, and only
  // matters for the owner (the one who actually manages the subscription).
  useEffect(() => {
    if (activeTab !== 'billing' || billingLoaded || !user) return;
    if (!isOwnerUser(user)) { setBillingLoaded(true); return; }
    setBillingLoaded(true);
    Promise.all([
      api.get('/auth/subscription').catch(() => ({ data: null })),
      api.get('/employees').catch(() => ({ data: { active_count: 0 } })),
      api.get('/payments/addon/price').catch(() => ({ data: { price: 499 } })),
    ]).then(([subRes, empRes, priceRes]) => {
      setSub(subRes.data);
      // /employees returns { rows, total, active_count } since it was
      // paginated — .length here used to silently be undefined.
      setEmployeeCount(empRes.data.active_count || 0);
      setAddonPrice(priceRes.data.price || 499);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, user]);

  // Powers both "Buy More Seats" (bundleCount from the input) and each
  // expired/expiring bundle's own "Renew" button (bundleCount fixed to
  // that specific bundle's original size) — a renewal is just a new
  // purchase of the same size, not a special endpoint, since bundles are
  // independent time-boxed packs rather than something with a persistent
  // identity to extend.
  const buyAddon = async (bundleCount) => {
    const count = bundleCount ?? bundles;
    setBuyingAddon(true);
    try {
      const ok = await loadRazorpayScript();
      if (!ok) throw new Error('Could not load payment gateway');
      const { data: order } = await api.post('/payments/addon/create-order', { bundles: count });

      const rzp = new window.Razorpay({
        key: order.key_id,
        amount: order.amount,
        currency: order.currency,
        order_id: order.order_id,
        name: 'LeadLo',
        description: `+${order.seats} employee seats`,
        theme: { color: '#0066cc' },
        handler: async (response) => {
          try {
            const { data } = await api.post('/payments/addon/verify', response);
            const fresh = await api.get('/auth/subscription').catch(() => null);
            if (fresh) setSub(fresh.data);
            setAddonMsg(`✓ ${data.seats_added} seats added — you now have ${data.new_limit} total, valid for 30 days.`);
            setTimeout(() => setAddonMsg(''), 6000);
          } catch {
            showToast('Payment succeeded but activation failed — contact support.', 'error');
          } finally {
            setBuyingAddon(false);
          }
        },
        modal: { ondismiss: () => setBuyingAddon(false) },
      });
      rzp.on('payment.failed', () => setBuyingAddon(false));
      rzp.open();
    } catch (err) {
      showToast(err?.response?.data?.error || err.message || 'Could not start payment', 'error');
      setBuyingAddon(false);
    }
  };

  // Authorizes a recurring mandate on the CURRENT plan/billing cycle — for
  // a tenant who's on a plan already (trial or a manually-renewed paid
  // plan) but has no saved card yet, so future renewals stop needing a
  // manual visit here.
  const enableAutoRenew = async () => {
    if (!sub) return;
    setEnablingAutoRenew(true);
    try {
      const ok = await loadRazorpayScript();
      if (!ok) throw new Error('Could not load payment gateway');
      const cycle = sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly';
      const { data: rzpSub } = await api.post('/payments/subscribe', { plan_id: sub.plan_id, billing_cycle: cycle });

      const rzp = new window.Razorpay({
        key: rzpSub.key_id,
        subscription_id: rzpSub.razorpay_subscription_id,
        name: `LeadLo — ${rzpSub.plan_name} Plan`,
        description: rzpSub.starts_after_trial
          ? `Base plan — starts when your trial ends`
          : `Base plan — ${rzpSub.billing_cycle}`,
        theme: { color: '#0066cc' },
        handler: () => {
          setAddonMsg('✓ Card saved — future renewals will charge automatically.');
          setTimeout(() => setAddonMsg(''), 8000);
          setEnablingAutoRenew(false);
          // Refresh so the saved-card summary below reflects the new mandate
          // once the webhook (or the very next page load) catches up.
          api.get('/auth/subscription').then((r) => setSub(r.data)).catch(() => {});
        },
        modal: { ondismiss: () => setEnablingAutoRenew(false) },
      });
      rzp.on('payment.failed', () => setEnablingAutoRenew(false));
      rzp.open();
    } catch (err) {
      showToast(err?.response?.data?.error || err.message || 'Could not start payment', 'error');
      setEnablingAutoRenew(false);
    }
  };

  const cancelAutoRenew = async () => {
    setCancellingAutoRenew(true);
    await confirmDialog({
      title: 'Cancel Auto-Renewal',
      message: "Cancel auto-renewal? You keep full access until your current period ends, then you'll need to renew manually.",
      confirmLabel: 'Cancel Auto-Renewal',
      danger: true,
      onConfirm: async () => {
        const { data } = await api.post('/payments/cancel');
        setSub((s) => ({ ...s, cancel_at_period_end: true, ends_at: data.ends_at }));
      },
    });
    setCancellingAutoRenew(false);
  };

  const loadAll = async () => {
    setLoading(true);
    try {
      const [curRes, setRes] = await Promise.all([
        api.get('/settings/currencies'),
        api.get('/settings'),
      ]);
      setCurrencies(curRes.data);
      setSettings({
        currency: setRes.data.currency || 'INR',
        currency_symbol: setRes.data.currency_symbol || '₹',
        institute_name: setRes.data.institute_name || '',
        order_fulfillment_stage: setRes.data.order_fulfillment_stage || '',
        invoice_seq_start: setRes.data.invoice_seq_start ?? 0,
        invoice_seq_pattern: setRes.data.invoice_seq_pattern || 'INV-{seq}',
      });
      localStorage.setItem('crm_settings', JSON.stringify(setRes.data));
    } catch {}
    setLoading(false);
  };

  const loadStages = async () => {
    setStagesLoading(true);
    try {
      const { data } = await api.get('/stages');
      setStages(data);
    } catch {}
    setStagesLoading(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put('/settings', settings);
      localStorage.setItem('crm_settings', JSON.stringify(data));
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch {}
    setSaving(false);
  };

  // ── Stage CRUD ──────────────────────────────────────────────────
  const startEditStage = (s) => { setEditingStage({ id: s.id, name: s.name, color: s.color }); setStageError(''); };
  const cancelEdit = () => { setEditingStage(null); setStageError(''); };
  const cancelAdd  = () => { setAddingStage(false); setNewStage({ name: '', color: '#0066cc' }); setStageError(''); };

  const saveEditStage = async () => {
    if (!editingStage.name.trim()) { setStageError('Name is required'); return; }
    setStageSaving(true); setStageError('');
    try {
      await api.put(`/stages/${editingStage.id}`, { name: editingStage.name.trim(), color: editingStage.color });
      setEditingStage(null);
      await loadStages();
    } catch (err) { setStageError(err.response?.data?.error || 'Failed to save'); }
    setStageSaving(false);
  };

  const saveNewStage = async () => {
    if (!newStage.name.trim()) { setStageError('Name is required'); return; }
    setStageSaving(true); setStageError('');
    try {
      await api.post('/stages', { name: newStage.name.trim(), color: newStage.color, sort_order: stages.length });
      setAddingStage(false);
      setNewStage({ name: '', color: '#0066cc' });
      await loadStages();
    } catch (err) { setStageError(err.response?.data?.error || 'Failed to save'); }
    setStageSaving(false);
  };

  const deleteStage = async (s) => {
    await confirmDialog({
      title: 'Delete Stage',
      message: `Delete stage "${s.name}"? Leads using this stage must be moved first.`,
      confirmLabel: 'Delete Stage',
      danger: true,
      onConfirm: async () => {
        await api.delete(`/stages/${s.id}`);
        await loadStages();
      },
    });
  };

  // ── Lead Category CRUD ──────────────────────────────────────────
  const loadCategories = async () => {
    setCategoriesLoading(true);
    try {
      const { data } = await api.get('/lead-categories');
      setCategories(data);
    } catch {}
    setCategoriesLoading(false);
  };

  const startEditCategory = (c) => { setEditingCategory({ id: c.id, name: c.name, color: c.color }); setCategoryError(''); };
  const cancelEditCategory = () => { setEditingCategory(null); setCategoryError(''); };
  const cancelAddCategory  = () => { setAddingCategory(false); setNewCategory({ name: '', color: '#0066cc' }); setCategoryError(''); };

  const saveEditCategory = async () => {
    if (!editingCategory.name.trim()) { setCategoryError('Name is required'); return; }
    setCategorySaving(true); setCategoryError('');
    try {
      await api.put(`/lead-categories/${editingCategory.id}`, { name: editingCategory.name.trim(), color: editingCategory.color });
      setEditingCategory(null);
      await loadCategories();
    } catch (err) { setCategoryError(err.response?.data?.error || 'Failed to save'); }
    setCategorySaving(false);
  };

  const saveNewCategory = async () => {
    if (!newCategory.name.trim()) { setCategoryError('Name is required'); return; }
    setCategorySaving(true); setCategoryError('');
    try {
      await api.post('/lead-categories', { name: newCategory.name.trim(), color: newCategory.color });
      setAddingCategory(false);
      setNewCategory({ name: '', color: '#0066cc' });
      await loadCategories();
    } catch (err) { setCategoryError(err.response?.data?.error || 'Failed to save'); }
    setCategorySaving(false);
  };

  const deleteCategory = async (c) => {
    await confirmDialog({
      title: 'Delete Category',
      message: `Leads tagged "${c.name}" will become uncategorised. This cannot be undone.`,
      confirmLabel: 'Delete Category',
      danger: true,
      onConfirm: async () => {
        await api.delete(`/lead-categories/${c.id}`);
        await loadCategories();
      },
    });
  };

  const loadOrderStages = async () => {
    setOrderStagesLoading(true);
    try {
      const { data } = await api.get('/order-stages');
      setOrderStages(data);
    } catch {}
    setOrderStagesLoading(false);
  };

  // ── Order Stage CRUD ────────────────────────────────────────────
  const startEditOrderStage = (s) => { setEditingOrderStage({ id: s.id, name: s.name, color: s.color, stock_action: s.stock_action || 'none', is_default: s.is_default, excludes_dues: s.excludes_dues, is_delivered: s.is_delivered, enables_invoice: s.enables_invoice }); setOrderStageError(''); };
  const cancelEditOrderStage = () => { setEditingOrderStage(null); setOrderStageError(''); };
  const cancelAddOrderStage  = () => { setAddingOrderStage(false); setNewOrderStage({ name: '', color: '#0066cc', stock_action: 'none', is_default: false, excludes_dues: false, is_delivered: false, enables_invoice: true }); setOrderStageError(''); };

  const saveEditOrderStage = async () => {
    if (!editingOrderStage.name.trim()) { setOrderStageError('Name is required'); return; }
    setOrderStageSaving(true); setOrderStageError('');
    try {
      await api.put(`/order-stages/${editingOrderStage.id}`, {
        name: editingOrderStage.name.trim(),
        color: editingOrderStage.color,
        stock_action: editingOrderStage.stock_action,
        is_default: editingOrderStage.is_default,
        excludes_dues: editingOrderStage.excludes_dues,
        is_delivered: editingOrderStage.is_delivered,
        enables_invoice: editingOrderStage.enables_invoice,
      });
      setEditingOrderStage(null);
      await loadOrderStages();
    } catch (err) { setOrderStageError(err.response?.data?.error || 'Failed to save'); }
    setOrderStageSaving(false);
  };

  const saveNewOrderStage = async () => {
    if (!newOrderStage.name.trim()) { setOrderStageError('Name is required'); return; }
    setOrderStageSaving(true); setOrderStageError('');
    try {
      await api.post('/order-stages', {
        name: newOrderStage.name.trim(),
        color: newOrderStage.color,
        sort_order: orderStages.length,
        stock_action: newOrderStage.stock_action,
        is_default: newOrderStage.is_default,
        excludes_dues: newOrderStage.excludes_dues,
        is_delivered: newOrderStage.is_delivered,
        enables_invoice: newOrderStage.enables_invoice,
      });
      setAddingOrderStage(false);
      setNewOrderStage({ name: '', color: '#0066cc', stock_action: 'none', is_default: false, excludes_dues: false, is_delivered: false });
      await loadOrderStages();
    } catch (err) { setOrderStageError(err.response?.data?.error || 'Failed to save'); }
    setOrderStageSaving(false);
  };

  const deleteOrderStage = async (s) => {
    await confirmDialog({
      title: 'Delete Order Stage',
      message: `Delete order stage "${s.name}"? Orders using this stage must be moved first.`,
      confirmLabel: 'Delete Stage',
      danger: true,
      onConfirm: async () => {
        await api.delete(`/order-stages/${s.id}`);
        await loadOrderStages();
      },
    });
  };

  // ── Change Password ─────────────────────────────────────────────
  const changePassword = async () => {
    setPwError('');
    if (!pwForm.old_password || !pwForm.new_password || !pwForm.confirm_password) {
      setPwError('All fields are required'); return;
    }
    if (pwForm.new_password !== pwForm.confirm_password) {
      setPwError('New passwords do not match'); return;
    }
    if (pwForm.new_password.length < 6) {
      setPwError('New password must be at least 6 characters'); return;
    }
    setPwSaving(true);
    try {
      await api.post('/settings/change-password', {
        old_password: pwForm.old_password,
        new_password: pwForm.new_password,
      });
      setPwSuccess(true);
      setPwForm({ old_password: '', new_password: '', confirm_password: '' });
      setTimeout(() => setPwSuccess(false), 3000);
    } catch (err) { setPwError(err.response?.data?.error || 'Failed to change password'); }
    setPwSaving(false);
  };

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: 'var(--text-muted)' }}>Loading...</div>
  );

  return (
    <div style={{ padding: '28px 32px', maxWidth: 720 }}>
      {/* Header */}
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ fontFamily: 'var(--font-main)', fontSize: 22, fontWeight: 700, color: 'var(--text-primary)' }}>Settings</h1>
        <p style={{ color: 'var(--text-muted)', fontSize: 13, marginTop: 4 }}>Manage your app preferences and account settings</p>
      </div>

      {/* Tab bar */}
      <div style={{
        display: 'flex', gap: 2,
        background: 'var(--bg-surface)', borderRadius: 10, padding: 4,
        marginBottom: 24, width: 'fit-content',
        border: '1px solid var(--border)',
      }}>
        {TABS.filter(t => t.key !== 'billing' || isOwnerUser(user)).map(t => {
          const active = activeTab === t.key;
          return (
            <button key={t.key} onClick={() => setActiveTab(t.key)} style={{
              padding: '7px 20px', borderRadius: 7, border: 'none', cursor: 'pointer',
              fontFamily: 'var(--font-main)', fontWeight: active ? 700 : 500,
              fontSize: 13,
              background: active ? 'var(--teal)' : 'transparent',
              color: active ? '#fff' : 'var(--text-muted)',
              transition: 'all 0.15s',
            }}>
              {t.label}
            </button>
          );
        })}
      </div>

      {/* ── TAB: General ─────────────────────────────────────────── */}
      {activeTab === 'general' && (
        <div>
          <Card title="Business Info">
            <div style={{ marginBottom: 14 }}>
              <label style={lbl}>Business Name</label>
              <input
                value={settings.institute_name}
                onChange={e => setSettings(s => ({ ...s, institute_name: e.target.value }))}
                placeholder="e.g. Zalgo Infotech"
                style={inp}
              />
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
                This name will be used in automated messages sent to leads and customers.
              </div>
            </div>
          </Card>

          {user && isOwnerUser(user) && (
            <Card title="Organisation Details">
              <div style={{ marginBottom: 14 }}>
                <label style={lbl}>Logo URL</label>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <input
                    value={org.logo_url}
                    onChange={e => setOrg(o => ({ ...o, logo_url: e.target.value }))}
                    placeholder="https://yoursite.com/logo.png"
                    style={{ ...inp, flex: 1 }}
                  />
                  {org.logo_url && (
                    <div style={{
                      width: 42, height: 42, borderRadius: 8, border: '1px solid var(--border)',
                      overflow: 'hidden', flexShrink: 0, background: 'var(--bg-surface)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <img
                        src={org.logo_url}
                        alt="preview"
                        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                        onError={e => { e.target.style.display = 'none'; }}
                      />
                    </div>
                  )}
                </div>
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={lbl}>Website</label>
                <input
                  value={org.website}
                  onChange={e => setOrg(o => ({ ...o, website: e.target.value }))}
                  placeholder="https://yourwebsite.com"
                  style={inp}
                />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={lbl}>Phone</label>
                <input
                  value={org.phone}
                  onChange={e => setOrg(o => ({ ...o, phone: e.target.value }))}
                  placeholder="+91 98765 43210"
                  style={inp}
                />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={lbl}>Address</label>
                <input
                  value={org.address}
                  onChange={e => setOrg(o => ({ ...o, address: e.target.value }))}
                  placeholder="Street address"
                  style={inp}
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 18 }}>
                <div>
                  <label style={lbl}>City</label>
                  <input
                    value={org.city}
                    onChange={e => setOrg(o => ({ ...o, city: e.target.value }))}
                    style={inp}
                  />
                </div>
                <div>
                  <label style={lbl}>State</label>
                  <input
                    value={org.state}
                    onChange={e => setOrg(o => ({ ...o, state: e.target.value }))}
                    style={inp}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <SaveBtn saving={orgSaving} saved={orgSaved} onClick={saveOrg} />
              </div>
            </Card>
          )}

          {user && (
            <Card title="Account Info">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <InfoBox label="Name" value={user.name} />
                <InfoBox label="Email" value={user.email} />
                <InfoBox label="Role" value={user.role || '—'} />
              </div>
            </Card>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <SaveBtn saving={saving} saved={saved} onClick={save} />
          </div>
        </div>
      )}

      {/* ── TAB: Pipeline ────────────────────────────────────────── */}
      {activeTab === 'pipeline' && (
        <>
        <Card title="Pipeline Stages">
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
            Customise the stages in your lead pipeline. Click pencil to edit name or colour, trash to delete.
          </p>

          {stageError && <ErrorBox msg={stageError} />}

          {stagesLoading ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '12px 0' }}>Loading stages…</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {stages.map(s => {
                const isEditing = editingStage?.id === s.id;
                return (
                  <div key={s.id} style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    background: 'var(--bg-surface)', border: '1px solid var(--border)',
                    borderRadius: 10, padding: '10px 14px',
                  }}>
                    <GripVertical size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                    <div style={{
                      width: 14, height: 14, borderRadius: '50%',
                      background: isEditing ? editingStage.color : s.color,
                      flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)',
                    }} />

                    {isEditing ? (
                      <>
                        <input
                          value={editingStage.name}
                          onChange={e => setEditingStage(es => ({ ...es, name: e.target.value }))}
                          onKeyDown={e => { if (e.key === 'Enter') saveEditStage(); if (e.key === 'Escape') cancelEdit(); }}
                          autoFocus
                          style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                        />
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          {COLOR_PALETTE.map(c => (
                            <button key={c} onClick={() => setEditingStage(es => ({ ...es, color: c }))} title={c} style={{
                              width: 18, height: 18, borderRadius: '50%', background: c, border: 'none', cursor: 'pointer',
                              outline: editingStage.color === c ? `2px solid ${c}` : 'none', outlineOffset: 2, flexShrink: 0,
                            }} />
                          ))}
                        </div>
                        <button onClick={saveEditStage} disabled={stageSaving} title="Save" style={iconBtn('var(--success)')}><Check size={14} /></button>
                        <button onClick={cancelEdit} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                      </>
                    ) : (
                      <>
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-main)', color: 'var(--text-primary)' }}>
                          {s.name}
                        </span>
                        <span style={{
                          fontSize: 10, color: s.color, background: s.color + '22',
                          borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)',
                        }}>Stage</span>
                        <button onClick={() => startEditStage(s)} title="Edit" style={iconBtn('var(--teal)')}><Pencil size={13} /></button>
                        <button onClick={() => deleteStage(s)} title="Delete" style={iconBtn('var(--danger)')}><Trash2 size={13} /></button>
                      </>
                    )}
                  </div>
                );
              })}

              {addingStage ? (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  background: 'var(--bg-surface)', border: '1px solid var(--teal)',
                  borderRadius: 10, padding: '10px 14px',
                }}>
                  <Plus size={14} style={{ color: 'var(--teal)', flexShrink: 0 }} />
                  <div style={{ width: 14, height: 14, borderRadius: '50%', background: newStage.color, flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)' }} />
                  <input
                    value={newStage.name}
                    onChange={e => setNewStage(ns => ({ ...ns, name: e.target.value }))}
                    onKeyDown={e => { if (e.key === 'Enter') saveNewStage(); if (e.key === 'Escape') cancelAdd(); }}
                    placeholder="Stage name…"
                    autoFocus
                    style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                  />
                  <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                    {COLOR_PALETTE.map(c => (
                      <button key={c} onClick={() => setNewStage(ns => ({ ...ns, color: c }))} title={c} style={{
                        width: 18, height: 18, borderRadius: '50%', background: c, border: 'none', cursor: 'pointer',
                        outline: newStage.color === c ? `2px solid ${c}` : 'none', outlineOffset: 2, flexShrink: 0,
                      }} />
                    ))}
                  </div>
                  <button onClick={saveNewStage} disabled={stageSaving} title="Add" style={iconBtn('var(--success)')}><Check size={14} /></button>
                  <button onClick={cancelAdd} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                </div>
              ) : (
                <button onClick={() => { setAddingStage(true); setStageError(''); }} style={{
                  display: 'flex', alignItems: 'center', gap: 7, padding: '9px 14px',
                  background: 'transparent', border: '1px dashed var(--border)',
                  borderRadius: 10, color: 'var(--text-muted)', fontSize: 13, cursor: 'pointer',
                  fontFamily: 'var(--font-main)', fontWeight: 500, width: '100%',
                  transition: 'border-color 0.15s, color 0.15s',
                }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--teal)'; e.currentTarget.style.color = 'var(--teal)'; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text-muted)'; }}
                >
                  <Plus size={14} /> Add Stage
                </button>
              )}
            </div>
          )}
        </Card>

        <Card title="Lead Categories">
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
            Tag what a lead is actually about — e.g. separate ad campaigns like "Stone" and "Thyroid" feeding the same pipeline — so your team knows what to call about. Only you can create or assign these; employees just see the tag.
          </p>

          {categoryError && <ErrorBox msg={categoryError} />}

          {categoriesLoading ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '12px 0' }}>Loading categories…</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {categories.map(c => {
                const isEditing = editingCategory?.id === c.id;
                return (
                  <div key={c.id} style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    background: 'var(--bg-surface)', border: '1px solid var(--border)',
                    borderRadius: 10, padding: '10px 14px',
                  }}>
                    <div style={{
                      width: 14, height: 14, borderRadius: '50%',
                      background: isEditing ? editingCategory.color : c.color,
                      flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)',
                    }} />

                    {isEditing ? (
                      <>
                        <input
                          value={editingCategory.name}
                          onChange={e => setEditingCategory(ec => ({ ...ec, name: e.target.value }))}
                          onKeyDown={e => { if (e.key === 'Enter') saveEditCategory(); if (e.key === 'Escape') cancelEditCategory(); }}
                          autoFocus
                          style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                        />
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          {COLOR_PALETTE.map(cl => (
                            <button key={cl} onClick={() => setEditingCategory(ec => ({ ...ec, color: cl }))} title={cl} style={{
                              width: 18, height: 18, borderRadius: '50%', background: cl, border: 'none', cursor: 'pointer',
                              outline: editingCategory.color === cl ? `2px solid ${cl}` : 'none', outlineOffset: 2, flexShrink: 0,
                            }} />
                          ))}
                        </div>
                        <button onClick={saveEditCategory} disabled={categorySaving} title="Save" style={iconBtn('var(--success)')}><Check size={14} /></button>
                        <button onClick={cancelEditCategory} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                      </>
                    ) : (
                      <>
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-main)', color: 'var(--text-primary)' }}>
                          {c.name}
                        </span>
                        <span style={{
                          fontSize: 10, color: c.color, background: c.color + '22',
                          borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)',
                        }}>Category</span>
                        <button onClick={() => startEditCategory(c)} title="Edit" style={iconBtn('var(--teal)')}><Pencil size={13} /></button>
                        <button onClick={() => deleteCategory(c)} title="Delete" style={iconBtn('var(--danger)')}><Trash2 size={13} /></button>
                      </>
                    )}
                  </div>
                );
              })}

              {addingCategory ? (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  background: 'var(--bg-surface)', border: '1px solid var(--teal)',
                  borderRadius: 10, padding: '10px 14px',
                }}>
                  <Plus size={14} style={{ color: 'var(--teal)', flexShrink: 0 }} />
                  <div style={{ width: 14, height: 14, borderRadius: '50%', background: newCategory.color, flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)' }} />
                  <input
                    value={newCategory.name}
                    onChange={e => setNewCategory(nc => ({ ...nc, name: e.target.value }))}
                    onKeyDown={e => { if (e.key === 'Enter') saveNewCategory(); if (e.key === 'Escape') cancelAddCategory(); }}
                    placeholder="Category name…"
                    autoFocus
                    style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                  />
                  <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                    {COLOR_PALETTE.map(cl => (
                      <button key={cl} onClick={() => setNewCategory(nc => ({ ...nc, color: cl }))} title={cl} style={{
                        width: 18, height: 18, borderRadius: '50%', background: cl, border: 'none', cursor: 'pointer',
                        outline: newCategory.color === cl ? `2px solid ${cl}` : 'none', outlineOffset: 2, flexShrink: 0,
                      }} />
                    ))}
                  </div>
                  <button onClick={saveNewCategory} disabled={categorySaving} title="Add" style={iconBtn('var(--success)')}><Check size={14} /></button>
                  <button onClick={cancelAddCategory} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                </div>
              ) : (
                <button onClick={() => { setAddingCategory(true); setCategoryError(''); }} style={{
                  display: 'flex', alignItems: 'center', gap: 7, padding: '9px 14px',
                  background: 'transparent', border: '1px dashed var(--border)',
                  borderRadius: 10, color: 'var(--text-muted)', fontSize: 13, cursor: 'pointer',
                  fontFamily: 'var(--font-main)', fontWeight: 500, width: '100%',
                  transition: 'border-color 0.15s, color 0.15s',
                }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--teal)'; e.currentTarget.style.color = 'var(--teal)'; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text-muted)'; }}
                >
                  <Plus size={14} /> Add Category
                </button>
              )}
            </div>
          )}
        </Card>

        <Card title="Order Stages">
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
            Customise the stages an order moves through after fulfillment (e.g. Processing, Shipped, Delivered).
            These show on each order and can be changed from the customer page or the order&apos;s edit form.
            Click a stage to mark it 📦 <strong>Deduct stock</strong> (stock only draws down once an order reaches
            it — handy if orders sometimes get placed on hold before they&apos;re confirmed) or ↩ <strong>Restore
            stock</strong> (gives it back if an order later moves to Hold/Cancelled after being confirmed). Leave
            every stage unmarked to keep deducting stock immediately when an order is created (the default). You can
            also mark one stage ⭐ as where new orders start out, mark any stage ✕ <strong>Exclude from dues</strong>
            (e.g. Cancelled, Returned) so orders sitting there stop counting toward pending dues totals, mark
            any stage 📬 <strong>Delivered</strong> so orders that reach it show up in the Customers page's Sales
            Report download, and mark any stage 🧾 <strong>Generate Invoice</strong> so an order's invoice can only
            be downloaded once it reaches that stage (e.g. Shipped) — leave a stage unmarked to block invoices
            while an order is still there.
          </p>

          {orderStageError && <ErrorBox msg={orderStageError} />}

          {orderStagesLoading ? (
            <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '12px 0' }}>Loading stages…</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {orderStages.map(s => {
                const isEditing = editingOrderStage?.id === s.id;
                return (
                  <div key={s.id} style={{
                    display: 'flex', flexDirection: 'column', gap: 8,
                    background: 'var(--bg-surface)', border: '1px solid var(--border)',
                    borderRadius: 10, padding: '10px 14px',
                  }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <GripVertical size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                    <div style={{
                      width: 14, height: 14, borderRadius: '50%',
                      background: isEditing ? editingOrderStage.color : s.color,
                      flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)',
                    }} />

                    {isEditing ? (
                      <>
                        <input
                          value={editingOrderStage.name}
                          onChange={e => setEditingOrderStage(es => ({ ...es, name: e.target.value }))}
                          onKeyDown={e => { if (e.key === 'Enter') saveEditOrderStage(); if (e.key === 'Escape') cancelEditOrderStage(); }}
                          autoFocus
                          style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                        />
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          {COLOR_PALETTE.map(c => (
                            <button key={c} onClick={() => setEditingOrderStage(es => ({ ...es, color: c }))} title={c} style={{
                              width: 18, height: 18, borderRadius: '50%', background: c, border: 'none', cursor: 'pointer',
                              outline: editingOrderStage.color === c ? `2px solid ${c}` : 'none', outlineOffset: 2, flexShrink: 0,
                            }} />
                          ))}
                        </div>
                        <button onClick={saveEditOrderStage} disabled={orderStageSaving} title="Save" style={iconBtn('var(--success)')}><Check size={14} /></button>
                        <button onClick={cancelEditOrderStage} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                      </>
                    ) : (
                      <>
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-main)', color: 'var(--text-primary)' }}>
                          {s.name}
                        </span>
                        {s.is_default && (
                          <span style={{
                            fontSize: 10, color: 'var(--warn)', background: 'var(--warn-dim)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>⭐ Default</span>
                        )}
                        {s.stock_action === 'deduct' && (
                          <span style={{
                            fontSize: 10, color: 'var(--teal-light)', background: 'var(--teal-dim)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>📦 Deducts stock</span>
                        )}
                        {s.stock_action === 'restore' && (
                          <span style={{
                            fontSize: 10, color: 'var(--success)', background: 'rgba(82,184,138,0.12)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>↩ Restores stock</span>
                        )}
                        {s.excludes_dues && (
                          <span style={{
                            fontSize: 10, color: 'var(--danger)', background: 'rgba(220,90,90,0.12)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>✕ Excluded from dues</span>
                        )}
                        {s.is_delivered && (
                          <span style={{
                            fontSize: 10, color: 'var(--success)', background: 'rgba(82,184,138,0.12)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>📬 Delivered</span>
                        )}
                        {s.enables_invoice && (
                          <span style={{
                            fontSize: 10, color: 'var(--teal-light)', background: 'var(--teal-dim)',
                            borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}>🧾 Generates invoice</span>
                        )}
                        <span style={{
                          fontSize: 10, color: s.color, background: s.color + '22',
                          borderRadius: 10, padding: '2px 8px', fontWeight: 700, fontFamily: 'var(--font-main)',
                        }}>Stage</span>
                        <button onClick={() => startEditOrderStage(s)} title="Edit" style={iconBtn('var(--teal)')}><Pencil size={13} /></button>
                        <button onClick={() => deleteOrderStage(s)} title="Delete" style={iconBtn('var(--danger)')}><Trash2 size={13} /></button>
                      </>
                    )}
                  </div>

                  {isEditing && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 24, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 4 }}>On this stage:</span>
                      {[
                        { key: 'none', label: 'No stock change' },
                        { key: 'deduct', label: '📦 Deduct stock' },
                        { key: 'restore', label: '↩ Restore stock' },
                      ].map(opt => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setEditingOrderStage(es => ({ ...es, stock_action: opt.key }))}
                          style={{
                            padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                            border: `1px solid ${editingOrderStage.stock_action === opt.key ? 'var(--teal)' : 'var(--border)'}`,
                            background: editingOrderStage.stock_action === opt.key ? 'var(--teal-dim)' : 'transparent',
                            color: editingOrderStage.stock_action === opt.key ? 'var(--teal-light)' : 'var(--text-muted)',
                            fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                      <span style={{ width: 1, height: 16, background: 'var(--border)', margin: '0 4px' }} />
                      <button
                        type="button"
                        onClick={() => setEditingOrderStage(es => ({ ...es, is_default: !es.is_default }))}
                        title="Where a freshly fulfilled order starts out"
                        style={{
                          padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                          border: `1px solid ${editingOrderStage.is_default ? 'var(--warn)' : 'var(--border)'}`,
                          background: editingOrderStage.is_default ? 'var(--warn-dim)' : 'transparent',
                          color: editingOrderStage.is_default ? 'var(--warn)' : 'var(--text-muted)',
                          fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                        }}
                      >
                        ⭐ {editingOrderStage.is_default ? 'Default for new orders' : 'Set as default'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingOrderStage(es => ({ ...es, excludes_dues: !es.excludes_dues }))}
                        title="Orders sitting on this stage (e.g. Cancelled, Returned) stop counting toward pending dues"
                        style={{
                          padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                          border: `1px solid ${editingOrderStage.excludes_dues ? 'var(--danger)' : 'var(--border)'}`,
                          background: editingOrderStage.excludes_dues ? 'rgba(220,90,90,0.12)' : 'transparent',
                          color: editingOrderStage.excludes_dues ? 'var(--danger)' : 'var(--text-muted)',
                          fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                        }}
                      >
                        ✕ {editingOrderStage.excludes_dues ? 'Excluded from dues' : 'Exclude from dues'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingOrderStage(es => ({ ...es, is_delivered: !es.is_delivered }))}
                        title="Orders that reach this stage show up in the Sales Report"
                        style={{
                          padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                          border: `1px solid ${editingOrderStage.is_delivered ? 'var(--success)' : 'var(--border)'}`,
                          background: editingOrderStage.is_delivered ? 'rgba(82,184,138,0.12)' : 'transparent',
                          color: editingOrderStage.is_delivered ? 'var(--success)' : 'var(--text-muted)',
                          fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                        }}
                      >
                        📬 {editingOrderStage.is_delivered ? 'Counts as Delivered' : 'Mark as Delivered'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingOrderStage(es => ({ ...es, enables_invoice: !es.enables_invoice }))}
                        title="Orders can only have their invoice downloaded while on a stage marked this way"
                        style={{
                          padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                          border: `1px solid ${editingOrderStage.enables_invoice ? 'var(--teal)' : 'var(--border)'}`,
                          background: editingOrderStage.enables_invoice ? 'var(--teal-dim)' : 'transparent',
                          color: editingOrderStage.enables_invoice ? 'var(--teal-light)' : 'var(--text-muted)',
                          fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                        }}
                      >
                        🧾 {editingOrderStage.enables_invoice ? 'Generates invoice' : 'Enable invoice generation'}
                      </button>
                    </div>
                  )}
                  </div>
                );
              })}

              {addingOrderStage ? (
                <div style={{
                  display: 'flex', flexDirection: 'column', gap: 8,
                  background: 'var(--bg-surface)', border: '1px solid var(--teal)',
                  borderRadius: 10, padding: '10px 14px',
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Plus size={14} style={{ color: 'var(--teal)', flexShrink: 0 }} />
                    <div style={{ width: 14, height: 14, borderRadius: '50%', background: newOrderStage.color, flexShrink: 0, border: '2px solid rgba(255,255,255,0.15)' }} />
                    <input
                      value={newOrderStage.name}
                      onChange={e => setNewOrderStage(ns => ({ ...ns, name: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter') saveNewOrderStage(); if (e.key === 'Escape') cancelAddOrderStage(); }}
                      placeholder="Stage name…"
                      autoFocus
                      style={{ ...inp, flex: 1, padding: '5px 9px', fontSize: 13 }}
                    />
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                      {COLOR_PALETTE.map(c => (
                        <button key={c} onClick={() => setNewOrderStage(ns => ({ ...ns, color: c }))} title={c} style={{
                          width: 18, height: 18, borderRadius: '50%', background: c, border: 'none', cursor: 'pointer',
                          outline: newOrderStage.color === c ? `2px solid ${c}` : 'none', outlineOffset: 2, flexShrink: 0,
                        }} />
                      ))}
                    </div>
                    <button onClick={saveNewOrderStage} disabled={orderStageSaving} title="Add" style={iconBtn('var(--success)')}><Check size={14} /></button>
                    <button onClick={cancelAddOrderStage} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={14} /></button>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 24, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 4 }}>On this stage:</span>
                    {[
                      { key: 'none', label: 'No stock change' },
                      { key: 'deduct', label: '📦 Deduct stock' },
                      { key: 'restore', label: '↩ Restore stock' },
                    ].map(opt => (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setNewOrderStage(ns => ({ ...ns, stock_action: opt.key }))}
                        style={{
                          padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                          border: `1px solid ${newOrderStage.stock_action === opt.key ? 'var(--teal)' : 'var(--border)'}`,
                          background: newOrderStage.stock_action === opt.key ? 'var(--teal-dim)' : 'transparent',
                          color: newOrderStage.stock_action === opt.key ? 'var(--teal-light)' : 'var(--text-muted)',
                          fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <span style={{ width: 1, height: 16, background: 'var(--border)', margin: '0 4px' }} />
                    <button
                      type="button"
                      onClick={() => setNewOrderStage(ns => ({ ...ns, is_default: !ns.is_default }))}
                      title="Where a freshly fulfilled order starts out"
                      style={{
                        padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                        border: `1px solid ${newOrderStage.is_default ? 'var(--warn)' : 'var(--border)'}`,
                        background: newOrderStage.is_default ? 'var(--warn-dim)' : 'transparent',
                        color: newOrderStage.is_default ? 'var(--warn)' : 'var(--text-muted)',
                        fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                      }}
                    >
                      ⭐ {newOrderStage.is_default ? 'Default for new orders' : 'Set as default'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewOrderStage(ns => ({ ...ns, excludes_dues: !ns.excludes_dues }))}
                      title="Orders sitting on this stage (e.g. Cancelled, Returned) stop counting toward pending dues"
                      style={{
                        padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                        border: `1px solid ${newOrderStage.excludes_dues ? 'var(--danger)' : 'var(--border)'}`,
                        background: newOrderStage.excludes_dues ? 'rgba(220,90,90,0.12)' : 'transparent',
                        color: newOrderStage.excludes_dues ? 'var(--danger)' : 'var(--text-muted)',
                        fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                      }}
                    >
                      ✕ {newOrderStage.excludes_dues ? 'Excluded from dues' : 'Exclude from dues'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewOrderStage(ns => ({ ...ns, is_delivered: !ns.is_delivered }))}
                      title="Orders that reach this stage show up in the Sales Report"
                      style={{
                        padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                        border: `1px solid ${newOrderStage.is_delivered ? 'var(--success)' : 'var(--border)'}`,
                        background: newOrderStage.is_delivered ? 'rgba(82,184,138,0.12)' : 'transparent',
                        color: newOrderStage.is_delivered ? 'var(--success)' : 'var(--text-muted)',
                        fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                      }}
                    >
                      📬 {newOrderStage.is_delivered ? 'Counts as Delivered' : 'Mark as Delivered'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewOrderStage(ns => ({ ...ns, enables_invoice: !ns.enables_invoice }))}
                      title="Orders can only have their invoice downloaded while on a stage marked this way"
                      style={{
                        padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
                        border: `1px solid ${newOrderStage.enables_invoice ? 'var(--teal)' : 'var(--border)'}`,
                        background: newOrderStage.enables_invoice ? 'var(--teal-dim)' : 'transparent',
                        color: newOrderStage.enables_invoice ? 'var(--teal-light)' : 'var(--text-muted)',
                        fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-main)', whiteSpace: 'nowrap',
                      }}
                    >
                      🧾 {newOrderStage.enables_invoice ? 'Generates invoice' : 'Enable invoice generation'}
                    </button>
                  </div>
                </div>
              ) : (
                <button onClick={() => { setAddingOrderStage(true); setOrderStageError(''); }} style={{
                  display: 'flex', alignItems: 'center', gap: 7, padding: '9px 14px',
                  background: 'transparent', border: '1px dashed var(--border)',
                  borderRadius: 10, color: 'var(--text-muted)', fontSize: 13, cursor: 'pointer',
                  fontFamily: 'var(--font-main)', fontWeight: 500, width: '100%',
                  transition: 'border-color 0.15s, color 0.15s',
                }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--teal)'; e.currentTarget.style.color = 'var(--teal)'; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text-muted)'; }}
                >
                  <Plus size={14} /> Add Order Stage
                </button>
              )}
            </div>
          )}
        </Card>

        <Card title="Order Fulfillment">
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
            When a lead reaches this stage, an &quot;Fulfill Order&quot; button appears on it in the Leads table —
            clicking it opens a form to record delivery details, items given, and (optionally) a courier tracking number.
          </p>
          <label style={lbl}>Trigger Stage</label>
          <select
            value={settings.order_fulfillment_stage || ''}
            onChange={e => setSettings(s => ({ ...s, order_fulfillment_stage: e.target.value }))}
            style={inp}
          >
            <option value="">— Disabled —</option>
            {stages.map(s => (
              <option key={s.id} value={s.name}>{s.name}</option>
            ))}
          </select>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
            <SaveBtn saving={saving} saved={saved} onClick={save} />
          </div>
        </Card>
        </>
      )}

      {/* ── TAB: Currency ────────────────────────────────────────── */}
      {activeTab === 'currency' && (
        <div>
          <Card title="Currency">
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
              Select the currency used across the app — fees, payments, and all monetary values will display in this currency.
            </p>

            <div style={{
              marginBottom: 16, padding: '12px 16px',
              background: 'rgba(0,134,138,0.08)', border: '1px solid rgba(0,134,138,0.25)',
              borderRadius: 10, display: 'flex', alignItems: 'center', gap: 12,
            }}>
              <span style={{ fontSize: 24 }}>{settings.currency_symbol}</span>
              <div>
                <div style={{ fontFamily: 'var(--font-main)', fontWeight: 700, color: 'var(--teal-light)', fontSize: 14 }}>
                  {currencies.find(c => c.code === settings.currency)?.name || settings.currency}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 1 }}>
                  Symbol: {settings.currency_symbol} &nbsp;•&nbsp; Code: {settings.currency}
                </div>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 }}>
              {currencies.map(cur => {
                const selected = cur.code === settings.currency;
                return (
                  <button key={cur.code} onClick={() => setSettings(s => ({ ...s, currency: cur.code, currency_symbol: cur.symbol }))} style={{
                    padding: '12px 16px', borderRadius: 10, cursor: 'pointer', textAlign: 'left',
                    border: `2px solid ${selected ? 'var(--teal)' : 'var(--border)'}`,
                    background: selected ? 'var(--teal-dim)' : 'var(--bg-surface)',
                    transition: 'all 0.15s',
                  }}
                    onMouseEnter={e => { if (!selected) e.currentTarget.style.borderColor = 'var(--border-strong)'; }}
                    onMouseLeave={e => { if (!selected) e.currentTarget.style.borderColor = 'var(--border)'; }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div>
                        <div style={{ fontFamily: 'var(--font-main)', fontWeight: 700, fontSize: 16, color: selected ? 'var(--teal-light)' : 'var(--text-primary)', marginBottom: 2 }}>
                          {cur.symbol} {cur.code}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{cur.name}</div>
                      </div>
                      {selected && (
                        <div style={{ width: 20, height: 20, borderRadius: '50%', background: 'var(--teal)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </Card>

          <Card title="Invoice Numbering">
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
              Controls the invoice number shown when a shipped order's invoice is generated (Customers → a shipped order → Download Invoice). Changing the starting number resets the counter — do this before you've issued invoices you want to keep, not after.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 6 }}>
              <div>
                <label style={lbl}>Sequence Starting Number</label>
                <input
                  type="number"
                  min="0"
                  value={settings.invoice_seq_start}
                  onChange={e => setSettings(s => ({ ...s, invoice_seq_start: e.target.value === '' ? '' : parseInt(e.target.value) || 0 }))}
                  placeholder="0"
                  style={inp}
                />
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>Leave empty to start from 0.</div>
              </div>
              <div>
                <label style={lbl}>Invoice Sequence Pattern</label>
                <input
                  value={settings.invoice_seq_pattern}
                  onChange={e => setSettings(s => ({ ...s, invoice_seq_pattern: e.target.value }))}
                  placeholder="INV-{seq}"
                  style={inp}
                />
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
                  Available tags: <code>{'{seq}'}</code> <code>{'{dd}'}</code> <code>{'{mm}'}</code> <code>{'{yyyy}'}</code> <code>{'{yy}'}</code>
                </div>
              </div>
            </div>

            <div style={{
              marginTop: 14, padding: '14px 16px',
              background: 'var(--bg-surface)', border: '1px solid var(--border)',
              borderRadius: 10,
            }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: 8 }}>
                Pattern Result
              </div>
              <div style={{ fontFamily: 'var(--font-main)', fontWeight: 700, fontSize: 20, color: 'var(--teal-light)', marginBottom: 10 }}>
                {formatInvoicePreview(settings.invoice_seq_pattern, settings.invoice_seq_start || 0)}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Next invoices will look like:</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {[0, 1, 2].map(offset => (
                  <span key={offset} style={{ fontSize: 13, color: 'var(--text-secondary)', fontFamily: 'var(--font-main)' }}>
                    {formatInvoicePreview(settings.invoice_seq_pattern, (settings.invoice_seq_start || 0) + offset)}
                  </span>
                ))}
              </div>
            </div>
          </Card>

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <SaveBtn saving={saving} saved={saved} onClick={save} />
          </div>
        </div>
      )}

      {/* ── TAB: Team & Billing ──────────────────────────────────── */}
      {activeTab === 'billing' && (
        <div>
          {!isOwnerUser(user) ? (
            <Card title="Team & Billing">
              <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Only the account owner can manage team seats and billing. Ask your admin if you need more seats.
              </p>
            </Card>
          ) : !sub ? (
            <Card title="Team & Billing">
              <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Loading...</p>
            </Card>
          ) : (
            <>
            <Card title={`Base Plan — ${sub.plan_name}${sub.is_free ? '' : ` (₹${Number(sub.billing_cycle === 'yearly' ? sub.price_yearly : sub.price_monthly).toLocaleString('en-IN')}/${sub.billing_cycle === 'yearly' ? 'yr' : 'mo'})`}`}>
              {sub.status === 'past_due' ? (
                <>
                  <p style={{ fontSize: 13, color: 'var(--danger)', fontWeight: 700, marginBottom: 6 }}>
                    ⚠ Your last payment failed
                  </p>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
                    You're in a grace period — update your payment method now to keep access and avoid losing your plan.
                  </p>
                  <button
                    onClick={enableAutoRenew}
                    disabled={enablingAutoRenew}
                    style={{
                      padding: '10px 22px', borderRadius: 8, border: 'none',
                      background: enablingAutoRenew ? 'var(--bg-hover)' : 'var(--danger)',
                      color: '#fff', fontFamily: 'var(--font-main)', fontWeight: 600, fontSize: 13,
                      cursor: enablingAutoRenew ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {enablingAutoRenew ? 'Processing…' : 'Update Payment Method'}
                  </button>
                </>
              ) : sub.razorpay_subscription_id && !sub.cancel_at_period_end ? (
                <>
                  <p style={{ fontSize: 13, color: 'var(--success)', fontWeight: 600, marginBottom: 6 }}>
                    ✓ Auto-renewal is on{sub.card_last4 ? ` — card ending ${sub.card_last4}` : ''}
                  </p>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
                    Your plan renews automatically on {sub.ends_at ? new Date(sub.ends_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}. No action needed.
                  </p>
                  <button
                    onClick={cancelAutoRenew}
                    disabled={cancellingAutoRenew}
                    style={{
                      padding: '9px 18px', borderRadius: 8, border: '1px solid var(--danger)',
                      background: 'transparent', color: 'var(--danger)', fontFamily: 'var(--font-main)',
                      fontWeight: 600, fontSize: 12.5, cursor: cancellingAutoRenew ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {cancellingAutoRenew ? 'Cancelling…' : 'Cancel auto-renewal'}
                  </button>
                </>
              ) : sub.cancel_at_period_end ? (
                <p style={{ fontSize: 13, color: 'var(--warn)', fontWeight: 600 }}>
                  Auto-renewal cancelled — you keep full access until {sub.ends_at ? new Date(sub.ends_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'your period ends'}.
                </p>
              ) : (
                <>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
                    No card on file yet — you're currently renewing manually. Add a card so your plan renews automatically without you having to come back here.
                  </p>
                  <button
                    onClick={enableAutoRenew}
                    disabled={enablingAutoRenew}
                    style={{
                      padding: '10px 22px', borderRadius: 8, border: 'none',
                      background: enablingAutoRenew ? 'var(--bg-hover)' : 'var(--teal)',
                      color: '#fff', fontFamily: 'var(--font-main)', fontWeight: 600, fontSize: 13,
                      cursor: enablingAutoRenew ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {enablingAutoRenew ? 'Processing…' : 'Set up auto-renewal'}
                  </button>
                </>
              )}
              {addonMsg && (
                <div style={{ marginTop: 12, fontSize: 12.5, color: 'var(--success)', fontWeight: 600 }}>{addonMsg}</div>
              )}
              <button
                onClick={() => router.push('/plans')}
                style={{
                  marginTop: 14, padding: '9px 18px', borderRadius: 8,
                  background: 'transparent', border: '1px solid var(--border)',
                  color: 'var(--teal-light)', fontFamily: 'var(--font-main)',
                  fontWeight: 600, fontSize: 12.5, cursor: 'pointer',
                }}
              >
                View / Change Plan →
              </button>
            </Card>
            <Card title="Team Seats">
              {(() => {
                const base = sub.max_employees;
                const limit = sub.effective_employee_limit ?? base;
                const unlimited = limit === -1;
                const atLimit = !unlimited && employeeCount >= limit;
                const bundlesList = sub.active_addon_bundles || [];
                const now = Date.now();
                const soonMs = 3 * 86400000; // 3 days, matching the base-plan reminder window
                return (
                  <>
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
                      Your <strong>{sub.plan_name}</strong> plan includes {base === -1 ? 'unlimited' : base} employee seats.
                      {!unlimited && (sub.purchased_seats > 0 || sub.superadmin_seat_override > 0) && (
                        <>
                          {' '}
                          {sub.purchased_seats > 0 && <>+{sub.purchased_seats} from purchased add-ons</>}
                          {sub.purchased_seats > 0 && sub.superadmin_seat_override > 0 && ', '}
                          {sub.superadmin_seat_override > 0 && <>+{sub.superadmin_seat_override} granted by Super Admin</>}.
                        </>
                      )}
                    </p>

                    <div style={{
                      marginBottom: 20, padding: '12px 16px',
                      background: atLimit ? 'rgba(224,160,80,0.1)' : 'rgba(0,134,138,0.08)',
                      border: `1px solid ${atLimit ? 'rgba(224,160,80,0.3)' : 'rgba(0,134,138,0.25)'}`,
                      borderRadius: 10,
                    }}>
                      <div style={{ fontFamily: 'var(--font-main)', fontWeight: 700, fontSize: 18, color: atLimit ? 'var(--warn)' : 'var(--teal-light)' }}>
                        {employeeCount} / {unlimited ? '∞' : limit} seats used
                      </div>
                      {atLimit && (
                        <div style={{ fontSize: 12, color: 'var(--warn)', marginTop: 4 }}>
                          You're at your limit — buy more seats below, renew an expiring bundle, or deactivate someone to free a seat.
                          {employeeCount > limit && ' Everyone already active keeps working — nobody is deactivated automatically.'}
                        </div>
                      )}
                    </div>

                    {!unlimited && bundlesList.length > 0 && (
                      <div style={{ marginBottom: 20 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 4, fontFamily: 'var(--font-main)' }}>
                          Active Seat Bundles
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 10, lineHeight: 1.5 }}>
                          Seat bundles are one-time purchases and don't auto-renew — renew manually before a bundle expires to keep those extra seats.
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {bundlesList.map((b) => {
                            const expiresAt = new Date(b.expires_at);
                            const soon = expiresAt.getTime() - now <= soonMs;
                            const daysLeft = Math.ceil((expiresAt.getTime() - now) / 86400000);
                            return (
                              <div key={b.id} style={{
                                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                                padding: '10px 12px', borderRadius: 8,
                                background: soon ? 'rgba(230,168,23,0.08)' : 'var(--bg-input)',
                                border: `1px solid ${soon ? 'rgba(230,168,23,0.3)' : 'var(--border)'}`,
                              }}>
                                <div>
                                  <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>+{b.seats_added} seats</div>
                                  <div style={{ fontSize: 11, color: soon ? 'var(--warn)' : 'var(--text-muted)', marginTop: 2 }}>
                                    {soon
                                      ? `Expires in ${daysLeft <= 0 ? 'less than a day' : `${daysLeft} day${daysLeft !== 1 ? 's' : ''}`} (${expiresAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })})`
                                      : `Valid until ${expiresAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`}
                                  </div>
                                </div>
                                {soon && (
                                  <button
                                    onClick={() => buyAddon(b.bundles)}
                                    disabled={buyingAddon}
                                    style={{
                                      padding: '6px 14px', borderRadius: 7, border: '1px solid var(--warn)',
                                      background: 'transparent', color: 'var(--warn)', fontFamily: 'var(--font-main)',
                                      fontWeight: 600, fontSize: 11.5, cursor: buyingAddon ? 'not-allowed' : 'pointer',
                                    }}
                                  >
                                    Renew
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {!unlimited && (
                      <>
                        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 10, fontFamily: 'var(--font-main)' }}>
                          Buy More Seats
                        </div>
                        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 14 }}>
                          Each bundle adds 5 employee seats for ₹{addonPrice}/bundle, valid for 30 days — renew it
                          before it expires to keep those seats.
                        </p>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
                          <label style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Bundles:</label>
                          <input
                            type="number" min="1" value={bundles}
                            onChange={e => setBundles(Math.max(1, parseInt(e.target.value) || 1))}
                            style={{ ...inp, width: 70 }}
                          />
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            = +{bundles * 5} seats for ₹{(bundles * addonPrice).toLocaleString('en-IN')}
                          </span>
                        </div>
                        <button
                          onClick={() => buyAddon()}
                          disabled={buyingAddon}
                          style={{
                            padding: '10px 22px', borderRadius: 8, border: 'none',
                            background: buyingAddon ? 'var(--bg-hover)' : 'var(--teal)',
                            color: '#fff', fontFamily: 'var(--font-main)', fontWeight: 600, fontSize: 13,
                            cursor: buyingAddon ? 'not-allowed' : 'pointer',
                          }}
                        >
                          {buyingAddon ? 'Processing...' : `Pay ₹${(bundles * addonPrice).toLocaleString('en-IN')} — Add ${bundles * 5} Seats`}
                        </button>
                        {addonMsg && (
                          <div style={{ marginTop: 12, fontSize: 12.5, color: 'var(--success)', fontWeight: 600 }}>{addonMsg}</div>
                        )}
                      </>
                    )}

                    <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border)', fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Prefer not to pay online? Contact Super Admin (
                      <a href="mailto:zalgoinfotec@gmail.com" style={{ color: 'var(--teal)' }}>zalgoinfotec@gmail.com</a>
                      ) to have extra seats granted to your account directly.
                    </div>
                  </>
                );
              })()}
            </Card>
            </>
          )}
        </div>
      )}

      {/* ── TAB: Security ────────────────────────────────────────── */}
      {activeTab === 'security' && (
        <Card title="Change Password">
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
            Enter your current password, then set a new one (minimum 6 characters).
          </p>

          {pwError && <ErrorBox msg={pwError} />}
          {pwSuccess && (
            <div style={{
              background: 'rgba(31,138,92,0.12)', border: '1px solid var(--success)',
              borderRadius: 8, padding: '9px 13px', marginBottom: 14,
              color: 'var(--success)', fontSize: 12, fontWeight: 600,
            }}>
              Password changed successfully!
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label style={lbl}>Current Password</label>
              <input type="password" value={pwForm.old_password}
                onChange={e => setPwForm(f => ({ ...f, old_password: e.target.value }))}
                placeholder="Enter current password" style={inp} />
            </div>
            <div>
              <label style={lbl}>New Password</label>
              <input type="password" value={pwForm.new_password}
                onChange={e => setPwForm(f => ({ ...f, new_password: e.target.value }))}
                placeholder="Enter new password" style={inp} />
            </div>
            <div>
              <label style={lbl}>Confirm New Password</label>
              <input type="password" value={pwForm.confirm_password}
                onChange={e => setPwForm(f => ({ ...f, confirm_password: e.target.value }))}
                placeholder="Re-enter new password" style={inp} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button onClick={changePassword} disabled={pwSaving} style={{
                padding: '9px 24px', borderRadius: 9, border: 'none',
                cursor: pwSaving ? 'not-allowed' : 'pointer',
                background: pwSaving ? 'var(--bg-hover)' : 'var(--teal)',
                color: '#fff', fontFamily: 'var(--font-main)', fontWeight: 600, fontSize: 13,
                transition: 'background 0.2s',
              }}>
                {pwSaving ? 'Changing...' : 'Change Password'}
              </button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}

function Card({ title, children }) {
  return (
    <div style={{
      background: 'var(--bg-card)', border: '1px solid var(--border)',
      borderRadius: 12, padding: '22px 24px', marginBottom: 20,
    }}>
      <h2 style={{ fontFamily: 'var(--font-main)', fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 18 }}>
        {title}
      </h2>
      {children}
    </div>
  );
}

function InfoBox({ label, value }) {
  return (
    <div style={{ background: 'var(--bg-surface)', borderRadius: 8, padding: '12px 16px' }}>
      <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 4, fontFamily: 'var(--font-main)' }}>{label}</div>
      <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>{value}</div>
    </div>
  );
}

function ErrorBox({ msg }) {
  return (
    <div style={{ background: 'var(--danger-dim)', border: '1px solid var(--danger)', borderRadius: 8, padding: '9px 13px', marginBottom: 12, color: 'var(--danger)', fontSize: 12 }}>
      {msg}
    </div>
  );
}

function SaveBtn({ saving, saved, onClick }) {
  return (
    <button onClick={onClick} disabled={saving} style={{
      padding: '10px 28px', borderRadius: 9, border: 'none',
      background: saved ? 'var(--success)' : saving ? 'var(--bg-hover)' : 'var(--teal)',
      color: '#fff', fontFamily: 'var(--font-main)', fontWeight: 600, fontSize: 14,
      cursor: saving ? 'not-allowed' : 'pointer',
      transition: 'background 0.2s', display: 'flex', alignItems: 'center', gap: 8,
    }}>
      {saved ? (
        <><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12" /></svg> Saved!</>
      ) : saving ? 'Saving...' : 'Save Settings'}
    </button>
  );
}

const lbl = {
  display: 'block', fontSize: 10, color: 'var(--text-secondary)', marginBottom: 6,
  fontWeight: 500, letterSpacing: '0.05em', textTransform: 'uppercase', fontFamily: 'var(--font-main)',
};
const inp = {
  width: '100%', padding: '10px 12px', background: 'var(--bg-input)',
  border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text-primary)',
  fontSize: 13, outline: 'none', boxSizing: 'border-box',
};
const iconBtn = (color) => ({
  background: 'none', border: 'none', cursor: 'pointer',
  color, padding: '4px', borderRadius: 6,
  display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
});
