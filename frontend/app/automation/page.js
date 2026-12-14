"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import api from "../../lib/api";
import { parsePlanFeatures, makeHasPlanFeature } from "../../lib/plan-features";
import { WhatsAppGlyph, GoogleAdsGlyph, MetaGlyph } from "../../components/BrandIcons";
import WhatsAppEmbeddedSignup from "../../components/WhatsAppEmbeddedSignup";
import FacebookLeadAdsConnect from "../../components/FacebookLeadAdsConnect";
import { useToast } from "../../components/ToastProvider";
import { useConfirmDialog } from "../../components/ConfirmDialogProvider";

const TRIGGER_DEFS = [
  {
    id: "new_lead",
    label: "New Lead Added",
    icon: "👤",
    desc: "When a new lead is created",
    defaultTemplate:
      "Hi {name}, thank you for your interest! Our team will get back to you shortly. — {business_name}",
  },
  {
    id: "lead_converted",
    label: "Lead Converted",
    icon: "✅",
    desc: "When a lead is marked as Converted",
    defaultTemplate:
      "Welcome {name}! Thank you for choosing us — we're excited to have you as a customer.",
  },
  {
    id: "order_shipped",
    label: "Order Shipped",
    icon: "📦",
    desc: "When a courier shipment is created and a tracking ID is generated",
    defaultTemplate:
      "Hi {name}, your order has been shipped via {provider}! Track it with AWB/Tracking ID: {tracking_id}",
  },
  {
    id: "follow_up_due",
    label: "Follow-up Due Today",
    icon: "🔔",
    desc: "For leads with follow-up scheduled today",
    defaultTemplate: "Reminder: Follow up with {name} ({phone}) today.",
  },
  {
    id: "payment_due",
    label: "Payment Due",
    icon: "💰",
    desc: "When a customer's COD balance payment due date arrives",
    defaultTemplate:
      "Dear {name}, your payment of {amount} is due on {due_date}. Please make the payment. — {business_name}",
  },
  {
    id: "payment_overdue",
    label: "Payment Overdue",
    icon: "⚠️",
    desc: "When a payment is past its due date",
    defaultTemplate:
      "Dear {name}, your payment of {amount} is overdue since {due_date}. Please clear the balance at your earliest.",
  },
];
const VARS = [
  "{name}",
  "{phone}",
  "{email}",
  "{amount}",
  "{due_date}",
  "{tracking_id}",
  "{provider}",
  "{business_name}",
];

function buildAppsScript(webhookUrl) {
  return `// ── EDIT THIS SECTION ──────────────────────────────────────────────
// One entry per tab that has leads. Each tab gets its OWN column mapping,
// since different tabs (e.g. different lead forms) can use different
// column headers even in the same spreadsheet.
//
// Run the script once first (▶ Run → syncNewLeads) to see each tab's real
// headers printed in the Execution log — copy those exact header names in
// below, replacing the placeholders.
var SHEETS = {
  'Sheet1': {                 // <- exact tab name, bottom of the sheet
    name:      'Full Name',    // <- change each to that tab's real header text
    phone:     'Phone Number',
    email:     'Email',
    platform:  '',              // e.g. 'Platform' or 'Ad Source' — optional, blank = leave blank
    created_at: ''              // e.g. 'Created Time' — optional, blank = use time of sync
  }
  // , 'Another Tab Name': { name: 'full_name', phone: 'phone_number', email: 'email', platform: 'platform', created_at: 'created_time' }
};
var WEBHOOK_URL = '${webhookUrl || "PASTE_YOUR_WEBHOOK_URL_HERE"}';
// ─────────────────────────────────────────────────────────────────

function syncNewLeads() {
  Object.keys(SHEETS).forEach(function (sheetName) {
    syncOneSheet(sheetName, SHEETS[sheetName]);
  });
}

// Each tab tracks its own "how far synced" position, so tabs don't interfere
// with each other.
function syncOneSheet(sheetName, columnMap) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) {
    Logger.log('ERROR: no tab named "' + sheetName + '" — check the SHEETS keys above against your actual tab names.');
    return;
  }

  var props = PropertiesService.getScriptProperties();
  var propKey = 'lastSyncedRow__' + sheetName;
  var lastRow = parseInt(props.getProperty(propKey) || '1', 10);
  var lastCol = sheet.getLastColumn();
  var totalRows = sheet.getLastRow();
  Logger.log('Tab "' + sheetName + '": ' + totalRows + ' total rows, last synced up to row ' + lastRow + '.');

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  Logger.log('Tab "' + sheetName + '" headers: ' + JSON.stringify(headers));

  if (totalRows <= lastRow) {
    Logger.log('Tab "' + sheetName + '": nothing new since last run.');
    return;
  }

  var colIndex = {};
  headers.forEach(function (h, i) { colIndex[h] = i; });

  var rows = sheet.getRange(lastRow + 1, 1, totalRows - lastRow, lastCol).getValues();
  var highestSynced = lastRow;
  var sawFailure = false; // once true, stop advancing the pointer — a row that
  // failed (bad URL, server hiccup) must not get skipped just because a LATER
  // row in the same run happened to succeed. Everything from the failure
  // onward gets retried on the next run instead.

  var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();

  rows.forEach(function (values, i) {
    if (sawFailure) return; // leave remaining rows untouched for next run
    var rowNum = lastRow + 1 + i;
    var get = function (key) {
      var header = columnMap[key];
      if (!header) return '';
      if (!(header in colIndex)) {
        Logger.log('WARNING: "' + sheetName + '" column_map.' + key + ' = "' + header + '" not found in this tab\\'s headers — check spelling.');
        return '';
      }
      var raw = values[colIndex[header]];
      if (key === 'created_at' && raw instanceof Date) {
        return Utilities.formatDate(raw, tz, "yyyy-MM-dd'T'HH:mm:ss");
      }
      return String(raw || '').trim();
    };
    var lead = {
      name: get('name'),
      phone: get('phone'),
      email: get('email'),
      platform: get('platform'),
      created_at: get('created_at')
    };

    if (!lead.name && !lead.phone) {
      Logger.log('Tab "' + sheetName + '" row ' + rowNum + ': skipped (no name or phone found).');
      highestSynced = rowNum;
      return;
    }

    var resp = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(lead),
      muteHttpExceptions: true
    });
    Logger.log('Tab "' + sheetName + '" row ' + rowNum + ' (' + lead.name + ', ' + lead.phone + '): sent — HTTP ' + resp.getResponseCode() + ' ' + resp.getContentText());

    // Only mark this row as synced if the CRM actually accepted it, so a
    // failed request (bad URL, server down) gets retried on the next run.
    // Stop advancing past a failure entirely (see sawFailure above) — the
    // backend dedups by phone/name/email so safely re-sending already-synced
    // rows on the next run is harmless.
    if (resp.getResponseCode() < 300) {
      highestSynced = rowNum;
    } else {
      sawFailure = true;
    }
  });

  props.setProperty(propKey, String(highestSynced));
}

// Run this once (▶ Run, choose resetSync) if you want the next syncNewLeads
// run to re-scan every row in every tab from the top — handy while testing.
function resetSync() {
  var props = PropertiesService.getScriptProperties();
  Object.keys(SHEETS).forEach(function (sheetName) {
    props.deleteProperty('lastSyncedRow__' + sheetName);
  });
  Logger.log('Reset — next run will re-check all rows in all tabs.');
}`;
}

