"use client";
import { useState, useEffect, useMemo, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import api, { refreshUser } from "../../lib/api";
import LeadModal from "../../components/LeadModal";
import KanbanBoard from "../../components/KanbanBoard";
import BulkUploadModal from "../../components/BulkUploadModal";
import OrderFulfillmentModal from "../../components/OrderFulfillmentModal";
import WhatsAppChatModal from "../../components/WhatsAppChatModal";
import SendToSelectedModal from "../../components/SendToSelectedModal";
import Pagination from "../../components/Pagination";
import { Upload, Plus, Calendar, Trash2 } from "lucide-react";
import {
  STAGE_COLORS,
  STAGES as FALLBACK_STAGES,
  stageStyle,
} from "../../lib/stages";
import { isOwnerUser, hasPerm } from "../../lib/permissions";
import { parsePlanFeatures, makeHasPlanFeature } from "../../lib/plan-features";
import { useToast } from "../../components/ToastProvider";
import { useConfirmDialog } from "../../components/ConfirmDialogProvider";

// Overdue = the exact scheduled moment (date + time) has already passed —
// not just that the calendar day has rolled over.
function isOverdue(d) {
  return d && new Date(d) < new Date();
}
// Due today = same calendar day as today, and the moment hasn't passed yet.
function isToday(d) {
  if (!d) return false;
  const dt = new Date(d);
  const now = new Date();
  return (
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate() &&
    dt >= now
  );
}
function fmtDate(d) {
  if (!d) return "—";
  const dt = new Date(d);
  const datePart = dt.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  const timePart = dt.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${datePart}, ${timePart}`;
}

function LeadsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // `rows` is just the current page from the server now — the full tenant
  // table is never fetched for the table view. `total` is the count
  // matching the current filters (for pagination), `stats` is the
  // tenant-wide (unfiltered) totals shown in the header, fetched once and
  // refreshed after anything that could change the counts.
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState(null);
  const [platformOptions, setPlatformOptions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState(searchParams.get("search") || "");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [stageF, setStageF] = useState(searchParams.get("stage") || "");
  const [platformF, setPlatformF] = useState("");
  const [dateF, setDateF] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [assigneeF, setAssigneeF] = useState(
    searchParams.get("assignee") || "",
  );
  const [modalOpen, setModal] = useState(false);
  const [editLead, setEditLead] = useState(null);
  const [focusFollowUp, setFocusFollowUp] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const showToast = useToast();
  const confirmDialog = useConfirmDialog();
  const [view, setView] = useState("table");
  const [employees, setEmployees] = useState([]);
  const [user, setUser] = useState(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [dynamicStages, setDynamicStages] = useState([]);
  const [categories, setCategories] = useState([]);
  const [categoryF, setCategoryF] = useState("");
  const [fulfillmentStage, setFulfillmentStage] = useState("");
  const [fulfillLead, setFulfillLead] = useState(null);
  const [chatLead, setChatLead] = useState(null);
  const [sendModalOpen, setSendModalOpen] = useState(false);
  const [sub, setSub] = useState(null);
  const [kanbanLeads, setKanbanLeads] = useState([]);
  const [kanbanLoading, setKanbanLoading] = useState(false);

  // Bulk action state
  const [selected, setSelected] = useState(new Set());
  const NO_ASSIGN_CHANGE = "__nochange__";
  const NO_CATEGORY_CHANGE = "__nochange__";
  const [bulkAssignTo, setBulkAssignTo] = useState(NO_ASSIGN_CHANGE);
  const [bulkStageTo, setBulkStageTo] = useState("");
  const [bulkCategoryTo, setBulkCategoryTo] = useState(NO_CATEGORY_CHANGE);
  const [bulkApplying, setBulkApplying] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [resettingFresh, setResettingFresh] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  useEffect(() => {
    if (!localStorage.getItem("crm_token")) {
      router.push("/login");
      return;
    }
    const u = localStorage.getItem("crm_user");
    if (u) {
      const parsed = JSON.parse(u);
      setUser(parsed);
      // The live WhatsApp chat button is a Pro Max ("automation") feature —
      // only owner accounts carry a subscription; employees defer to the
      // backend's own gate on the send route.
      if (parsed.role !== "superadmin" && !parsed.parent_id) {
        api.get("/auth/subscription").then(({ data: s }) => setSub(s)).catch(() => {});
      }
    }
    refreshUser().then((fresh) => {
      if (fresh) setUser(fresh);
    });
    loadStats();
    api
      .get("/leads/platforms")
      .then((r) => setPlatformOptions(r.data))
      .catch(() => {});
    api
      .get("/employees/list")
      .then((r) => setEmployees(r.data))
      .catch(() => {});
    api
      .get("/stages")
      .then((r) => setDynamicStages(r.data))
      .catch(() => {});
    api
      .get("/lead-categories")
      .then((r) => setCategories(r.data))
      .catch(() => {});
    api
      .get("/settings")
      .then((r) => setFulfillmentStage(r.data.order_fulfillment_stage || ""))
      .catch(() => {});

    // Deep link from the Sidebar's due-follow-up modal's "Follow Up Now" —
    // opens straight into that lead's edit form instead of just filtering
    // the table, and clears the param so a refresh doesn't re-open it.
    const openLeadId = searchParams.get("openLead");
    if (openLeadId) {
      api.get(`/leads/${openLeadId}`).then((r) => {
        setEditLead(r.data);
        setFocusFollowUp(true);
        setModal(true);
      }).catch(() => {});
      router.replace("/leads");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canAssign = isOwnerUser(user) || hasPerm(user, "assign_leads");
  const canBulkUpload = isOwnerUser(user) || hasPerm(user, "bulk_upload_leads");

  const planFeatures = parsePlanFeatures(sub);
  const hasPlanFeature = makeHasPlanFeature(user, planFeatures);

  const employeeNames = useMemo(
    () => Object.fromEntries(employees.map((e) => [e.id, e.name])),
    [employees],
  );
  const categoryById = useMemo(
    () => Object.fromEntries(categories.map((c) => [c.id, c])),
    [categories],
  );

  // The search box debounces before it actually triggers a fetch — every
  // other filter (dropdowns, dates) is instant, but re-querying the server
  // on every keystroke would be wasteful and janky.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 350);
    return () => clearTimeout(t);
  }, [search]);

  const filterParams = {
    search: debouncedSearch || undefined,
    stage: stageF || undefined,
    platform: platformF || undefined,
    dateFilter: dateF || undefined,
    assignee: assigneeF || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    category: categoryF || undefined,
  };
  const filterKey = JSON.stringify(filterParams);

  // Any filter changing snaps back to page 1 — a stale page 5 after a
  // search narrows the result set down to one page would just show "no
  // results" even though there are matches on page 1.
  useEffect(() => {
    setPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/leads/paged", { params: { page, pageSize, ...filterParams } });
      setRows(data.rows);
      setTotal(data.total);
    } catch {
      router.push("/login");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, filterKey]);

  const loadStats = async () => {
    try {
      const { data } = await api.get("/leads/stats");
      setStats(data);
    } catch {}
  };

  // Kanban shows every matching card grouped by stage — it can't work off
  // just one page, so it's fetched separately (and only) when that view is
  // actually open, instead of the table view paying for it up front.
  useEffect(() => {
    if (view !== "kanban") return;
    setKanbanLoading(true);
    api
      .get("/leads/filtered-all", { params: filterParams })
      .then((r) => setKanbanLeads(r.data))
      .catch(() => {})
      .finally(() => setKanbanLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, filterKey]);

  const openAdd = () => {
    setEditLead(null);
    setFocusFollowUp(false);
    setModal(true);
  };
  const openEdit = (l) => {
    setEditLead(l);
    setFocusFollowUp(false);
    setModal(true);
  };
  const closeModal = () => {
    setModal(false);
    setEditLead(null);
    setFocusFollowUp(false);
  };

  const saveLead = async (form) => {
    const wasConverted =
      editLead?.stage !== "Converted" && form.stage === "Converted";
    if (editLead?.id) await api.put(`/leads/${editLead.id}`, form);
    else await api.post("/leads", form);
    closeModal();
    load();
    loadStats();
    if (wasConverted) showToast("✓ Lead converted! Added to Customers.");
  };

  const deleteLead = async (id) => {
    const ok = await confirmDialog({
      title: "Delete Lead",
      message: "This lead will be moved to Trash — you can restore it later if this was a mistake.",
      confirmLabel: "Delete Lead",
      danger: true,
      onConfirm: async () => {
        setDeleting(id);
        await api.delete(`/leads/${id}`);
      },
    });
    setDeleting(null);
    if (ok) { load(); loadStats(); }
  };

  const changeStage = async (lead, stage) => {
    const wasConverted = lead.stage !== "Converted" && stage === "Converted";
    await api.put(`/leads/${lead.id}`, { ...lead, stage });
    load();
    loadStats();
    if (wasConverted) showToast("✓ Lead converted! Added to Customers.");
  };

  const changeAssignee = async (lead, assigned_to) => {
    await api.put(`/leads/${lead.id}`, {
      ...lead,
      assigned_to: assigned_to || null,
    });
    load();
  };

  const openFulfill = (lead) => setFulfillLead(lead);
  const closeFulfill = () => setFulfillLead(null);
  const saveFulfillment = async (form) => {
    const { data } = await api.post(`/leads/${fulfillLead.id}/fulfill-order`, form);
    closeFulfill();
    showToast(`✓ Order saved for "${form.name}".`);
    return data;
  };

  // Checkbox helpers
  const toggleSelect = (id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Selects only the rows on the CURRENT page, matching what's actually
  // visible/checked-able on screen — not every lead matching the filters
  // across all pages, which was surprising when a filter matched
  // thousands of rows (the header checkbox selecting all 2147 leads at
  // once instead of the 25 on screen).
  const toggleSelectAll = () => {
    const pageIds = rows.map((r) => r.id);
    const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
    if (allPageSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(pageIds));
    }
  };

  const clearSelection = () => {
    setSelected(new Set());
    setBulkAssignTo(NO_ASSIGN_CHANGE);
    setBulkStageTo("");
    setBulkCategoryTo(NO_CATEGORY_CHANGE);
  };

  const wantsAssignChange = bulkAssignTo !== NO_ASSIGN_CHANGE;
  const wantsStageChange = !!bulkStageTo;
  const wantsCategoryChange = bulkCategoryTo !== NO_CATEGORY_CHANGE;

  const bulkApply = async () => {
    if (selected.size === 0 || (!wantsAssignChange && !wantsStageChange && !wantsCategoryChange)) return;
    setBulkApplying(true);
    try {
      const ids = Array.from(selected);
      const results = [];
      if (wantsAssignChange) {
        const { data } = await api.put("/leads/bulk-assign", {
          lead_ids: ids,
          assigned_to: bulkAssignTo || null,
        });
        results.push(`${data.updated} assigned`);
      }
      if (wantsStageChange) {
        const { data } = await api.put("/leads/bulk-stage", {
          lead_ids: ids,
          stage: bulkStageTo,
        });
        results.push(`${data.updated} moved to "${bulkStageTo}"`);
      }
      if (wantsCategoryChange) {
        const { data } = await api.put("/leads/bulk-category", {
          lead_ids: ids,
          category_id: bulkCategoryTo || null,
        });
        results.push(`${data.updated} categorised`);
      }
      showToast(`✓ ${results.join(" · ")}`);
      clearSelection();
      load();
      loadStats();
    } catch {
      showToast("Failed to apply changes. Please try again.", "error");
    } finally {
      setBulkApplying(false);
    }
  };

  const bulkDelete = async () => {
    if (selected.size === 0) return;
    const count = selected.size;
    await confirmDialog({
      title: "Delete Leads",
      message: `${count} selected lead${count !== 1 ? "s" : ""} will be moved to Trash — you can restore them later if this was a mistake.`,
      confirmLabel: `Delete ${count} Lead${count !== 1 ? "s" : ""}`,
      danger: true,
      onConfirm: async () => {
        setBulkDeleting(true);
        const { data } = await api.delete("/leads/bulk", {
          data: { lead_ids: Array.from(selected) },
        });
        showToast(`✓ ${data.deleted} lead${data.deleted !== 1 ? "s" : ""} moved to Trash.`);
        clearSelection();
        load();
        loadStats();
      },
    });
    setBulkDeleting(false);
  };

  // With a manual selection, exports exactly those leads (checkbox-driven
  // "Export Selected"). With nothing selected, exports every lead matching
  // the current filters instead — e.g. arriving here from the Team Lead
  // Report's "Lost" card (stage=Lost in the URL) and exporting all of them
  // without having to select hundreds of rows across pages by hand.
  const exportSelected = async () => {
    setExporting(true);
    try {
      const res = await api.get("/leads/export-excel", {
        params:
          selected.size > 0
            ? { lead_ids: Array.from(selected).join(",") }
            : filterParams,
        responseType: "blob",
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement("a");
      a.href = url;
      a.download = `leads-export-${new Date().toISOString().split("T")[0]}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      showToast(e?.response?.data?.error || "Failed to export leads. Please try again.", "error");
    }
    setExporting(false);
  };

  const resetToFresh = async () => {
    if (selected.size === 0) return;
    const count = selected.size;
    await confirmDialog({
      title: "Convert to Fresh Lead",
      message: `This clears assignment, follow-up date, notes and call history on ${count} selected lead${count !== 1 ? "s" : ""} — they'll look exactly like brand-new leads, ready to assign again. This cannot be undone. Any already-Converted leads in the selection are skipped.`,
      confirmLabel: `Convert ${count} Lead${count !== 1 ? "s" : ""}`,
      danger: true,
      onConfirm: async () => {
        setResettingFresh(true);
        const { data } = await api.put("/leads/bulk-reset-fresh", {
          lead_ids: Array.from(selected),
        });
        const msg = data.skipped > 0
          ? `✓ ${data.updated} lead${data.updated !== 1 ? "s" : ""} reset to fresh · ${data.skipped} already-Converted skipped`
          : `✓ ${data.updated} lead${data.updated !== 1 ? "s" : ""} reset to fresh`;
        showToast(msg);
        clearSelection();
        load();
        loadStats();
      },
    });
    setResettingFresh(false);
  };

  const overdueCount = stats?.overdue ?? 0;

  const hasFilters =
    search || stageF || platformF || dateF || assigneeF || dateFrom || dateTo || categoryF;

  return (
    <div style={{ padding: "28px 32px" }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          marginBottom: 24,
        }}
      >
        <div>
          <h1
            style={{
              fontFamily: "var(--font-main)",
              fontSize: 22,
              fontWeight: 700,
              color: "var(--text-primary)",
            }}
          >
            Leads
          </h1>
          <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 4 }}>
            {stats?.total ?? 0} total lead{(stats?.total ?? 0) !== 1 ? "s" : ""}
            {overdueCount > 0 && (
              <span style={{ color: "var(--danger)", marginLeft: 10 }}>
                • {overdueCount} overdue
              </span>
            )}
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              display: "flex",
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: 3,
            }}
          >
            {["table", "kanban"].map((v) => (
              <button
                key={v}
                onClick={() => setView(v)}
                style={{
                  padding: "6px 14px",
                  borderRadius: 6,
                  border: "none",
                  background:
                    view === v ? "var(--gradient-accent)" : "transparent",
                  color: view === v ? "#fff" : "var(--text-secondary)",
                  fontSize: 12,
                  fontWeight: 600,
                  fontFamily: "var(--font-main)",
                  cursor: "pointer",
                  textTransform: "capitalize",
                }}
              >
                {v}
              </button>
            ))}
          </div>
          <button
            onClick={exportSelected}
            disabled={exporting}
            title={selected.size > 0 ? `Export ${selected.size} selected lead${selected.size !== 1 ? "s" : ""}` : "Export every lead matching the current filters"}
            style={{
              background: "transparent",
              color: "var(--text-secondary)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: "9px 16px",
              fontFamily: "var(--font-main)",
              fontWeight: 600,
              fontSize: 13,
              cursor: exporting ? "not-allowed" : "pointer",
              opacity: exporting ? 0.6 : 1,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            ⬇ {exporting ? "Exporting…" : selected.size > 0 ? `Export (${selected.size})` : "Export"}
          </button>
          {isOwnerUser(user) && (
            <button
              onClick={() => router.push("/leads/trash")}
              style={{
                background: "transparent",
                color: "var(--text-secondary)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: "9px 16px",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
                fontSize: 13,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Trash2 size={15} /> Trash
            </button>
          )}
          {canBulkUpload && (
            <button
              onClick={() => setBulkOpen(true)}
              style={{
                background: "var(--bg-card)",
                color: "var(--teal-light)",
                border: "1px solid var(--teal)",
                borderRadius: "var(--radius-sm)",
                padding: "9px 16px",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
                fontSize: 13,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Upload size={15} /> Bulk Upload
            </button>
          )}
          <button
            onClick={openAdd}
            style={{
              background: "var(--gradient-accent)",
              color: "#fff",
              border: "none",
              borderRadius: "var(--radius-sm)",
              padding: "9px 18px",
              fontFamily: "var(--font-main)",
              fontWeight: 600,
              fontSize: 13,
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: 6,
              boxShadow: "var(--shadow-glow)",
            }}
          >
            <Plus size={16} /> Add Lead
          </button>
        </div>
      </div>

      {/* Filters */}
      <div
        style={{
          display: "flex",
          gap: 10,
          marginBottom: 20,
          flexWrap: "wrap",
          background: "var(--bg-card)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-md)",
          padding: "14px 18px",
          alignItems: "stretch",
          boxShadow: "var(--shadow-sm)",
        }}
      >
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="🔍  Search by name, phone, message, notes..."
          style={{
            flex: 1,
            minWidth: 220,
            padding: "10px 14px",
            background: "var(--bg-input)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            color: "var(--text-primary)",
            fontSize: 14,
            outline: "none",
            fontFamily: "var(--font-main)",
          }}
        />
        <select
          value={stageF}
          onChange={(e) => setStageF(e.target.value)}
          style={selStyle}
        >
          <option value="">All Stages</option>
          {(dynamicStages.length
            ? dynamicStages
            : FALLBACK_STAGES.map((n) => ({ name: n }))
          ).map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          value={platformF}
          onChange={(e) => setPlatformF(e.target.value)}
          style={selStyle}
        >
          <option value="">All Platforms</option>
          {platformOptions.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <select
          value={dateF}
          onChange={(e) => setDateF(e.target.value)}
          style={selStyle}
        >
          <option value="">All Dates</option>
          <option value="overdue">Overdue</option>
          <option value="today">Due Today</option>
        </select>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: "var(--bg-input)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "0 12px",
          }}
        >
          <Calendar
            size={14}
            style={{ color: "var(--text-muted)", flexShrink: 0 }}
          />
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            max={dateTo || undefined}
            title="Added from"
            style={dateInputStyle}
          />
          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>–</span>
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            min={dateFrom || undefined}
            title="Added until"
            style={dateInputStyle}
          />
          {(dateFrom || dateTo) && (
            <button
              onClick={() => {
                setDateFrom("");
                setDateTo("");
              }}
              title="Clear date range"
              style={{
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 13,
                padding: "4px 0 4px 2px",
                lineHeight: 1,
                flexShrink: 0,
              }}
            >
              ✕
            </button>
          )}
        </div>
        {canAssign && employees.length > 0 && (
          <select
            value={assigneeF}
            onChange={(e) => setAssigneeF(e.target.value)}
            style={selStyle}
          >
            <option value="">All Assignees</option>
            <option value="__unassigned__">Unassigned</option>
            {employees.map((e) => (
              <option key={e.id} value={String(e.id)}>
                {e.name}
              </option>
            ))}
          </select>
        )}
        {categories.length > 0 && (
          <select
            value={categoryF}
            onChange={(e) => setCategoryF(e.target.value)}
            style={selStyle}
          >
            <option value="">All Categories</option>
            <option value="__uncategorized__">Uncategorised</option>
            {categories.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </select>
        )}
        {hasFilters && (
          <button
            onClick={() => {
              setSearch("");
              setStageF("");
              setPlatformF("");
              setDateF("");
              setAssigneeF("");
              setDateFrom("");
              setDateTo("");
              setCategoryF("");
            }}
            style={{
              padding: "10px 16px",
              background: "transparent",
              border: "1px solid var(--border)",
              borderRadius: 8,
              color: "var(--text-muted)",
              fontSize: 13,
              cursor: "pointer",
              fontFamily: "var(--font-main)",
              fontWeight: 500,
            }}
          >
            ✕ Clear
          </button>
        )}
      </div>

      {/* Bulk assign bar */}
      {canAssign && selected.size > 0 && (
        <div
          style={{
            position: "fixed",
            bottom: 24,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 200,
            background: "var(--bg-surface)",
            border: "1px solid var(--teal)",
            borderRadius: 12,
            padding: "12px 20px",
            display: "flex",
            alignItems: "center",
            gap: 14,
            boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
            fontFamily: "var(--font-main)",
          }}
        >
          <span
            style={{
              fontWeight: 700,
              fontSize: 13,
              color: "var(--teal-light)",
            }}
          >
            {selected.size} lead{selected.size !== 1 ? "s" : ""} selected
          </span>
          <div style={{ width: 1, height: 20, background: "var(--border)" }} />
          <select
            value={bulkAssignTo}
            onChange={(e) => setBulkAssignTo(e.target.value)}
            style={{
              padding: "7px 12px",
              background: "var(--bg-input)",
              border: "1px solid var(--border)",
              borderRadius: 7,
              color: "var(--text-primary)",
              fontSize: 13,
              fontFamily: "var(--font-main)",
              outline: "none",
              cursor: "pointer",
              minWidth: 150,
            }}
          >
            <option value={NO_ASSIGN_CHANGE}>Assignee: no change</option>
            <option value="">Unassign</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
          <select
            value={bulkStageTo}
            onChange={(e) => setBulkStageTo(e.target.value)}
            style={{
              padding: "7px 12px",
              background: "var(--bg-input)",
              border: "1px solid var(--border)",
              borderRadius: 7,
              color: "var(--text-primary)",
              fontSize: 13,
              fontFamily: "var(--font-main)",
              outline: "none",
              cursor: "pointer",
              minWidth: 150,
            }}
          >
            <option value="">Stage: no change</option>
            {(dynamicStages.length
              ? dynamicStages
              : FALLBACK_STAGES.map((n) => ({ name: n }))
            ).map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
          {isOwnerUser(user) && categories.length > 0 && (
            <select
              value={bulkCategoryTo}
              onChange={(e) => setBulkCategoryTo(e.target.value)}
              style={{
                padding: "7px 12px",
                background: "var(--bg-input)",
                border: "1px solid var(--border)",
                borderRadius: 7,
                color: "var(--text-primary)",
                fontSize: 13,
                fontFamily: "var(--font-main)",
                outline: "none",
                cursor: "pointer",
                minWidth: 150,
              }}
            >
              <option value={NO_CATEGORY_CHANGE}>Category: no change</option>
              <option value="">Uncategorise</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <button
            onClick={bulkApply}
            disabled={bulkApplying || (!wantsAssignChange && !wantsStageChange && !wantsCategoryChange)}
            style={{
              background: "var(--gradient-accent)",
              color: "#fff",
              border: "none",
              borderRadius: 7,
              padding: "8px 18px",
              fontSize: 13,
              fontWeight: 600,
              cursor:
                bulkApplying || (!wantsAssignChange && !wantsStageChange && !wantsCategoryChange)
                  ? "not-allowed"
                  : "pointer",
              opacity: bulkApplying || (!wantsAssignChange && !wantsStageChange && !wantsCategoryChange) ? 0.7 : 1,
              fontFamily: "var(--font-main)",
            }}
          >
            {bulkApplying ? "Applying…" : "Submit"}
          </button>
          <div style={{ width: 1, height: 20, background: "var(--border)" }} />
          {hasPlanFeature("automation") && (
            <button
              onClick={() => setSendModalOpen(true)}
              style={{
                background: "transparent",
                border: "1px solid var(--teal)",
                borderRadius: 7,
                padding: "8px 16px",
                fontSize: 13,
                fontWeight: 600,
                color: "var(--teal)",
                cursor: "pointer",
                fontFamily: "var(--font-main)",
              }}
            >
              📣 Message Selected
            </button>
          )}
          <button
            onClick={exportSelected}
            disabled={exporting}
            style={{
              background: "transparent",
              border: "1px solid var(--teal)",
              borderRadius: 7,
              padding: "8px 16px",
              fontSize: 13,
              fontWeight: 600,
              color: "var(--teal)",
              cursor: exporting ? "not-allowed" : "pointer",
              opacity: exporting ? 0.7 : 1,
              fontFamily: "var(--font-main)",
            }}
          >
            {exporting ? "Exporting…" : "⬇ Export Selected"}
          </button>
          {isOwnerUser(user) && (
            <button
              onClick={resetToFresh}
              disabled={resettingFresh}
              title="Clears assignment, follow-up date, notes and call history — makes these leads look brand-new again"
              style={{
                background: "transparent",
                border: "1px solid var(--warn)",
                borderRadius: 7,
                padding: "8px 16px",
                fontSize: 13,
                fontWeight: 600,
                color: "var(--warn)",
                cursor: resettingFresh ? "not-allowed" : "pointer",
                opacity: resettingFresh ? 0.7 : 1,
                fontFamily: "var(--font-main)",
              }}
            >
              {resettingFresh ? "Converting…" : "↺ Convert to Fresh Lead"}
            </button>
          )}
          <button
            onClick={bulkDelete}
            disabled={bulkDeleting}
            style={{
              background: "transparent",
              border: "1px solid var(--danger)",
              borderRadius: 7,
              padding: "8px 16px",
              fontSize: 13,
              fontWeight: 600,
              color: "var(--danger)",
              cursor: bulkDeleting ? "not-allowed" : "pointer",
              opacity: bulkDeleting ? 0.7 : 1,
              fontFamily: "var(--font-main)",
            }}
          >
            {bulkDeleting ? "Deleting…" : "Delete Selected"}
          </button>
          <button
            onClick={clearSelection}
            style={{
              background: "transparent",
              border: "1px solid var(--border)",
              borderRadius: 7,
              padding: "8px 14px",
              fontSize: 13,
              color: "var(--text-muted)",
              cursor: "pointer",
              fontFamily: "var(--font-main)",
            }}
          >
            ✕ Cancel
          </button>
        </div>
      )}

      {/* Table or Kanban */}
      {view === "kanban" ? (
        kanbanLoading ? (
          <div
            style={{
              padding: 48,
              textAlign: "center",
              color: "var(--text-muted)",
            }}
          >
            Loading leads...
          </div>
        ) : (
          <KanbanBoard
            leads={kanbanLeads}
            stages={dynamicStages}
            categories={categories}
            onStageChange={(lead, stage) => changeStage(lead, stage)}
            onEdit={openEdit}
            employeeNames={employeeNames}
            currentUserId={user?.id}
          />
        )
      ) : (
        <div
          style={{
            background: "var(--bg-card)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            overflow: "hidden",
            boxShadow: "var(--shadow-sm)",
          }}
        >
          {loading ? (
            <div
              style={{
                padding: 48,
                textAlign: "center",
                color: "var(--text-muted)",
              }}
            >
              Loading leads...
            </div>
          ) : rows.length === 0 ? (
            <div style={{ padding: 48, textAlign: "center" }}>
              <div style={{ fontSize: 32, marginBottom: 12 }}>📭</div>
              <div
                style={{
                  color: "var(--text-secondary)",
                  fontFamily: "var(--font-main)",
                  fontWeight: 600,
                  marginBottom: 6,
                }}
              >
                {stats?.total === 0 ? "No leads yet" : "No matching leads"}
              </div>
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                {stats?.total === 0
                  ? 'Click "+ Add Lead" to get started'
                  : "Try adjusting your filters"}
              </div>
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  minWidth: 900,
                }}
              >
                <thead>
                  <tr style={{ background: "var(--bg-surface)" }}>
                    {canAssign && (
                      <th style={thStyle}>
                        <input
                          type="checkbox"
                          checked={
                            rows.length > 0 &&
                            rows.every((r) => selected.has(r.id))
                          }
                          onChange={toggleSelectAll}
                          style={{
                            cursor: "pointer",
                            accentColor: "var(--teal)",
                          }}
                        />
                      </th>
                    )}
                    {[
                      "#",
                      "Name & Link",
                      "Phone",
                      "Platform",
                      "Stage",
                      "Assigned",
                      "Last Message",
                      "Follow-up",
                      "Notes",
                      "Actions",
                    ].map((h) => (
                      <th key={h} style={thStyle}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((lead, i) => {
                    const over =
                      isOverdue(lead.follow_up_date) &&
                      !["CLOSED", "LOST", "CONVERTED"].includes((lead.stage || "").toUpperCase());
                    const tod = isToday(lead.follow_up_date);
                    const sc = stageStyle(lead.stage, dynamicStages);
                    const isSelected = selected.has(lead.id);
                    return (
                      <tr
                        key={lead.id}
                        style={{
                          background: isSelected
                            ? "var(--teal-dim)"
                            : over
                              ? "rgba(224,82,82,0.04)"
                              : "transparent",
                          borderBottom: "1px solid var(--border)",
                          transition: "background 0.15s",
                        }}
                        onMouseEnter={(e) => {
                          if (!isSelected)
                            e.currentTarget.style.background =
                              "var(--bg-hover)";
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = isSelected
                            ? "var(--teal-dim)"
                            : over
                              ? "rgba(224,82,82,0.04)"
                              : "transparent";
                        }}
                      >
                        {/* Checkbox */}
                        {canAssign && (
                          <td
                            style={{ padding: "12px 14px" }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelect(lead.id)}
                              style={{
                                cursor: "pointer",
                                accentColor: "var(--teal)",
                              }}
                            />
                          </td>
                        )}

                        {/* # */}
                        <td
                          style={{
                            padding: "12px 14px",
                            color: "var(--text-muted)",
                            fontSize: 12,
                          }}
                        >
                          {(page - 1) * pageSize + i + 1}
                        </td>

                        {/* Name & Link */}
                        <td style={{ padding: "12px 14px" }}>
                          <div
                            style={{
                              fontFamily: "var(--font-main)",
                              fontWeight: 600,
                              fontSize: 13,
                              color: "var(--text-primary)",
                            }}
                          >
                            {lead.name}
                          </div>
                          {lead.category_id && categoryById[lead.category_id] && (
                            <span
                              style={{
                                display: "inline-block",
                                fontSize: 10,
                                fontWeight: 700,
                                color: categoryById[lead.category_id].color,
                                background: categoryById[lead.category_id].color + "22",
                                borderRadius: 10,
                                padding: "1px 7px",
                                marginTop: 3,
                                fontFamily: "var(--font-main)",
                              }}
                            >
                              {categoryById[lead.category_id].name}
                            </span>
                          )}
                          {lead.platform_link ? (
                            <a
                              href={lead.platform_link}
                              target="_blank"
                              rel="noreferrer"
                              style={{
                                fontSize: 11,
                                color: "var(--teal)",
                                display: "block",
                                marginTop: 2,
                              }}
                            >
                              {lead.platform_link
                                .replace("https://", "")
                                .substring(0, 30)}
                              {lead.platform_link.length > 33 ? "…" : ""}
                            </a>
                          ) : (
                            <span
                              style={{
                                fontSize: 11,
                                color: "var(--text-muted)",
                              }}
                            >
                              No link
                            </span>
                          )}
                        </td>

                        {/* Phone */}
                        <td
                          style={{ padding: "12px 14px", whiteSpace: "nowrap" }}
                        >
                          {lead.phone ? (
                            <a
                              href={`tel:${lead.phone}`}
                              style={{
                                fontSize: 12,
                                color: "var(--teal-light)",
                                fontFamily: "var(--font-main)",
                                textDecoration: "none",
                              }}
                            >
                              {lead.phone}
                            </a>
                          ) : (
                            <span
                              style={{
                                fontSize: 12,
                                color: "var(--text-muted)",
                              }}
                            >
                              —
                            </span>
                          )}
                        </td>

                        {/* Platform */}
                        <td style={{ padding: "12px 14px" }}>
                          <span
                            style={{
                              background: "rgba(91,163,217,0.13)",
                              color: "var(--blue)",
                              borderRadius: 5,
                              padding: "3px 8px",
                              fontSize: 11,
                              fontWeight: 600,
                            }}
                          >
                            {lead.platform}
                          </span>
                        </td>

                        {/* Stage dropdown */}
                        <td
                          style={{ padding: "12px 14px" }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <select
                            value={lead.stage}
                            onChange={(e) => changeStage(lead, e.target.value)}
                            style={{
                              background: sc.bg,
                              color: sc.color,
                              border: `1px solid ${sc.color}44`,
                              borderRadius: 20,
                              padding: "3px 10px",
                              fontSize: 11,
                              fontWeight: 700,
                              fontFamily: "var(--font-main)",
                              cursor: "pointer",
                              outline: "none",
                            }}
                          >
                            {(dynamicStages.length
                              ? dynamicStages
                              : FALLBACK_STAGES.map((n) => ({ name: n }))
                            ).map((s) => (
                              <option key={s.name} value={s.name}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        </td>

                        {/* Assigned employee */}
                        <td
                          style={{ padding: "12px 14px", fontSize: 12 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {canAssign ? (
                            <select
                              value={lead.assigned_to || ""}
                              onChange={(e) =>
                                changeAssignee(lead, e.target.value)
                              }
                              title={
                                lead.assigned_to
                                  ? employeeNames[lead.assigned_to]
                                  : "Unassigned"
                              }
                              style={{
                                background: lead.assigned_to
                                  ? "var(--teal-dim)"
                                  : "var(--bg-input)",
                                color: lead.assigned_to
                                  ? "var(--teal-light)"
                                  : "var(--text-muted)",
                                border: "1px solid var(--border)",
                                borderRadius: 6,
                                padding: "4px 22px 4px 8px",
                                fontSize: 11,
                                fontWeight: 600,
                                fontFamily: "var(--font-main)",
                                cursor: "pointer",
                                outline: "none",
                                width: 150,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <option value="">Unassigned</option>
                              {employees.map((emp) => (
                                <option key={emp.id} value={emp.id}>
                                  {emp.name}
                                </option>
                              ))}
                            </select>
                          ) : lead.assigned_to ? (
                            <span
                              style={{
                                color: "var(--teal-light)",
                                background: "var(--teal-dim)",
                                borderRadius: 6,
                                padding: "2px 8px",
                                fontSize: 11,
                                fontWeight: 600,
                              }}
                            >
                              {employeeNames[lead.assigned_to] ||
                                (lead.assigned_to === user?.id
                                  ? "You"
                                  : "Assigned")}
                            </span>
                          ) : (
                            <span style={{ color: "var(--text-muted)" }}>
                              Unassigned
                            </span>
                          )}
                        </td>

                        {/* Last Message */}
                        <td
                          style={{
                            padding: "12px 14px",
                            fontSize: 12,
                            color: "var(--text-secondary)",
                            maxWidth: 180,
                          }}
                        >
                          <div
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={lead.last_message}
                          >
                            {lead.last_message || (
                              <span style={{ color: "var(--text-muted)" }}>
                                —
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Follow-up Date */}
                        <td
                          style={{
                            padding: "12px 14px",
                            whiteSpace: "nowrap",
                            fontSize: 12,
                          }}
                        >
                          {lead.follow_up_date ? (
                            <span
                              style={{
                                color: over
                                  ? "var(--danger)"
                                  : tod
                                    ? "var(--warn)"
                                    : "var(--text-secondary)",
                                fontWeight: over || tod ? 700 : 400,
                              }}
                            >
                              {over ? "⚠ " : tod ? "● " : ""}
                              {fmtDate(lead.follow_up_date)}
                            </span>
                          ) : (
                            <span style={{ color: "var(--text-muted)" }}>
                              —
                            </span>
                          )}
                        </td>

                        {/* Notes */}
                        <td
                          style={{
                            padding: "12px 14px",
                            fontSize: 12,
                            color: "var(--text-secondary)",
                            maxWidth: 160,
                          }}
                        >
                          <div
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={lead.notes}
                          >
                            {lead.notes || (
                              <span style={{ color: "var(--text-muted)" }}>
                                —
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Actions */}
                        <td style={{ padding: "12px 14px" }}>
                          <div style={{ display: "flex", gap: 6 }}>
                            {lead.phone && hasPlanFeature("automation") && (
                              <button
                                onClick={() => setChatLead(lead)}
                                style={{
                                  background: "transparent",
                                  border: "1px solid var(--teal)",
                                  borderRadius: 6,
                                  padding: "5px 10px",
                                  color: "var(--teal)",
                                  fontSize: 11,
                                  cursor: "pointer",
                                  fontFamily: "var(--font-main)",
                                  fontWeight: 600,
                                  whiteSpace: "nowrap",
                                }}
                              >
                                💬 Chat
                              </button>
                            )}
                            <button
                              onClick={() => openEdit(lead)}
                              style={{
                                background: "transparent",
                                border: "1px solid var(--border)",
                                borderRadius: 6,
                                padding: "5px 10px",
                                color: "var(--teal)",
                                fontSize: 11,
                                cursor: "pointer",
                                fontFamily: "var(--font-main)",
                                fontWeight: 600,
                              }}
                              onMouseEnter={(e) =>
                                (e.currentTarget.style.borderColor =
                                  "var(--teal)")
                              }
                              onMouseLeave={(e) =>
                                (e.currentTarget.style.borderColor =
                                  "var(--border)")
                              }
                            >
                              Edit
                            </button>
                            {fulfillmentStage && lead.stage === fulfillmentStage && (
                              <button
                                onClick={() => openFulfill(lead)}
                                style={{
                                  background: "transparent",
                                  border: "1px solid var(--success)",
                                  borderRadius: 6,
                                  padding: "5px 10px",
                                  color: "var(--success)",
                                  fontSize: 11,
                                  cursor: "pointer",
                                  fontFamily: "var(--font-main)",
                                  fontWeight: 600,
                                  whiteSpace: "nowrap",
                                }}
                              >
                                📦 Fulfill Order
                              </button>
                            )}
                            <button
                              onClick={() => deleteLead(lead.id)}
                              disabled={deleting === lead.id}
                              style={{
                                background: "transparent",
                                border: "1px solid var(--border)",
                                borderRadius: 6,
                                padding: "5px 10px",
                                color: "var(--danger)",
                                fontSize: 11,
                                cursor: "pointer",
                                fontFamily: "var(--font-main)",
                                fontWeight: 600,
                                opacity: deleting === lead.id ? 0.5 : 1,
                              }}
                              onMouseEnter={(e) =>
                                (e.currentTarget.style.borderColor =
                                  "var(--danger)")
                              }
                              onMouseLeave={(e) =>
                                (e.currentTarget.style.borderColor =
                                  "var(--border)")
                              }
                            >
                              {deleting === lead.id ? "…" : "Del"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {!loading && total > 0 && view === "table" && (
        <Pagination page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} total={total} />
      )}

      {!loading && total > 0 && view === "table" && (
        <div
          style={{
            marginTop: 12,
            fontSize: 12,
            color: "var(--text-muted)",
            textAlign: "right",
          }}
        >
          Showing {total} of {stats?.total ?? 0} leads
          {selected.size > 0 && (
            <span
              style={{
                color: "var(--teal-light)",
                marginLeft: 10,
                fontWeight: 600,
              }}
            >
              • {selected.size} selected
            </span>
          )}
        </div>
      )}

      {modalOpen && (
        <LeadModal
          lead={editLead}
          employees={employees}
          stages={dynamicStages}
          categories={categories}
          onClose={closeModal}
          onSave={saveLead}
          focusFollowUp={focusFollowUp}
        />
      )}
      {bulkOpen && (
        <BulkUploadModal
          onClose={() => setBulkOpen(false)}
          onSuccess={() => {
            load();
            loadStats();
          }}
        />
      )}
      {fulfillLead && (
        <OrderFulfillmentModal
          lead={fulfillLead}
          onClose={closeFulfill}
          onSave={saveFulfillment}
        />
      )}
      {chatLead && (
        <WhatsAppChatModal lead={chatLead} onClose={() => setChatLead(null)} />
      )}
      {sendModalOpen && (
        <SendToSelectedModal
          customerIds={Array.from(selected)}
          target="leads"
          onClose={() => setSendModalOpen(false)}
          onSent={(campaign) => {
            showToast(`Sent! ${campaign.sent_count} delivered, ${campaign.failed_count} failed, out of ${campaign.recipient_count} recipients.`);
            clearSelection();
          }}
        />
      )}
    </div>
  );
}

export default function LeadsPage() {
  return (
    <Suspense
      fallback={
        <div
          style={{
            padding: 48,
            textAlign: "center",
            color: "var(--text-muted)",
          }}
        >
          Loading leads...
        </div>
      }
    >
      <LeadsContent />
    </Suspense>
  );
}

const thStyle = {
  padding: "12px 14px",
  textAlign: "left",
  fontSize: 11,
  color: "var(--text-muted)",
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  borderBottom: "1px solid var(--border)",
  fontFamily: "var(--font-main)",
  whiteSpace: "nowrap",
};

const selStyle = {
  padding: "10px 14px",
  background: "var(--bg-input)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  color: "var(--text-primary)",
  fontSize: 14,
  outline: "none",
  cursor: "pointer",
  fontFamily: "var(--font-main)",
  minWidth: 140,
};

const dateInputStyle = {
  padding: "10px 2px",
  background: "transparent",
  border: "none",
  color: "var(--text-primary)",
  fontSize: 13,
  outline: "none",
  cursor: "pointer",
  fontFamily: "var(--font-main)",
  width: 118,
};
