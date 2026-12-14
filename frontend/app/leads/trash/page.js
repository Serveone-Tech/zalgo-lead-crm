"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import api, { refreshUser } from "../../../lib/api";
import { isOwnerUser } from "../../../lib/permissions";
import { Trash2, ArrowLeft, RotateCcw } from "lucide-react";
import { useConfirmDialog } from "../../../components/ConfirmDialogProvider";

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export default function LeadsTrashPage() {
  const router = useRouter();
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(null);
  const [restoring, setRestoring] = useState(null);
  const confirmDialog = useConfirmDialog();

  useEffect(() => {
    if (!localStorage.getItem("crm_token")) {
      router.push("/login");
      return;
    }
    refreshUser().then((fresh) => {
      // Non-owners can't see Trash at all — bounce them out rather than
      // showing an empty/broken page.
      if (fresh && !isOwnerUser(fresh)) router.push("/leads");
    });
    load();
  }, []);

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/leads/trash/all");
      setLeads(data);
    } catch {
      router.push("/leads");
    } finally {
      setLoading(false);
    }
  };

  const destroy = async (id) => {
    setDeleting(id);
    await confirmDialog({
      title: "Delete Lead",
      message: "Permanently delete this lead? This cannot be undone.",
      confirmLabel: "Delete Permanently",
      danger: true,
      onConfirm: async () => {
        await api.delete(`/leads/trash/${id}`);
        load();
      },
    });
    setDeleting(null);
  };

  const restore = async (id) => {
    setRestoring(id);
    try {
      await api.put(`/leads/trash/${id}/restore`);
      load();
    } catch {
      // no-op — leave it in the list so the user can retry
    }
    setRestoring(null);
  };

  return (
    <div style={{ padding: "28px 32px" }}>
      <button
        onClick={() => router.push("/leads")}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginBottom: 16,
          background: "transparent",
          border: "none",
          color: "var(--text-muted)",
          fontSize: 13,
          cursor: "pointer",
          fontFamily: "var(--font-main)",
        }}
      >
        <ArrowLeft size={16} />
        Back to Leads
      </button>

      <h1
        style={{
          fontFamily: "var(--font-main)",
          fontSize: 22,
          fontWeight: 700,
          color: "var(--text-primary)",
          display: "flex",
          alignItems: "center",
          gap: 10,
          marginBottom: 4,
        }}
      >
        <Trash2 size={22} /> Lead Trash
      </h1>
      <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 24 }}>
        Leads deleted by any team member land here first — nothing is gone for good until you
        permanently delete it below.
      </p>

      <div
        style={{
          background: "var(--bg-card)",
          border: "1px solid var(--border)",
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        {loading ? (
          <div style={{ padding: 48, textAlign: "center", color: "var(--text-muted)" }}>
            Loading...
          </div>
        ) : leads.length === 0 ? (
          <div style={{ padding: 48, textAlign: "center" }}>
            <div style={{ marginBottom: 12, color: "var(--teal)", display: "flex", justifyContent: "center" }}>
              <Trash2 size={36} />
            </div>
            <div style={{ color: "var(--text-secondary)", fontFamily: "var(--font-main)", fontWeight: 600 }}>
              Trash is empty
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {leads.map((l) => (
              <div
                key={l.id}
                style={{
                  padding: "16px 20px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 13, color: "var(--text-primary)" }}>
                    {l.name || "(No name)"}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                    {l.phone}{l.platform ? ` · ${l.platform}` : ""}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                    Added {fmtDate(l.created_at)} · Deleted {fmtDate(l.deleted_at)}
                    {l.assigned_name ? ` · Assigned to ${l.assigned_name}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    onClick={() => restore(l.id)}
                    disabled={restoring === l.id || deleting === l.id}
                    style={{
                      padding: "7px 14px",
                      borderRadius: 7,
                      background: "transparent",
                      border: "1px solid var(--teal)",
                      color: "var(--teal-light)",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: restoring === l.id ? "not-allowed" : "pointer",
                      opacity: restoring === l.id ? 0.5 : 1,
                      whiteSpace: "nowrap",
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <RotateCcw size={13} />
                    {restoring === l.id ? "Restoring…" : "Restore"}
                  </button>
                  <button
                    onClick={() => destroy(l.id)}
                    disabled={deleting === l.id || restoring === l.id}
                    style={{
                      padding: "7px 14px",
                      borderRadius: 7,
                      background: "transparent",
                      border: "1px solid var(--danger)",
                      color: "var(--danger)",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: deleting === l.id ? "not-allowed" : "pointer",
                      opacity: deleting === l.id ? 0.5 : 1,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {deleting === l.id ? "Deleting…" : "Delete Permanently"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