export default function AutomationPage() {
  const router = useRouter();
  const [tab, setTab] = useState("channels");
  const [creds, setCreds] = useState({
    email_enabled: false,
    email_api_key: "",
    email_from: "",
    email_from_name: "",
    sms_enabled: false,
    sms_account_sid: "",
    sms_auth_token: "",
    sms_from: "",
    whatsapp_enabled: false,
    wa_account_sid: "",
    wa_auth_token: "",
    wa_from: "",
    meta_app_id: "",
  });
  const [triggers, setTriggers] = useState({});
  const [metaAdsStatus, setMetaAdsStatus] = useState(null);
  const [deliveryProviders, setDeliveryProviders] = useState([]);
  const [deliveryConfigs, setDeliveryConfigs] = useState([]);
  const [deliveryForm, setDeliveryForm] = useState(null); // { provider, enabled, credentials } while adding/editing one panel
  const [savingDelivery, setSavingDelivery] = useState(false);
  const [loading, setLoading] = useState(true);
  const [savingChan, setSavingChan] = useState(null);
  const [registeringWa, setRegisteringWa] = useState(false);
  const [savingTrig, setSavingTrig] = useState(null);
  const [sending, setSending] = useState(false);
  const showToast = useToast();
  const confirmDialog = useConfirmDialog();
  const [manual, setManual] = useState({
    channel: "email",
    to: "",
    subject: "",
    message: "",
  });
  const [webhooks, setWebhooks] = useState(null);
  const [regenerating, setRegenerating] = useState(false);
  const [callSources, setCallSources] = useState([]);
  const [leadCategories, setLeadCategories] = useState([]);
  const [addingCallSource, setAddingCallSource] = useState(false);
  const [newCallSource, setNewCallSource] = useState({ label: "", phone_number: "", category_id: "" });
  const [editingCallSource, setEditingCallSource] = useState(null);
  const [callSourceSaving, setCallSourceSaving] = useState(false);
  const [callSourceError, setCallSourceError] = useState("");
  const [sub, setSub] = useState(null);
  const [broadcast, setBroadcast] = useState({ audience: "all", days: 30, channels: [], message: "", template_id: "", variable_mapping: [] });
  const [audienceCount, setAudienceCount] = useState(null);
  const [countingAudience, setCountingAudience] = useState(false);
  const [broadcasting, setBroadcasting] = useState(false);
  const [broadcastHistory, setBroadcastHistory] = useState([]);
  const [whatsappRate, setWhatsappRate] = useState(0.85);
  const [expandedCampaign, setExpandedCampaign] = useState(null);
  const [campaignRecipients, setCampaignRecipients] = useState([]);
  const [recipientsLoading, setRecipientsLoading] = useState(false);

  const toggleRecipients = async (campaignId) => {
    if (expandedCampaign === campaignId) {
      setExpandedCampaign(null);
      return;
    }
    setExpandedCampaign(campaignId);
    setRecipientsLoading(true);
    try {
      const { data } = await api.get(`/automation/broadcast/${campaignId}/recipients`);
      setCampaignRecipients(data);
    } catch {
      setCampaignRecipients([]);
    } finally {
      setRecipientsLoading(false);
    }
  };

  const STATUS_COLORS = {
    accepted: "var(--text-muted)",
    sent: "var(--text-muted)",
    delivered: "var(--teal)",
    read: "var(--teal)",
    failed: "var(--danger)",
  };

  // WhatsApp Templates
  const [templates, setTemplates] = useState([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);

  useEffect(() => {
    const raw = localStorage.getItem("crm_token");
    if (!raw) {
      router.push("/login");
      return;
    }
    const cachedUser = localStorage.getItem("crm_user");
    const u = cachedUser ? JSON.parse(cachedUser) : null;
    // A tenant can be on a plan with lead_sources but not automation (e.g.
    // Pro) — /automation/credentials and /automation/triggers are gated on
    // "automation" specifically, so calling them unconditionally 403s for
    // that tenant, and the global axios interceptor hard-redirects to
    // /plans?upgrade=1 on that error code before this page ever gets a
    // chance to just hide the automation-only tabs itself. Employees defer
    // to the subscription endpoint too — the plan gate is per-tenant, not
    // per-employee, so an employee under a lead_sources-only tenant would
    // hit the exact same 403/redirect if we skipped this for them.
    if (u && u.role !== "superadmin") {
      api
        .get("/auth/subscription")
        .then(({ data: s }) => {
          setSub(s);
          const feats = parsePlanFeatures(s) || [];
          load(feats.includes("automation"));
        })
        .catch(() => load(false));
    } else {
      load(true);
    }
  }, []);

  const planFeatures = parsePlanFeatures(sub);
  const cachedUser = typeof window !== "undefined" ? localStorage.getItem("crm_user") : null;
  const hasPlanFeature = makeHasPlanFeature(cachedUser ? JSON.parse(cachedUser) : null, planFeatures);

  const approvedTemplates = templates.filter((t) => t.status === "approved");

  // A Pro-tier owner (lead_sources but not automation) would otherwise land
  // on the now-hidden "Channel Setup" tab by default — bump them to
  // whichever tab their plan actually shows once we know what that is.
  useEffect(() => {
    if (!planFeatures) return;
    if (tab === "channels" && !hasPlanFeature("automation") && hasPlanFeature("lead_sources")) {
      setTab("sources");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planFeatures]);

  // Loaded lazily — only once the Broadcast tab is actually opened, since
  // it's Pro Max-only and most owners visiting this page won't need it.
  useEffect(() => {
    if (tab !== "broadcast") return;
    api.get("/automation/broadcast/history").then((r) => setBroadcastHistory(r.data)).catch(() => {});
    api.get("/automation/whatsapp-rate").then((r) => setWhatsappRate(r.data.rate)).catch(() => {});
    if (templates.length === 0) loadTemplates();
    checkAudienceCount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    if (tab !== "templates") return;
    loadTemplates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const loadTemplates = async () => {
    setTemplatesLoading(true);
    try {
      const { data } = await api.get("/automation/whatsapp-templates");
      setTemplates(data);
    } catch {}
    setTemplatesLoading(false);
  };

  const checkAudienceCount = async () => {
    setCountingAudience(true);
    try {
      const { data } = await api.get("/automation/broadcast/audience-count", {
        params: { audience: broadcast.audience, days: broadcast.days },
      });
      setAudienceCount(data.count);
    } catch {
      setAudienceCount(null);
    } finally {
      setCountingAudience(false);
    }
  };

  const toggleBroadcastChannel = (ch) => {
    setBroadcast((b) => ({
      ...b,
      channels: b.channels.includes(ch) ? b.channels.filter((c) => c !== ch) : [...b.channels, ch],
    }));
  };

  const sendBroadcast = async () => {
    const usingTemplate = !!broadcast.template_id;
    if ((!usingTemplate && !broadcast.message.trim()) || broadcast.channels.length === 0) return;
    const reach = audienceCount ?? "an unknown number of";
    const costNote =
      usingTemplate && broadcast.channels.includes("whatsapp") && audienceCount
        ? ` (~₹${(audienceCount * whatsappRate).toFixed(2)} estimated WhatsApp cost)`
        : "";
    await confirmDialog({
      title: "Send Broadcast",
      message: `Send this to ${reach} customer(s)?${costNote} This can't be undone.`,
      confirmLabel: "Send",
      onConfirm: async () => {
        setBroadcasting(true);
        try {
          const { data } = await api.post("/automation/broadcast", broadcast);
          showToast(`Sent! ${data.sent_count} delivered, ${data.failed_count} failed, out of ${data.recipient_count} recipients.`);
          setBroadcast((b) => ({ ...b, message: "", template_id: "", variable_mapping: [] }));
          setBroadcastHistory((h) => [data, ...h]);
        } finally {
          setBroadcasting(false);
        }
      },
    });
  };

  // `canAutomation` is undefined (truthy-skipped) for a superadmin session
  // or when the subscription lookup itself failed — in both cases we still
  // try these calls and let the backend's own gate decide, same as before
  // this fix existed.
  const load = async (canAutomation = true) => {
    setLoading(true);
    try {
      const [cr, tr, wh, dp, dc, ma, cs, lc] = await Promise.all([
        canAutomation ? api.get("/automation/credentials") : Promise.resolve({ data: {} }),
        canAutomation ? api.get("/automation/triggers") : Promise.resolve({ data: [] }),
        api.get("/automation/webhook-urls").catch(() => ({ data: null })),
        api.get("/delivery/providers").catch(() => ({ data: [] })),
        api.get("/delivery/credentials").catch(() => ({ data: [] })),
        api.get("/meta-ads/status").catch(() => ({ data: null })),
        api.get("/call-sources").catch(() => ({ data: [] })),
        api.get("/lead-categories").catch(() => ({ data: [] })),
      ]);
      setCreds((c) => ({ ...c, ...cr.data }));
      setWebhooks(wh.data);
      setDeliveryProviders(dp.data);
      setDeliveryConfigs(dc.data);
      setMetaAdsStatus(ma.data);
      setCallSources(cs.data);
      setLeadCategories(lc.data);
      const map = {};
      tr.data.forEach((t) => {
        const def = TRIGGER_DEFS.find((d) => d.id === t.trigger_id);
        map[t.trigger_id] = {
          enabled: t.enabled,
          channels: t.channels || [],
          template: t.template || def?.defaultTemplate || "",
        };
      });
      TRIGGER_DEFS.forEach((def) => {
        if (!map[def.id])
          map[def.id] = {
            enabled: false,
            channels: [],
            template: def.defaultTemplate,
          };
      });
      setTriggers(map);
    } catch {}
    setLoading(false);
  };

  const saveChannel = async (channel) => {
    setSavingChan(channel);
    try {
      await api.put("/automation/credentials", { channel, ...creds });
      showToast(
        `${channel.charAt(0).toUpperCase() + channel.slice(1)} settings saved!`,
      );
    } catch {
      showToast("Save failed", "error");
    }
    setSavingChan(null);
  };

  const registerWaNumber = async () => {
    setRegisteringWa(true);
    try {
      await api.post("/automation/whatsapp/register-number");
      showToast("WhatsApp number registered — it should now be reachable from any WhatsApp app.");
    } catch (e) {
      showToast(e?.response?.data?.error || "Could not register this number", "error");
    }
    setRegisteringWa(false);
  };

  const saveDelivery = async () => {
    setSavingDelivery(true);
    try {
      await api.put("/delivery/credentials", deliveryForm);
      showToast("Delivery panel saved!");
      // Re-fetch so masked secret fields reflect what's actually stored.
      const dc = await api.get("/delivery/credentials").catch(() => null);
      if (dc) setDeliveryConfigs(dc.data);
      setDeliveryForm(null);
    } catch {
      showToast("Save failed", "error");
    }
    setSavingDelivery(false);
  };

  // Quick enable/disable from the list row, without opening the full edit
  // form — the backend already treats masked "****" secret values as "keep
  // what's stored", so re-sending the (masked) row back is safe.
  const toggleDeliveryPanel = async (cfg) => {
    try {
      await api.put("/delivery/credentials", { ...cfg, enabled: !cfg.enabled });
      const dc = await api.get("/delivery/credentials").catch(() => null);
      if (dc) setDeliveryConfigs(dc.data);
    } catch {
      showToast("Save failed", "error");
    }
  };

  const deleteDeliveryPanel = async (provider) => {
    const label = deliveryProviders.find((p) => p.id === provider)?.label || provider;
    await confirmDialog({
      title: "Disconnect Delivery Panel",
      message: `Disconnect ${label}? Orders will stop auto-shipping/tracking through it.`,
      confirmLabel: "Disconnect",
      danger: true,
      onConfirm: async () => {
        await api.delete(`/delivery/credentials/${provider}`);
        const dc = await api.get("/delivery/credentials").catch(() => null);
        if (dc) setDeliveryConfigs(dc.data);
      },
    });
  };

  const saveTrigger = async (id) => {
    setSavingTrig(id);
    try {
      await api.put("/automation/triggers", {
        trigger_id: id,
        ...triggers[id],
      });
      showToast("Trigger saved!");
    } catch {
      showToast("Save failed", "error");
    }
    setSavingTrig(null);
  };

  const regenerateWebhooks = async () => {
    await confirmDialog({
      title: "Regenerate Webhook URLs",
      message: "This will invalidate your current webhook URLs. Any Google Ads or WhatsApp connection using the old URL will stop working until you update it. Continue?",
      confirmLabel: "Regenerate",
      danger: true,
      onConfirm: async () => {
        setRegenerating(true);
        try {
          const { data } = await api.post("/automation/webhook-urls/regenerate");
          setWebhooks(data);
          showToast("Webhook URLs regenerated. Update your connections with the new URL.");
        } finally {
          setRegenerating(false);
        }
      },
    });
  };

  const copyToClipboard = (text) => {
    navigator.clipboard.writeText(text);
    showToast("Copied to clipboard!");
  };

  // ── Call Sources (multiple mobiles via MacroDroid etc.) ──────────
  const startAddCallSource = () => {
    setAddingCallSource(true);
    setNewCallSource({ label: "", phone_number: "", category_id: "" });
    setCallSourceError("");
  };
  const cancelAddCallSource = () => { setAddingCallSource(false); setCallSourceError(""); };

  const saveNewCallSource = async () => {
    if (!newCallSource.label.trim()) { setCallSourceError("A label is required (e.g. the number or its owner)."); return; }
    setCallSourceSaving(true); setCallSourceError("");
    try {
      const { data } = await api.post("/call-sources", {
        label: newCallSource.label.trim(),
        phone_number: newCallSource.phone_number.trim(),
        category_id: newCallSource.category_id || null,
      });
      setCallSources((cs) => [...cs, data]);
      setAddingCallSource(false);
    } catch (err) {
      setCallSourceError(err.response?.data?.error || "Failed to add");
    }
    setCallSourceSaving(false);
  };

  const startEditCallSource = (cs) => {
    setEditingCallSource({ id: cs.id, label: cs.label, phone_number: cs.phone_number, category_id: cs.category_id || "" });
    setCallSourceError("");
  };
  const cancelEditCallSource = () => { setEditingCallSource(null); setCallSourceError(""); };

  const saveEditCallSource = async () => {
    if (!editingCallSource.label.trim()) { setCallSourceError("A label is required."); return; }
    setCallSourceSaving(true); setCallSourceError("");
    try {
      const { data } = await api.put(`/call-sources/${editingCallSource.id}`, {
        label: editingCallSource.label.trim(),
        phone_number: editingCallSource.phone_number.trim(),
        category_id: editingCallSource.category_id || null,
      });
      setCallSources((cs) => cs.map((c) => (c.id === data.id ? data : c)));
      setEditingCallSource(null);
    } catch (err) {
      setCallSourceError(err.response?.data?.error || "Failed to save");
    }
    setCallSourceSaving(false);
  };

  const regenerateCallSource = async (cs) => {
    await confirmDialog({
      title: "Regenerate Webhook URL",
      message: `This invalidates the current webhook URL for "${cs.label}". You'll need to update that number's MacroDroid config with the new URL.`,
      confirmLabel: "Regenerate",
      danger: true,
      onConfirm: async () => {
        const { data } = await api.post(`/call-sources/${cs.id}/regenerate`);
        setCallSources((prev) => prev.map((c) => (c.id === data.id ? data : c)));
        showToast("Webhook URL regenerated.");
      },
    });
  };

  const deleteCallSource = async (cs) => {
    await confirmDialog({
      title: "Remove Call Source",
      message: `This stops accepting leads from "${cs.label}"'s webhook URL. This cannot be undone.`,
      confirmLabel: "Remove",
      danger: true,
      onConfirm: async () => {
        await api.delete(`/call-sources/${cs.id}`);
        setCallSources((prev) => prev.filter((c) => c.id !== cs.id));
      },
    });
  };

  const toggleChan = (tid, ch) => {
    setTriggers((prev) => {
      const cur = prev[tid]?.channels || [];
      return {
        ...prev,
        [tid]: {
          ...prev[tid],
          channels: cur.includes(ch)
            ? cur.filter((c) => c !== ch)
            : [...cur, ch],
        },
      };
    });
  };

  // ✅ ACTUAL send function — calls backend API
  const sendManual = async () => {
    if (!manual.to || !manual.message) return;
    setSending(true);
    try {
      const { data } = await api.post("/automation/send", {
        channel: manual.channel,
        to: manual.to,
        subject: manual.subject,
        message: manual.message,
      });
      showToast(`✓ ${data.message || "Message sent successfully!"}`);
      setManual((m) => ({ ...m, to: "", subject: "", message: "" }));
    } catch (err) {
      const errMsg =
        err.response?.data?.error || "Failed to send. Check your credentials.";
      showToast(errMsg, "error");
    }
    setSending(false);
  };

  if (loading)
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          color: "var(--text-muted)",
        }}
      >
        Loading...
      </div>
    );

  return (
    <div style={{ padding: "28px 32px" }}>
      <div style={{ marginBottom: 28 }}>
        <h1
          style={{
            fontFamily: "var(--font-main)",
            fontSize: 22,
            fontWeight: 700,
            color: "var(--text-primary)",
          }}
        >
          Automation
        </h1>
        <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 4 }}>
          Send automated messages via Email, SMS & WhatsApp
        </p>
      </div>

      {/* Tabs */}
      <div
        style={{
          display: "flex",
          gap: 8,
          marginBottom: 28,
          borderBottom: "1px solid var(--border)",
        }}
      >
        {[
          ...(hasPlanFeature("automation") ? [{ k: "channels", l: "⚡ Channel Setup" }] : []),
          ...(hasPlanFeature("automation") ? [{ k: "triggers", l: "🔔 Triggers" }] : []),
          ...(hasPlanFeature("automation") ? [{ k: "manual", l: "✉ Manual Send" }] : []),
          ...(hasPlanFeature("automation") ? [{ k: "broadcast", l: "📣 Broadcast" }] : []),
          ...(hasPlanFeature("automation") ? [{ k: "templates", l: "📄 WhatsApp Templates" }] : []),
          ...(hasPlanFeature("lead_sources") ? [{ k: "sources", l: "🔗 Lead Sources" }] : []),
        ].map((t) => (
          <button
            key={t.k}
            onClick={() => setTab(t.k)}
            style={{
              padding: "9px 18px",
              borderRadius: "8px 8px 0 0",
              cursor: "pointer",
              fontFamily: "var(--font-main)",
              fontWeight: 600,
              fontSize: 13,
              border: "none",
              borderBottom:
                tab === t.k ? "2px solid var(--teal)" : "2px solid transparent",
              background: tab === t.k ? "var(--teal-dim)" : "transparent",
              color:
                tab === t.k ? "var(--teal-light)" : "var(--text-secondary)",
              transition: "all 0.15s",
            }}
          >
            {t.l}
          </button>
        ))}
      </div>

      {/* TAB 1 — CHANNELS */}
      {tab === "channels" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {[
            {
              key: "email",
              title: "Email (Gmail)",
              icon: "✉️",
              helpText:
                "Uses your Gmail account directly — no separate email service needed. Turn on 2-Step Verification on this Gmail account, then create an App Password at myaccount.google.com/apppasswords and paste the 16-digit code below.",
              fields: [
                {
                  k: "email_from",
                  l: "Gmail Address",
                  ph: "you@gmail.com",
                },
                {
                  k: "email_api_key",
                  l: "App Password (16 digits)",
                  ph: "xxxx xxxx xxxx xxxx",
                  type: "password",
                },
                { k: "email_from_name", l: "From Name", ph: "My Business" },
              ],
            },
            {
              key: "sms",
              title: "SMS (Twilio)",
              icon: "💬",
              fields: [
                { k: "sms_account_sid", l: "Account SID", ph: "ACxxxxxxxxxx" },
                {
                  k: "sms_auth_token",
                  l: "Auth Token",
                  ph: "Your auth token",
                  type: "password",
                },
                { k: "sms_from", l: "From Number", ph: "+1XXXXXXXXXX" },
              ],
            },
            {
              key: "whatsapp",
              title: "WhatsApp (Meta Cloud API)",
              icon: <WhatsAppGlyph size={18} />,
              fields: [
                { k: "wa_account_sid", l: "Phone Number ID", ph: "e.g. 1261586240366783" },
                {
                  k: "wa_auth_token",
                  l: "Access Token",
                  ph: "Your Meta access token",
                  type: "password",
                },
                { k: "wa_from", l: "WhatsApp Business Account ID", ph: "Needed only for message templates" },
                { k: "meta_app_id", l: "Meta App ID", ph: "Needed only for template image/video/document headers" },
              ],
            },
          ].map(({ key, title, icon, fields, helpText }) => {
            const enabledKey =
              key === "whatsapp" ? "whatsapp_enabled" : `${key}_enabled`;
            const enabled = creds[enabledKey];
            return (
              <div
                key={key}
                style={{
                  background: "var(--bg-card)",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  overflow: "hidden",
                  borderLeft: enabled
                    ? "3px solid var(--teal)"
                    : "3px solid var(--border)",
                }}
              >
                <div
                  style={{
                    padding: "14px 20px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 10 }}
                  >
                    <span style={{ fontSize: 18 }}>{icon}</span>
                    <span
                      style={{
                        fontFamily: "var(--font-main)",
                        fontWeight: 700,
                        fontSize: 14,
                        color: "var(--text-primary)",
                      }}
                    >
                      {title}
                    </span>
                    {enabled && (
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          background: "rgba(82,184,138,0.12)",
                          color: "var(--success)",
                          borderRadius: 20,
                          padding: "2px 8px",
                        }}
                      >
                        Active
                      </span>
                    )}
                  </div>
                  <Toggle
                    on={enabled}
                    onChange={() =>
                      setCreds((c) => ({ ...c, [enabledKey]: !enabled }))
                    }
                  />
                </div>
                <div style={{ padding: "18px 20px" }}>
                  {helpText && (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                        lineHeight: 1.6,
                        marginBottom: 16,
                        padding: "10px 12px",
                        background: "var(--bg-surface)",
                        borderRadius: 8,
                      }}
                    >
                      ℹ️ {helpText}
                    </div>
                  )}
                  {key === "whatsapp" && <WhatsAppEmbeddedSignup onConnected={() => load()} />}
                  {key === "whatsapp" && creds.whatsapp_enabled && creds.wa_account_sid && (
                    <div style={{ marginBottom: 16, padding: "10px 12px", background: "var(--bg-surface)", borderRadius: 8, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
                        If this number shows "Invite to WhatsApp" when someone tries to message it from
                        an ordinary WhatsApp app, it's connected here but not yet registered with WhatsApp itself.
                      </div>
                      <button
                        onClick={registerWaNumber}
                        disabled={registeringWa}
                        style={{ flexShrink: 0, padding: "6px 12px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--teal)", fontFamily: "var(--font-main)", fontWeight: 600, fontSize: 11.5, cursor: registeringWa ? "not-allowed" : "pointer" }}
                      >
                        {registeringWa ? "Registering…" : "Register number"}
                      </button>
                    </div>
                  )}
                  {fields.map(({ k, l, ph, type }) => (
                    <div
                      key={k}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "160px 1fr",
                        alignItems: "center",
                        gap: 16,
                        marginBottom: 14,
                      }}
                    >
                      <label
                        style={{
                          fontSize: 12,
                          color: "var(--text-secondary)",
                          fontFamily: "var(--font-main)",
                          fontWeight: 500,
                        }}
                      >
                        {l}
                      </label>
                      <input
                        type={type || "text"}
                        value={creds[k] || ""}
                        onChange={(e) =>
                          setCreds((c) => ({ ...c, [k]: e.target.value }))
                        }
                        placeholder={ph}
                        style={inp}
                      />
                    </div>
                  ))}
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      marginTop: 4,
                    }}
                  >
                    <button
                      onClick={() => saveChannel(key)}
                      disabled={savingChan === key}
                      style={{
                        padding: "8px 20px",
                        borderRadius: 8,
                        background:
                          savingChan === key
                            ? "var(--bg-hover)"
                            : "var(--teal)",
                        border: "none",
                        color: "#fff",
                        fontFamily: "var(--font-main)",
                        fontWeight: 600,
                        fontSize: 13,
                        cursor: "pointer",
                      }}
                    >
                      {savingChan === key ? "Saving..." : "Save"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {/* Delivery Panels */}
          <div
            style={{
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                padding: "14px 20px",
                display: "flex",
                alignItems: "center",
                gap: 10,
                borderBottom: "1px solid var(--border)",
              }}
            >
              <span style={{ fontSize: 18 }}>📦</span>
              <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                Delivery Panels
              </span>
              {deliveryConfigs.some((c) => c.enabled) && (
                <span style={{ fontSize: 10, fontWeight: 700, background: "rgba(82,184,138,0.12)", color: "var(--success)", borderRadius: 20, padding: "2px 8px" }}>
                  Active
                </span>
              )}
            </div>
            <div style={{ padding: "18px 20px" }}>
              <p style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 16 }}>
                Connect as many courier panels as you use (Delhivery, Shiprocket, ...). Whichever one is picked in
                the Order Fulfillment form gets the order auto-created (with AWB pulled back) the moment it reaches
                a stock-deducting stage, and powers the &quot;View Track&quot; button on customer orders.
              </p>

              {deliveryConfigs.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
                  {deliveryConfigs.map((cfg) => {
                    const def = deliveryProviders.find((p) => p.id === cfg.provider);
                    return (
                      <div
                        key={cfg.provider}
                        style={{
                          display: "flex", alignItems: "center", gap: 10,
                          background: "var(--bg-surface)", border: "1px solid var(--border)",
                          borderRadius: 10, padding: "10px 14px",
                        }}
                      >
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, fontFamily: "var(--font-main)", color: "var(--text-primary)" }}>
                          {def?.label || cfg.provider}
                        </span>
                        {def?.supportsCreateOrder && (
                          <span style={{ fontSize: 10, color: "var(--teal-light)", background: "var(--teal-dim)", borderRadius: 10, padding: "2px 8px", fontWeight: 700, fontFamily: "var(--font-main)", whiteSpace: "nowrap" }}>
                            Auto-ship
                          </span>
                        )}
                        <Toggle on={cfg.enabled} onChange={() => toggleDeliveryPanel(cfg)} />
                        <button
                          onClick={() => setDeliveryForm({ ...cfg })}
                          title="Edit"
                          style={{ background: "transparent", border: "1px solid var(--border)", borderRadius: 6, padding: "5px 10px", color: "var(--teal)", fontSize: 11, cursor: "pointer", fontWeight: 600 }}
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => deleteDeliveryPanel(cfg.provider)}
                          title="Disconnect"
                          style={{ background: "transparent", border: "1px solid var(--border)", borderRadius: 6, padding: "5px 10px", color: "var(--danger)", fontSize: 11, cursor: "pointer", fontWeight: 600 }}
                        >
                          Remove
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {deliveryForm ? (
                <div style={{ background: "var(--bg-surface)", border: "1px solid var(--teal)", borderRadius: 10, padding: "14px 16px", marginBottom: 14 }}>
                  <div style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 13, color: "var(--text-primary)", marginBottom: 12 }}>
                    {deliveryProviders.find((p) => p.id === deliveryForm.provider)?.label || deliveryForm.provider}
                  </div>
                  {deliveryProviders
                    .find((p) => p.id === deliveryForm.provider)
                    ?.fields.map((field) => (
                      <div key={field.key} style={{ display: "grid", gridTemplateColumns: "160px 1fr", alignItems: "center", gap: 16, marginBottom: 12 }}>
                        <label style={{ fontSize: 12, color: "var(--text-secondary)", fontFamily: "var(--font-main)", fontWeight: 500 }}>
                          {field.label}
                        </label>
                        <input
                          type={field.type || "text"}
                          value={deliveryForm.credentials?.[field.key] || ""}
                          onChange={(e) =>
                            setDeliveryForm((f) => ({
                              ...f,
                              credentials: { ...f.credentials, [field.key]: e.target.value },
                            }))
                          }
                          placeholder={field.label}
                          style={inp}
                        />
                      </div>
                    ))}
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                    <button
                      type="button"
                      onClick={() => setDeliveryForm(null)}
                      style={{ padding: "8px 16px", borderRadius: 8, background: "transparent", border: "1px solid var(--border)", color: "var(--text-secondary)", fontSize: 13, cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      onClick={saveDelivery}
                      disabled={savingDelivery}
                      style={{
                        padding: "8px 20px",
                        borderRadius: 8,
                        background: savingDelivery ? "var(--bg-hover)" : "var(--teal)",
                        border: "none",
                        color: "#fff",
                        fontFamily: "var(--font-main)",
                        fontWeight: 600,
                        fontSize: 13,
                        cursor: savingDelivery ? "not-allowed" : "pointer",
                      }}
                    >
                      {savingDelivery ? "Saving..." : "Save"}
                    </button>
                  </div>
                </div>
              ) : (
                deliveryProviders.filter((p) => !deliveryConfigs.some((c) => c.provider === p.id)).length > 0 && (
                  <div style={{ display: "grid", gridTemplateColumns: "160px 1fr", alignItems: "center", gap: 16 }}>
                    <label style={{ fontSize: 12, color: "var(--text-secondary)", fontFamily: "var(--font-main)", fontWeight: 500 }}>
                      Connect a panel
                    </label>
                    <select
                      value=""
                      onChange={(e) => {
                        if (e.target.value) setDeliveryForm({ provider: e.target.value, enabled: true, credentials: {} });
                      }}
                      style={inp}
                    >
                      <option value="">+ Add a delivery partner…</option>
                      {deliveryProviders
                        .filter((p) => !deliveryConfigs.some((c) => c.provider === p.id))
                        .map((p) => (
                          <option key={p.id} value={p.id}>{p.label}</option>
                        ))}
                    </select>
                  </div>
                )
              )}
            </div>
          </div>

          {/* Install notice */}
          <div
            style={{
              background: "rgba(224,160,80,0.08)",
              border: "1px solid rgba(224,160,80,0.2)",
              borderRadius: 10,
              padding: "12px 18px",
              fontSize: 12,
              color: "var(--warn)",
            }}
          >
            💡 <strong>Note:</strong> Make sure to install required packages in
            backend:
            <code
              style={{
                background: "var(--bg-surface)",
                padding: "2px 8px",
                borderRadius: 4,
                marginLeft: 8,
                fontSize: 11,
              }}
            >
              npm install nodemailer twilio
            </code>
          </div>
        </div>
      )}

      {/* TAB 2 — TRIGGERS */}
      {tab === "triggers" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div
            style={{
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              padding: "12px 18px",
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                fontWeight: 600,
              }}
            >
              Template variables:
            </span>
            {VARS.map((v) => (
              <code
                key={v}
                style={{
                  background: "var(--bg-surface)",
                  color: "var(--teal-light)",
                  padding: "3px 8px",
                  borderRadius: 6,
                  fontSize: 11,
                  fontFamily: "monospace",
                }}
              >
                {v}
              </code>
            ))}
          </div>

          {TRIGGER_DEFS.map((def) => {
            const t = triggers[def.id] || {
              enabled: false,
              channels: [],
              template: def.defaultTemplate,
            };
            return (
              <div
                key={def.id}
                style={{
                  background: "var(--bg-card)",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  overflow: "hidden",
                  borderLeft: t.enabled
                    ? "3px solid var(--teal)"
                    : "3px solid var(--border)",
                }}
              >
                <div
                  style={{
                    padding: "14px 20px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 12 }}
                  >
                    <span style={{ fontSize: 20 }}>{def.icon}</span>
                    <div>
                      <div
                        style={{
                          fontFamily: "var(--font-main)",
                          fontWeight: 700,
                          fontSize: 14,
                          color: "var(--text-primary)",
                        }}
                      >
                        {def.label}
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          marginTop: 2,
                        }}
                      >
                        {def.desc}
                      </div>
                    </div>
                  </div>
                  <Toggle
                    on={t.enabled}
                    onChange={() =>
                      setTriggers((prev) => ({
                        ...prev,
                        [def.id]: { ...prev[def.id], enabled: !t.enabled },
                      }))
                    }
                  />
                </div>
                {t.enabled && (
                  <div
                    style={{
                      padding: "0 20px 18px",
                      borderTop: "1px solid var(--border)",
                    }}
                  >
                    <div style={{ paddingTop: 14, marginBottom: 12 }}>
                      <label style={lbl}>Send via</label>
                      <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                        {[
                          {
                            k: "email",
                            l: "Email",
                            icon: "✉️",
                            ok: creds.email_enabled,
                          },
                          {
                            k: "sms",
                            l: "SMS",
                            icon: "💬",
                            ok: creds.sms_enabled,
                          },
                          {
                            k: "whatsapp",
                            l: "WhatsApp",
                            icon: <WhatsAppGlyph size={14} />,
                            ok: creds.whatsapp_enabled,
                          },
                        ].map((ch) => {
                          const active = t.channels.includes(ch.k);
                          return (
                            <button
                              key={ch.k}
                              onClick={() => toggleChan(def.id, ch.k)}
                              style={{
                                padding: "6px 14px",
                                borderRadius: 8,
                                cursor: "pointer",
                                border: `2px solid ${active ? "var(--teal)" : "var(--border)"}`,
                                background: active
                                  ? "var(--teal-dim)"
                                  : "var(--bg-surface)",
                                color: active
                                  ? "var(--teal-light)"
                                  : ch.ok
                                    ? "var(--text-secondary)"
                                    : "var(--text-muted)",
                                fontFamily: "var(--font-main)",
                                fontWeight: 600,
                                fontSize: 12,
                                opacity: ch.ok ? 1 : 0.5,
                                display: "flex",
                                alignItems: "center",
                                gap: 5,
                              }}
                            >
                              {ch.icon} {ch.l}
                              {!ch.ok && (
                                <span
                                  style={{ fontSize: 9, color: "var(--warn)" }}
                                >
                                  (not set)
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div style={{ marginBottom: 12 }}>
                      <label style={lbl}>Message Template</label>
                      <textarea
                        value={t.template}
                        onChange={(e) =>
                          setTriggers((prev) => ({
                            ...prev,
                            [def.id]: {
                              ...prev[def.id],
                              template: e.target.value,
                            },
                          }))
                        }
                        rows={3}
                        placeholder="Type your message..."
                        style={{
                          ...inp,
                          resize: "vertical",
                          marginTop: 6,
                          minHeight: 75,
                        }}
                      />
                    </div>
                    <div
                      style={{ display: "flex", justifyContent: "flex-end" }}
                    >
                      <button
                        onClick={() => saveTrigger(def.id)}
                        disabled={
                          savingTrig === def.id || t.channels.length === 0
                        }
                        style={{
                          padding: "7px 18px",
                          borderRadius: 7,
                          background:
                            t.channels.length === 0
                              ? "var(--bg-surface)"
                              : "var(--teal)",
                          border: "none",
                          color: "#fff",
                          fontFamily: "var(--font-main)",
                          fontWeight: 600,
                          fontSize: 12,
                          cursor:
                            t.channels.length === 0 ? "not-allowed" : "pointer",
                          opacity: t.channels.length === 0 ? 0.5 : 1,
                        }}
                      >
                        {savingTrig === def.id ? "Saving..." : "Save Trigger"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* TAB 3 — MANUAL SEND */}
      {tab === "manual" && (
        <div style={{ maxWidth: 540 }}>
          <div
            style={{
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              padding: "24px",
            }}
          >
            <h3
              style={{
                fontFamily: "var(--font-main)",
                fontSize: 15,
                fontWeight: 700,
                color: "var(--text-primary)",
                marginBottom: 20,
              }}
            >
              Send a Message
            </h3>

            {/* Channel selector */}
            <div style={{ marginBottom: 16 }}>
              <label style={lbl}>Channel</label>
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                {[
                  {
                    k: "email",
                    l: "Email",
                    icon: "✉️",
                    ok: creds.email_enabled,
                  },
                  { k: "sms", l: "SMS", icon: "💬", ok: creds.sms_enabled },
                  {
                    k: "whatsapp",
                    l: "WhatsApp",
                    icon: <WhatsAppGlyph size={14} />,
                    ok: creds.whatsapp_enabled,
                  },
                ].map((ch) => (
                  <button
                    key={ch.k}
                    onClick={() => setManual((m) => ({ ...m, channel: ch.k }))}
                    style={{
                      padding: "8px 16px",
                      borderRadius: 8,
                      cursor: "pointer",
                      border: `2px solid ${manual.channel === ch.k ? "var(--teal)" : "var(--border)"}`,
                      background:
                        manual.channel === ch.k
                          ? "var(--teal-dim)"
                          : "transparent",
                      color:
                        manual.channel === ch.k
                          ? "var(--teal-light)"
                          : "var(--text-secondary)",
                      fontFamily: "var(--font-main)",
                      fontWeight: 600,
                      fontSize: 12,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    {ch.icon} {ch.l}
                    {!ch.ok && (
                      <span style={{ fontSize: 9, color: "var(--warn)" }}>
                        (not set)
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div>
                <label style={lbl}>
                  To{" "}
                  {manual.channel === "email"
                    ? "(Email address)"
                    : "(Phone number)"}
                </label>
                <input
                  value={manual.to}
                  onChange={(e) =>
                    setManual((m) => ({ ...m, to: e.target.value }))
                  }
                  placeholder={
                    manual.channel === "email"
                      ? "customer@email.com"
                      : "+919876543210"
                  }
                  style={{ ...inp, marginTop: 6 }}
                />
              </div>

              {manual.channel === "email" && (
                <div>
                  <label style={lbl}>Subject</label>
                  <input
                    value={manual.subject}
                    onChange={(e) =>
                      setManual((m) => ({ ...m, subject: e.target.value }))
                    }
                    placeholder="Email subject"
                    style={{ ...inp, marginTop: 6 }}
                  />
                </div>
              )}

              <div>
                <label style={lbl}>Message</label>
                <textarea
                  value={manual.message}
                  onChange={(e) =>
                    setManual((m) => ({ ...m, message: e.target.value }))
                  }
                  rows={5}
                  placeholder="Type your message here..."
                  style={{
                    ...inp,
                    resize: "vertical",
                    marginTop: 6,
                    minHeight: 110,
                  }}
                />
              </div>

              {/* Channel not configured warning */}
              {!creds[
                manual.channel === "whatsapp"
                  ? "whatsapp_enabled"
                  : `${manual.channel}_enabled`
              ] && (
                <div
                  style={{
                    padding: "10px 14px",
                    background: "rgba(224,160,80,0.1)",
                    border: "1px solid rgba(224,160,80,0.3)",
                    borderRadius: 8,
                    fontSize: 12,
                    color: "var(--warn)",
                  }}
                >
                  ⚠️{" "}
                  {manual.channel.charAt(0).toUpperCase() +
                    manual.channel.slice(1)}{" "}
                  channel is not configured. Go to{" "}
                  <strong>Channel Setup</strong> tab first.
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  onClick={sendManual}
                  disabled={sending || !manual.to || !manual.message}
                  style={{
                    padding: "10px 24px",
                    borderRadius: 8,
                    border: "none",
                    background: sending
                      ? "var(--bg-hover)"
                      : !manual.to || !manual.message
                        ? "var(--bg-surface)"
                        : "var(--teal)",
                    color: "#fff",
                    fontFamily: "var(--font-main)",
                    fontWeight: 600,
                    fontSize: 13,
                    cursor:
                      sending || !manual.to || !manual.message
                        ? "not-allowed"
                        : "pointer",
                    opacity: sending || !manual.to || !manual.message ? 0.6 : 1,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  {sending ? (
                    <>
                      <span
                        style={{
                          animation: "spin 1s linear infinite",
                          display: "inline-block",
                        }}
                      >
                        ⟳
                      </span>{" "}
                      Sending...
                    </>
                  ) : (
                    `Send ${manual.channel === "email" ? "Email" : manual.channel === "sms" ? "SMS" : "WhatsApp"}`
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB — BROADCAST */}
      {tab === "broadcast" && (
        <div style={{ maxWidth: 620 }}>
          <div
            style={{
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              padding: "24px",
              marginBottom: 20,
            }}
          >
            <h3 style={{ fontFamily: "var(--font-main)", fontSize: 15, fontWeight: 700, color: "var(--text-primary)", marginBottom: 6 }}>
              Send a Bulk Message
            </h3>
            <p style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 20 }}>
              A festival offer, a discount for customers who haven't ordered in a while, an announcement — pick who
              gets it, then send.
            </p>

            {/* Audience selector */}
            <div style={{ marginBottom: 16 }}>
              <label style={lbl}>Audience</label>
              <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
                {[
                  { k: "all", l: "All Customers" },
                  { k: "new", l: "New Customers" },
                  { k: "inactive", l: "Haven't Ordered Recently" },
                ].map((a) => (
                  <button
                    key={a.k}
                    onClick={() => { setBroadcast((b) => ({ ...b, audience: a.k })); setAudienceCount(null); }}
                    style={{
                      padding: "8px 16px",
                      borderRadius: 8,
                      cursor: "pointer",
                      border: `2px solid ${broadcast.audience === a.k ? "var(--teal)" : "var(--border)"}`,
                      background: broadcast.audience === a.k ? "var(--teal-dim)" : "transparent",
                      color: broadcast.audience === a.k ? "var(--teal-light)" : "var(--text-secondary)",
                      fontFamily: "var(--font-main)",
                      fontWeight: 600,
                      fontSize: 12,
                    }}
                  >
                    {a.l}
                  </button>
                ))}
              </div>
              {(broadcast.audience === "new" || broadcast.audience === "inactive") && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    {broadcast.audience === "new" ? "Joined in the last" : "No order in the last"}
                  </span>
                  <input
                    type="number"
                    min="1"
                    value={broadcast.days}
                    onChange={(e) => { setBroadcast((b) => ({ ...b, days: e.target.value })); setAudienceCount(null); }}
                    style={{ ...inp, width: 70, padding: "6px 9px" }}
                  />
                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>days</span>
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 10 }}>
                <button
                  type="button"
                  onClick={checkAudienceCount}
                  disabled={countingAudience}
                  style={{
                    padding: "6px 14px",
                    borderRadius: 7,
                    background: "transparent",
                    border: "1px solid var(--border)",
                    color: "var(--teal)",
                    fontSize: 11.5,
                    fontWeight: 600,
                    fontFamily: "var(--font-main)",
                    cursor: countingAudience ? "not-allowed" : "pointer",
                  }}
                >
                  {countingAudience ? "Checking..." : "Preview Reach"}
                </button>
                {audienceCount !== null && (
                  <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                    This will reach <strong style={{ color: "var(--teal-light)" }}>{audienceCount}</strong> customer
                    {audienceCount === 1 ? "" : "s"}.
                  </span>
                )}
              </div>
            </div>

            {/* Channels */}
            <div style={{ marginBottom: 16 }}>
              <label style={lbl}>Send Via</label>
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                {[
                  { k: "email", l: "Email", icon: "✉️", ok: creds.email_enabled },
                  { k: "sms", l: "SMS", icon: "💬", ok: creds.sms_enabled },
                  { k: "whatsapp", l: "WhatsApp", icon: <WhatsAppGlyph size={14} />, ok: creds.whatsapp_enabled },
                ].map((ch) => (
                  <button
                    key={ch.k}
                    onClick={() => toggleBroadcastChannel(ch.k)}
                    style={{
                      padding: "8px 16px",
                      borderRadius: 8,
                      cursor: "pointer",
                      border: `2px solid ${broadcast.channels.includes(ch.k) ? "var(--teal)" : "var(--border)"}`,
                      background: broadcast.channels.includes(ch.k) ? "var(--teal-dim)" : "transparent",
                      color: broadcast.channels.includes(ch.k) ? "var(--teal-light)" : "var(--text-secondary)",
                      fontFamily: "var(--font-main)",
                      fontWeight: 600,
                      fontSize: 12,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    {ch.icon} {ch.l}
                    {!ch.ok && <span style={{ fontSize: 9, color: "var(--warn)" }}>(not set)</span>}
                  </button>
                ))}
              </div>
            </div>

            {/* WhatsApp template option — the only reliable way to reach
                anyone who hasn't messaged in the last 24h */}
            {broadcast.channels.includes("whatsapp") && (
              <div style={{ marginBottom: 16, padding: "12px 14px", background: "var(--bg-surface)", borderRadius: 8, border: "1px solid var(--border)" }}>
                <label style={lbl}>WhatsApp Delivery</label>
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 6, marginBottom: 10, lineHeight: 1.5 }}>
                  Plain text only reaches customers who messaged you in the last 24 hours — everyone else needs an
                  approved template. {approvedTemplates.length === 0 && (
                    <>No approved templates yet — create one under the <strong>WhatsApp Templates</strong> tab.</>
                  )}
                </div>
                {approvedTemplates.length > 0 && (
                  <select
                    value={broadcast.template_id}
                    onChange={(e) => setBroadcast((b) => ({ ...b, template_id: e.target.value, variable_mapping: [] }))}
                    style={inp}
                  >
                    <option value="">— Plain text (24h window only) —</option>
                    {approvedTemplates.map((t) => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                )}
                {broadcast.template_id && (() => {
                  const tpl = approvedTemplates.find((t) => String(t.id) === String(broadcast.template_id));
                  const extraVars = Math.max(0, (tpl?.variable_count || 1) - 1);
                  const varNames = tpl?.components?.body?.variables || [];
                  const setMapping = (i, patch) => {
                    const next = [...broadcast.variable_mapping];
                    next[i] = { source: "static", value: "", ...next[i], ...patch };
                    setBroadcast((b) => ({ ...b, variable_mapping: next }));
                  };
                  return (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 6 }}>
                        {"{{1}}"} is auto-filled with each customer's name.
                        {extraVars > 0 && " Map the rest to a CRM field (per-recipient) or a fixed value (same for everyone):"}
                      </div>
                      {Array.from({ length: extraVars }).map((_, i) => {
                        const entry = broadcast.variable_mapping[i] || { source: "static", value: "" };
                        const varLabel = varNames.find((v) => v.position === i + 2)?.name;
                        return (
                          <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
                            <span style={{ fontSize: 11, color: "var(--teal)", fontWeight: 700, flexShrink: 0, minWidth: 36 }}>
                              {`{{${i + 2}}}`}
                            </span>
                            <select
                              value={entry.source || "static"}
                              onChange={(e) => setMapping(i, { source: e.target.value })}
                              style={{ ...inp, width: 150, flexShrink: 0 }}
                            >
                              <option value="static">Fixed value</option>
                              <option value="phone">Recipient's Phone</option>
                              <option value="email">Recipient's Email</option>
                            </select>
                            <input
                              value={entry.value || ""}
                              onChange={(e) => setMapping(i, { value: e.target.value })}
                              placeholder={
                                entry.source && entry.source !== "static"
                                  ? "Fallback if this field is empty (optional)"
                                  : varLabel ? `Value for "${varLabel}"` : `{{${i + 2}}} value`
                              }
                              style={{ ...inp, flex: 1 }}
                            />
                          </div>
                        );
                      })}
                      {audienceCount != null && (
                        <div style={{ fontSize: 12, color: "var(--warn)", marginTop: 4 }}>
                          Estimated WhatsApp cost: ~₹{(audienceCount * whatsappRate).toFixed(2)} ({audienceCount} × ₹{whatsappRate}/msg)
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Message — hidden once a template is picked, since the
                template's own approved text is what actually gets sent */}
            {!broadcast.template_id && (
              <>
                <div style={{ marginBottom: 8 }}>
                  <label style={lbl}>Message</label>
                  <textarea
                    value={broadcast.message}
                    onChange={(e) => setBroadcast((b) => ({ ...b, message: e.target.value }))}
                    rows={5}
                    placeholder="Hi {name}, we're running a festival offer just for you..."
                    style={{ ...inp, resize: "vertical", marginTop: 6, minHeight: 110 }}
                  />
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 20 }}>
                  {["{name}", "{phone}", "{email}", "{business_name}"].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setBroadcast((b) => ({ ...b, message: b.message + v }))}
                      style={{
                        padding: "3px 10px",
                        borderRadius: 20,
                        background: "var(--bg-surface)",
                        border: "1px solid var(--border)",
                        color: "var(--text-muted)",
                        fontSize: 11,
                        cursor: "pointer",
                        fontFamily: "monospace",
                      }}
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                onClick={sendBroadcast}
                disabled={broadcasting || (!broadcast.template_id && !broadcast.message.trim()) || broadcast.channels.length === 0}
                style={{
                  padding: "10px 24px",
                  borderRadius: 8,
                  border: "none",
                  background:
                    broadcasting || (!broadcast.template_id && !broadcast.message.trim()) || broadcast.channels.length === 0
                      ? "var(--bg-surface)"
                      : "var(--teal)",
                  color: "#fff",
                  fontFamily: "var(--font-main)",
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: broadcasting || (!broadcast.template_id && !broadcast.message.trim()) || broadcast.channels.length === 0 ? "not-allowed" : "pointer",
                  opacity: broadcasting || (!broadcast.template_id && !broadcast.message.trim()) || broadcast.channels.length === 0 ? 0.6 : 1,
                }}
              >
                {broadcasting ? "Sending..." : "📣 Send Broadcast"}
              </button>
            </div>
          </div>

          {/* History */}
          {broadcastHistory.length > 0 && (
            <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: "20px 24px" }}>
              <h3 style={{ fontFamily: "var(--font-main)", fontSize: 14, fontWeight: 700, color: "var(--text-primary)", marginBottom: 14 }}>
                Past Broadcasts
              </h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {broadcastHistory.map((c) => (
                  <div key={c.id} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 14px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
                      <span>
                        {c.audience === "all" ? "All Customers" : c.audience === "new" ? `New (${c.audience_days}d)` : `Inactive (${c.audience_days}d)`}
                        {" · "}
                        {(c.channels || []).join(", ")}
                      </span>
                      <span>{new Date(c.created_at).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}</span>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-primary)", marginBottom: 4 }}>{c.message}</div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                        {c.recipient_count} recipients · {c.sent_count} sent · {c.failed_count} failed
                      </div>
                      {(c.channels || []).includes("whatsapp") && (
                        <button
                          onClick={() => toggleRecipients(c.id)}
                          style={{ background: "none", border: "none", color: "var(--teal)", fontSize: 11, cursor: "pointer", padding: 0 }}
                        >
                          {expandedCampaign === c.id ? "Hide details ▲" : "View recipients ▼"}
                        </button>
                      )}
                    </div>
                    {expandedCampaign === c.id && (
                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
                        {recipientsLoading ? (
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Loading...</div>
                        ) : campaignRecipients.length === 0 ? (
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>No WhatsApp recipient records for this broadcast.</div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto" }}>
                            {campaignRecipients.map((rec) => (
                              <div key={rec.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5 }}>
                                <span style={{ color: "var(--text-secondary)" }}>{rec.recipient_name || rec.phone} <span style={{ color: "var(--text-muted)" }}>({rec.phone})</span></span>
                                <span style={{ color: STATUS_COLORS[rec.status] || "var(--text-muted)", fontWeight: 600, textTransform: "capitalize" }} title={rec.error || ""}>
                                  {rec.status}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB — WHATSAPP TEMPLATES */}
      {tab === "templates" && (
        <div style={{ maxWidth: 620 }}>
          <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, padding: "32px 28px", textAlign: "center" }}>
            <div style={{ fontSize: 32, marginBottom: 14 }}>📄</div>
            <h3 style={{ fontFamily: "var(--font-main)", fontSize: 16, fontWeight: 700, color: "var(--text-primary)", marginBottom: 8 }}>
              WhatsApp Templates has a new home
            </h3>
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 22, lineHeight: 1.6, maxWidth: 440, marginLeft: "auto", marginRight: "auto" }}>
              Build templates with a live WhatsApp-style preview, per-variable sample values, media headers, and full
              validation before submitting to Meta — all in the dedicated Template Builder.
            </p>
            <button
              onClick={() => router.push("/whatsapp-templates")}
              style={{
                display: "inline-flex", alignItems: "center", gap: 8,
                padding: "11px 24px", borderRadius: 8, border: "none",
                background: "var(--gradient-accent)", color: "#fff",
                fontFamily: "var(--font-main)", fontWeight: 600, fontSize: 13.5,
                cursor: "pointer", boxShadow: "var(--shadow-glow)",
              }}
            >
              Open Template Builder →
            </button>
            {templates.length > 0 && (
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 16 }}>
                {templates.length} template{templates.length !== 1 ? "s" : ""} already saved — they'll show up there too.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4 — LEAD SOURCES */}
      {tab === "sources" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div
            style={{
              background: "rgba(0,134,138,0.08)",
              border: "1px solid rgba(0,134,138,0.25)",
              borderRadius: 10,
              padding: "12px 18px",
              fontSize: 12,
              color: "var(--teal-light)",
            }}
          >
            💡 Connect Google Ads Lead Forms, Meta Ads, and WhatsApp so new leads land in
            this CRM automatically — no manual entry needed.
          </div>

          {!webhooks ? (
            <div style={{ color: "var(--text-muted)", fontSize: 13, padding: "20px 0" }}>
              Loading webhook URLs...
            </div>
          ) : (
            <>
              {/* Google Ads card */}
              <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                  <GoogleAdsGlyph size={18} />
                  <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                    Google Ads Lead Form
                  </span>
                </div>
                <div style={{ padding: "18px 20px" }}>
                  <label style={lbl}>Webhook URL</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.google_webhook_url} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.google_webhook_url)} style={copyBtn}>Copy</button>
                  </div>
                  <label style={lbl}>Key</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.token} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.token)} style={copyBtn}>Copy</button>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>Setup:</strong> Google Ads → your Lead Form asset → Lead delivery →
                    Webhook → paste the URL above in "Webhook URL" and the Key above in "Webhook key" → Save.
                  </div>
                </div>
              </div>

              {/* Meta Ads (Facebook/Instagram Lead Forms) card — same plan
                  tier as WhatsApp ("automation"), not just "lead_sources"
                  like the Google Ads/Sheets cards below, so a Pro (non-Pro
                  Max) tenant doesn't see a connect button for a feature
                  their plan doesn't include. */}
              {hasPlanFeature("automation") && (
                <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                  <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                    <MetaGlyph size={18} />
                    <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                      Meta Ads (Facebook & Instagram Lead Forms)
                    </span>
                  </div>
                  <div style={{ padding: "18px 20px" }}>
                    <FacebookLeadAdsConnect
                      status={metaAdsStatus}
                      onConnected={() => load()}
                      onDisconnected={() => load()}
                    />
                    <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7 }}>
                      Connect the Facebook Page that runs your lead-generation ads — every form submission
                      (name, phone, email) arrives here as a new Lead automatically, no manual export needed.
                    </div>
                  </div>
                </div>
              )}

              {/* WhatsApp card */}
              <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                  <WhatsAppGlyph size={18} />
                  <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                    WhatsApp (incoming messages)
                  </span>
                </div>
                <div style={{ padding: "18px 20px" }}>
                  <label style={lbl}>Callback URL</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.whatsapp_webhook_url} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.whatsapp_webhook_url)} style={copyBtn}>Copy</button>
                  </div>
                  <label style={lbl}>Verify Token</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.token} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.token)} style={copyBtn}>Copy</button>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>Setup:</strong> Go to{" "}
                    <a href="https://developers.facebook.com/" target="_blank" rel="noreferrer" style={{ color: "var(--teal-light)" }}>
                      Meta for Developers
                    </a>{" "}
                    → your App → WhatsApp → Configuration → paste the Callback URL and Verify Token above → Verify and Save → subscribe
                    to the <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>messages</code> field.
                  </div>
                </div>
              </div>

              {/* Google Sheet card */}
              <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 18 }}>📊</span>
                  <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                    Google Sheet
                  </span>
                </div>
                <div style={{ padding: "18px 20px" }}>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 14, lineHeight: 1.7 }}>
                    If your ad leads land in a Google Sheet, a small script checks the sheet every few minutes and
                    sends any new rows here automatically.
                  </div>

                  <label style={lbl}>Webhook URL</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.sheets_webhook_url} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.sheets_webhook_url)} style={copyBtn}>Copy</button>
                  </div>

                  <label style={lbl}>Apps Script (paste into your Sheet)</label>
                  <div style={{ display: "flex", gap: 8, marginTop: 6, marginBottom: 14, alignItems: "flex-start" }}>
                    <pre
                      style={{
                        flex: 1,
                        margin: 0,
                        padding: "12px 14px",
                        background: "var(--bg-input)",
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        color: "var(--text-secondary)",
                        fontSize: 11,
                        lineHeight: 1.6,
                        overflowX: "auto",
                        maxHeight: 220,
                        fontFamily: "monospace",
                      }}
                    >
                      {buildAppsScript(webhooks.sheets_webhook_url)}
                    </pre>
                    <button onClick={() => copyToClipboard(buildAppsScript(webhooks.sheets_webhook_url))} style={copyBtn}>
                      Copy Script
                    </button>
                  </div>

                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>Setup:</strong> Open your Sheet → Extensions → Apps Script → delete
                    any placeholder code → paste the script above → Save. Pick <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>syncNewLeads</code> in
                    the function dropdown → Run once — the Execution log will print each tab's real column headers. Edit the{" "}
                    <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>SHEETS</code> block near the top:
                    one entry per tab (add more if you have multiple tabs, e.g. from different lead forms), using those exact header
                    names → Save. Then click the clock icon (Triggers) on the left → Add Trigger → function{" "}
                    <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>syncNewLeads</code>, event
                    source "Time-driven", type "Minutes timer", every 5 minutes → Save (approve the permission prompt the first time).
                  </div>
                </div>
              </div>

              {/* Phone Call Sources — multiple mobiles, each with its own
                  identifiable webhook URL (so, unlike the generic shared
                  webhook below, leads are correctly tagged by which number
                  actually rang) and an optional auto-category. */}
              <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 18 }}>📱</span>
                  <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                    Phone Call Sources (multiple mobiles)
                  </span>
                </div>
                <div style={{ padding: "18px 20px" }}>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 14, lineHeight: 1.7 }}>
                    Running more than one mobile number through MacroDroid (or any call-tracking app)? Add each number here —
                    every number gets its own webhook URL, so a missed/ended call is never mixed up between numbers. Optionally
                    auto-tag every lead from a number with a Category (set up under Settings → Pipeline), so your team
                    instantly knows what to call about.
                  </div>

                  {callSourceError && (
                    <div style={{ marginBottom: 12, padding: "9px 13px", background: "var(--danger-dim)", border: "1px solid var(--danger)", borderRadius: 8, fontSize: 12, color: "var(--danger)" }}>
                      ⚠ {callSourceError}
                    </div>
                  )}

                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {callSources.map((cs) => {
                      const isEditing = editingCallSource?.id === cs.id;
                      return (
                        <div key={cs.id} style={{ background: "var(--bg-surface)", border: "1px solid var(--border)", borderRadius: 10, padding: "12px 14px" }}>
                          {isEditing ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                              <div style={{ display: "flex", gap: 8 }}>
                                <input
                                  value={editingCallSource.label}
                                  onChange={(e) => setEditingCallSource((s) => ({ ...s, label: e.target.value }))}
                                  placeholder="Label (e.g. Thyroid Line)"
                                  style={{ ...inp, flex: 1 }}
                                />
                                <input
                                  value={editingCallSource.phone_number}
                                  onChange={(e) => setEditingCallSource((s) => ({ ...s, phone_number: e.target.value }))}
                                  placeholder="Phone number (optional)"
                                  style={{ ...inp, flex: 1 }}
                                />
                              </div>
                              <select
                                value={editingCallSource.category_id}
                                onChange={(e) => setEditingCallSource((s) => ({ ...s, category_id: e.target.value }))}
                                style={inp}
                              >
                                <option value="">No auto-category</option>
                                {leadCategories.map((c) => (
                                  <option key={c.id} value={c.id}>{c.name}</option>
                                ))}
                              </select>
                              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                                <button onClick={cancelEditCallSource} style={{ ...copyBtn, background: "transparent" }}>Cancel</button>
                                <button onClick={saveEditCallSource} disabled={callSourceSaving} style={copyBtn}>
                                  {callSourceSaving ? "Saving…" : "Save"}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
                                <div>
                                  <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-primary)", fontFamily: "var(--font-main)" }}>
                                    {cs.label}
                                    {cs.phone_number && <span style={{ color: "var(--text-muted)", fontWeight: 400 }}> — {cs.phone_number}</span>}
                                  </div>
                                  {cs.category_name && (
                                    <span style={{ display: "inline-block", marginTop: 4, fontSize: 10, fontWeight: 700, color: cs.category_color, background: cs.category_color + "22", borderRadius: 10, padding: "1px 7px" }}>
                                      Auto-tags: {cs.category_name}
                                    </span>
                                  )}
                                </div>
                                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                                  <button onClick={() => startEditCallSource(cs)} style={{ ...copyBtn, background: "transparent" }}>Edit</button>
                                  <button onClick={() => regenerateCallSource(cs)} style={{ ...copyBtn, background: "transparent" }}>⟳ New URL</button>
                                  <button onClick={() => deleteCallSource(cs)} style={{ ...copyBtn, background: "transparent", color: "var(--danger)", borderColor: "var(--danger)" }}>Remove</button>
                                </div>
                              </div>
                              <div style={{ display: "flex", gap: 8 }}>
                                <input readOnly value={cs.webhook_url} style={{ ...inp, fontSize: 11, flex: 1 }} onFocus={(e) => e.target.select()} />
                                <button onClick={() => copyToClipboard(cs.webhook_url)} style={copyBtn}>Copy</button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}

                    {addingCallSource ? (
                      <div style={{ background: "var(--bg-surface)", border: "1px solid var(--teal)", borderRadius: 10, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ display: "flex", gap: 8 }}>
                          <input
                            value={newCallSource.label}
                            onChange={(e) => setNewCallSource((s) => ({ ...s, label: e.target.value }))}
                            placeholder="Label (e.g. Thyroid Line)"
                            autoFocus
                            style={{ ...inp, flex: 1 }}
                          />
                          <input
                            value={newCallSource.phone_number}
                            onChange={(e) => setNewCallSource((s) => ({ ...s, phone_number: e.target.value }))}
                            placeholder="Phone number (optional)"
                            style={{ ...inp, flex: 1 }}
                          />
                        </div>
                        <select
                          value={newCallSource.category_id}
                          onChange={(e) => setNewCallSource((s) => ({ ...s, category_id: e.target.value }))}
                          style={inp}
                        >
                          <option value="">No auto-category</option>
                          {leadCategories.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                          <button onClick={cancelAddCallSource} style={{ ...copyBtn, background: "transparent" }}>Cancel</button>
                          <button onClick={saveNewCallSource} disabled={callSourceSaving} style={copyBtn}>
                            {callSourceSaving ? "Adding…" : "Add Number"}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button onClick={startAddCallSource} style={{
                        display: "flex", alignItems: "center", justifyContent: "center", gap: 7, padding: "10px 14px",
                        background: "transparent", border: "1px dashed var(--border)", borderRadius: 10,
                        color: "var(--text-muted)", fontSize: 13, cursor: "pointer", fontFamily: "var(--font-main)", fontWeight: 500,
                      }}>
                        + Add Mobile Number
                      </button>
                    )}
                  </div>

                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7, marginTop: 14 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>MacroDroid setup (per number):</strong> On that
                    specific phone, add trigger <em>Phone → Call Ended</em> → add action <em>Connectivity → HTTP Request</em> →
                    Method <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>POST</code>,
                    paste that number's URL above, Content-Type <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>application/json</code>,
                    body: <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>{`{"phone": "[call_number]"}`}</code> —
                    tap the <strong>"..."</strong> button next to the field to insert the trigger's real phone number via magic text.
                  </div>
                </div>
              </div>

              {/* Custom / universal webhook card */}
              <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                <div style={{ padding: "14px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 18 }}>🔌</span>
                  <span style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                    Custom App (MacroDroid, call-tracking apps, anything else)
                  </span>
                </div>
                <div style={{ padding: "18px 20px" }}>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 14, lineHeight: 1.7 }}>
                    Any app or service that can send a custom HTTP request — call-tracking apps like MacroDroid, cloud
                    telephony platforms (Exotel, Knowlarity, etc.), Zapier, or your own script — can send leads here
                    directly. Point it at the URL below with a JSON body in this exact shape.
                  </div>

                  <label style={lbl}>Webhook URL</label>
                  <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <input readOnly value={webhooks.sheets_webhook_url} style={{ ...inp, fontSize: 12 }} onFocus={(e) => e.target.select()} />
                    <button onClick={() => copyToClipboard(webhooks.sheets_webhook_url)} style={copyBtn}>Copy</button>
                  </div>

                  <label style={lbl}>Request format</label>
                  <pre
                    style={{
                      margin: "6px 0 14px",
                      padding: "12px 14px",
                      background: "var(--bg-input)",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      color: "var(--text-secondary)",
                      fontSize: 11,
                      lineHeight: 1.6,
                      overflowX: "auto",
                      fontFamily: "monospace",
                    }}
                  >
{`Method: POST
Content-Type: application/json

{
  "name": "Caller name (or leave blank)",
  "phone": "9876543210",
  "email": "optional",
  "platform": "e.g. Phone Call",
  "created_at": "2026-07-31T14:30:00"   // optional, defaults to now
}`}
                  </pre>

                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.7 }}>
                    <strong style={{ color: "var(--text-secondary)" }}>MacroDroid setup:</strong> Add trigger{" "}
                    <em>Phone → Call Ended</em> → add action <em>Connectivity → HTTP Request</em> → Method{" "}
                    <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>POST</code>,
                    paste the URL above, Content-Type <code style={{ background: "var(--bg-surface)", padding: "1px 6px", borderRadius: 4 }}>application/json</code>,
                    and build the body using the format above — tap the <strong>"..."</strong> button next to each field
                    to insert that trigger's phone number / caller name via magic text instead of typing it manually.
                    <br /><br />
                    <strong style={{ color: "var(--text-secondary)" }}>Any other tool:</strong> as long as it can send a
                    POST request with this JSON shape (or you can reshape its output to match — e.g. via a Zapier/Make
                    formatter step), it will work here.
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  onClick={regenerateWebhooks}
                  disabled={regenerating}
                  style={{
                    padding: "8px 18px",
                    borderRadius: 8,
                    background: "transparent",
                    border: "1px solid var(--danger)",
                    color: "var(--danger)",
                    fontFamily: "var(--font-main)",
                    fontWeight: 600,
                    fontSize: 12,
                    cursor: regenerating ? "not-allowed" : "pointer",
                    opacity: regenerating ? 0.6 : 1,
                  }}
                >
                  {regenerating ? "Regenerating..." : "⟳ Regenerate URLs"}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <style>{`@keyframes spin { from{transform:rotate(0deg)} to{transform:rotate(360deg)} }`}</style>
    </div>
  );
}

function Toggle({ on, onChange }) {
  return (
    <button
      onClick={onChange}
      style={{
        width: 42,
        height: 22,
        borderRadius: 11,
        background: on ? "var(--teal)" : "var(--bg-surface)",
        border: `2px solid ${on ? "var(--teal)" : "var(--border)"}`,
        position: "relative",
        cursor: "pointer",
        transition: "all 0.2s",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          width: 14,
          height: 14,
          borderRadius: "50%",
          background: "#fff",
          position: "absolute",
          top: 2,
          transition: "left 0.2s",
          left: on ? 22 : 2,
          boxShadow: "0 1px 4px rgba(0,0,0,0.3)",
        }}
      />
    </button>
  );
}

const lbl = {
  fontSize: 10,
  color: "var(--text-secondary)",
  fontWeight: 500,
  letterSpacing: "0.05em",
  textTransform: "uppercase",
  fontFamily: "var(--font-main)",
};
const copyBtn = {
  padding: "9px 16px",
  borderRadius: 8,
  background: "var(--teal-dim)",
  border: "1px solid var(--teal)",
  color: "var(--teal-light)",
  fontFamily: "var(--font-main)",
  fontWeight: 600,
  fontSize: 12,
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0,
};
const inp = {
  width: "100%",
  padding: "9px 11px",
  background: "var(--bg-input)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  color: "var(--text-primary)",
  fontSize: 13,
  outline: "none",
};
