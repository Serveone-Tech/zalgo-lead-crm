"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import api, { formatCurrency, refreshUser } from "../../../lib/api";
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

export default function TrashPage() {
  const router = useRouter();
  const [tab, setTab] = useState("orders"); // orders | customers
  const [orders, setOrders] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [restoring, setRestoring] = useState(null);
  const confirmDialog = useConfirmDialog();

  useEffect(() => {
    if (!localStorage.getItem("crm_token")) {
      router.push("/login");
      return;
    }
    const cached = localStorage.getItem("crm_user");
    if (cached) setUser(JSON.parse(cached));
    refreshUser().then((fresh) => {
      if (fresh) {
        setUser(fresh);
        // Non-owners can't see Trash at all — bounce them out rather than
        // showing an empty/broken page.
        if (!isOwnerUser(fresh)) router.push("/customers");
      }
    });
    loadOrders();
    loadCustomers();
  }, []);

  const loadOrders = async () => {
    try {
      const { data } = await api.get("/customers/trash/orders");
      setOrders(data);
    } catch {
      router.push("/customers");
    } finally {
      setLoading(false);
    }
  };

  const loadCustomers = async () => {
    try {
      const { data } = await api.get("/customers/trash/all");
      setCustomers(data);
    } catch {
      // Trash tab staying empty on a failed fetch is fine — the Orders
      // tab (loaded independently above) still works either way.
    }
  };

  const destroyOrder = async (orderId) => {
    setDeleting(orderId);
    await confirmDialog({
      title: "Delete Order",
      message: "Permanently delete this order? This cannot be undone.",
      confirmLabel: "Delete Permanently",
      danger: true,
      onConfirm: async () => {
        await api.delete(`/customers/trash/orders/${orderId}`);
        loadOrders();
      },
    });
    setDeleting(null);
  };

  const restoreOrder = async (orderId) => {
    setRestoring(orderId);
    try {
      await api.put(`/customers/trash/orders/${orderId}/restore`);
      loadOrders();
    } catch {
      // no-op — leave it in the list so the user can retry
    }
    setRestoring(null);
  };

  const destroyCustomer = async (id) => {
    setDeleting(id);
    await confirmDialog({
      title: "Delete Customer",
      message: "Permanently delete this customer and all their orders? This cannot be undone.",
      confirmLabel: "Delete Permanently",
      danger: true,
      onConfirm: async () => {
        await api.delete(`/customers/trash/${id}`);
        loadCustomers();
      },
    });
    setDeleting(null);
  };

  const restoreCustomer = async (id) => {
    setRestoring(id);
    try {
      await api.put(`/customers/trash/${id}/restore`);
      loadCustomers();
    } catch {
      // no-op — leave it in the list so the user can retry
    }
    setRestoring(null);
  };

  const list = tab === "orders" ? orders : customers;

  return (
    <div style={{ padding: "28px 32px" }}>
      <button
        onClick={() => router.push("/customers")}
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
        Back to Customers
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
        <Trash2 size={22} /> Trash
      </h1>
      <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 20 }}>
        Deleted by any team member land here first — nothing is gone for good until you permanently
        delete it below.
      </p>

      <div style={{ display: "flex", gap: 4, marginBottom: 18, background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 10, padding: 4, width: "fit-content" }}>
        {[
          { k: "orders", l: `Orders (${orders.length})` },
          { k: "customers", l: `Customers (${customers.length})` },
        ].map((t) => (
          <button
            key={t.k}
            onClick={() => setTab(t.k)}
            style={{
              padding: "7px 16px",
              borderRadius: 7,
              border: "none",
              cursor: "pointer",
              fontFamily: "var(--font-main)",
              fontWeight: 600,
              fontSize: 12.5,
              background: tab === t.k ? "var(--teal)" : "transparent",
              color: tab === t.k ? "#fff" : "var(--text-secondary)",
            }}
          >
            {t.l}
          </button>
        ))}
      </div>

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
        ) : list.length === 0 ? (
          <div style={{ padding: 48, textAlign: "center" }}>
            <div style={{ marginBottom: 12, color: "var(--teal)", display: "flex", justifyContent: "center" }}>
              <Trash2 size={36} />
            </div>
            <div
              style={{
                color: "var(--text-secondary)",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
              }}
            >
              Trash is empty
            </div>
          </div>
        ) : tab === "orders" ? (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {orders.map((o) => (
              <div
                key={o.id}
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
                    {formatCurrency(o.amount)} — {o.customer_name}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                    Order placed {fmtDate(o.created_at)} · Deleted {fmtDate(o.deleted_at)}
                  </div>
                  {o.address && (
                    <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                      📍 {o.address} {o.pincode ? `— ${o.pincode}` : ""}
                    </div>
                  )}
                  {o.items?.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                      {o.items.map((it) => (
                        <span
                          key={it.id}
                          style={{
                            fontSize: 11,
                            background: "var(--bg-surface)",
                            border: "1px solid var(--border)",
                            borderRadius: 6,
                            padding: "3px 9px",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {it.name} × {it.quantity}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    onClick={() => restoreOrder(o.id)}
                    disabled={restoring === o.id || deleting === o.id}
                    style={btnRestore(restoring === o.id)}
                  >
                    <RotateCcw size={13} />
                    {restoring === o.id ? "Restoring…" : "Restore"}
                  </button>
                  <button
                    onClick={() => destroyOrder(o.id)}
                    disabled={deleting === o.id || restoring === o.id}
                    style={btnDelete(deleting === o.id)}
                  >
                    {deleting === o.id ? "Deleting…" : "Delete Permanently"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {customers.map((c) => (
              <div
                key={c.id}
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
                    {c.name}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                    {c.phone}{c.email ? ` · ${c.email}` : ""}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                    Added {fmtDate(c.created_at)} · Deleted {fmtDate(c.deleted_at)}
                    {c.assigned_to_name ? ` · Assigned to ${c.assigned_to_name}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    onClick={() => restoreCustomer(c.id)}
                    disabled={restoring === c.id || deleting === c.id}
                    style={btnRestore(restoring === c.id)}
                  >
                    <RotateCcw size={13} />
                    {restoring === c.id ? "Restoring…" : "Restore"}
                  </button>
                  <button
                    onClick={() => destroyCustomer(c.id)}
                    disabled={deleting === c.id || restoring === c.id}
                    style={btnDelete(deleting === c.id)}
                  >
                    {deleting === c.id ? "Deleting…" : "Delete Permanently"}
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

function btnRestore(busy) {
  return {
    padding: "7px 14px",
    borderRadius: 7,
    background: "transparent",
    border: "1px solid var(--teal)",
    color: "var(--teal-light)",
    fontSize: 12,
    fontWeight: 600,
    cursor: busy ? "not-allowed" : "pointer",
    opacity: busy ? 0.5 : 1,
    whiteSpace: "nowrap",
    display: "flex",
    alignItems: "center",
    gap: 6,
  };
}
function btnDelete(busy) {
  return {
    padding: "7px 14px",
    borderRadius: 7,
    background: "transparent",
    border: "1px solid var(--danger)",
    color: "var(--danger)",
    fontSize: 12,
    fontWeight: 600,
    cursor: busy ? "not-allowed" : "pointer",
    opacity: busy ? 0.5 : 1,
    whiteSpace: "nowrap",
  };
}
