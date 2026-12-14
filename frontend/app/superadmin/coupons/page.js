"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import api from "../../../lib/api";
import SuperAdminShell from "../SuperAdminShell";
import { useToast } from "../../../components/ToastProvider";
import { useConfirmDialog } from "../../../components/ConfirmDialogProvider";

const EMPTY = { discount_type: "percent", discount_value: "", billing_cycle: "both" };

const CYCLE_LABELS = { monthly: "Monthly only", yearly: "Yearly only", both: "Monthly or Yearly" };

function buildMessage(coupon) {
  const discountText =
    coupon.discount_type === "percent" ? `${coupon.discount_value}% off` : `₹${coupon.discount_value} off`;
  const cycleText =
    coupon.billing_cycle === "monthly"
      ? "your first month's payment"
      : coupon.billing_cycle === "yearly"
        ? "your first year's payment"
        : "your first payment (monthly or yearly, your choice)";

  return `Hi! As a special offer, here's a discount code for LeadLo CRM:

🏷️ Coupon Code: ${coupon.code}
💸 Discount: ${discountText} on ${cycleText}

How to use it:
1. Log in at lead-management.zalgostore.com
2. Go to Plans and choose the plan + billing cycle you'd like
3. Enter the coupon code at checkout before paying

This code works only once, so please use it when you're ready to subscribe. Let us know if you have any questions!`;
}

export default function SuperAdminCouponsPage() {
  const router = useRouter();
  const [coupons, setCoupons] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [newCoupon, setNewCoupon] = useState(null); // just-created coupon, shown with its ready-made message
  const [copied, setCopied] = useState(false);
  const showToast = useToast();
  const confirmDialog = useConfirmDialog();

  useEffect(() => {
    const user = localStorage.getItem("crm_user");
    if (!user) { router.push("/login"); return; }
    if (JSON.parse(user).role !== "superadmin") { router.push("/dashboard"); return; }
    load();
  }, []);

  const load = async () => {
    setLoading(true);
    try { const { data } = await api.get("/superadmin/coupons"); setCoupons(data); }
    catch {} finally { setLoading(false); }
  };

  const openAdd = () => { setForm(EMPTY); setShowForm(true); };

  const handle = (e) => setForm((f) => ({ ...f, [e.target.name]: e.target.value }));

  const createCoupon = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await api.post("/superadmin/coupons", form);
      showToast("Coupon created!");
      setShowForm(false);
      setNewCoupon(data);
      setCopied(false);
      load();
    } catch (err) {
      showToast(err.response?.data?.error || "Failed", "error");
    }
    setSaving(false);
  };

  const deleteCoupon = async (c) => {
    await confirmDialog({
      title: "Delete Coupon",
      message: `Delete coupon ${c.code}? This can't be undone.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: async () => {
        try {
          await api.delete(`/superadmin/coupons/${c.id}`);
          showToast("Coupon deleted");
          load();
        } catch (err) {
          showToast(err.response?.data?.error || "Failed", "error");
        }
      },
    });
  };

  const copyMessage = async (coupon) => {
    try {
      await navigator.clipboard.writeText(buildMessage(coupon));
      setCopied(true);
      showToast("Message copied — paste it anywhere!");
    } catch {
      showToast("Could not copy — select and copy manually", "error");
    }
  };

  return (
    <SuperAdminShell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 28 }}>
        <div>
          <h1 style={{ fontFamily: "var(--font-main)", fontSize: 22, fontWeight: 700, color: "var(--text-primary)" }}>Coupons</h1>
          <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 4 }}>
            One-time discount codes to hand out to customers asking for a deal
          </p>
        </div>
        <button onClick={openAdd} style={{ background: "var(--teal)", color: "#fff", border: "none", borderRadius: 8, padding: "9px 18px", fontFamily: "var(--font-main)", fontWeight: 600, fontSize: 13, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 16 }}>+</span> New Coupon
        </button>
      </div>

      {loading ? (
        <div style={{ padding: 48, textAlign: "center", color: "var(--text-muted)" }}>Loading...</div>
      ) : coupons.length === 0 ? (
        <div style={{ padding: 48, textAlign: "center", color: "var(--text-muted)", background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12 }}>
          No coupons yet — create one to send a customer a discount code.
        </div>
      ) : (
        <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--border)" }}>
                {["Code", "Discount", "Billing Cycle", "Status", "Created", ""].map((h) => (
                  <th key={h} style={{ textAlign: "left", padding: "10px 16px", fontSize: 11, color: "var(--text-muted)", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.04em" }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {coupons.map((c) => (
                <tr key={c.id} style={{ borderBottom: "1px solid var(--border)" }}>
                  <td style={{ padding: "10px 16px", fontFamily: "monospace", fontSize: 13, fontWeight: 700, color: "var(--text-primary)" }}>{c.code}</td>
                  <td style={{ padding: "10px 16px", fontSize: 13, color: "var(--text-secondary)" }}>
                    {c.discount_type === "percent" ? `${c.discount_value}%` : `₹${c.discount_value}`}
                  </td>
                  <td style={{ padding: "10px 16px", fontSize: 13, color: "var(--text-secondary)" }}>{CYCLE_LABELS[c.billing_cycle]}</td>
                  <td style={{ padding: "10px 16px", fontSize: 12 }}>
                    {c.used_at ? (
                      <span title={c.used_by_email || ""} style={{ background: "rgba(100,100,100,0.2)", color: "#888", borderRadius: 20, padding: "2px 10px" }}>
                        Used{c.used_by_name ? ` by ${c.used_by_name}` : ""}
                      </span>
                    ) : c.is_active ? (
                      <span style={{ background: "var(--teal-dim)", color: "var(--teal-light)", borderRadius: 20, padding: "2px 10px" }}>Available</span>
                    ) : (
                      <span style={{ background: "rgba(100,100,100,0.2)", color: "#888", borderRadius: 20, padding: "2px 10px" }}>Inactive</span>
                    )}
                  </td>
                  <td style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)" }}>{new Date(c.created_at).toLocaleDateString()}</td>
                  <td style={{ padding: "10px 16px", textAlign: "right" }}>
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                      <button onClick={() => { setNewCoupon(c); setCopied(false); }} style={{ padding: "5px 10px", borderRadius: 6, background: "transparent", border: "1px solid var(--border)", color: "var(--teal)", fontSize: 11.5, cursor: "pointer", fontWeight: 600 }}>
                        Get Message
                      </button>
                      {!c.used_at && (
                        <button onClick={() => deleteCoupon(c)} style={{ padding: "5px 10px", borderRadius: 6, background: "transparent", border: "1px solid var(--border)", color: "var(--danger)", fontSize: 11.5, cursor: "pointer" }}>
                          Delete
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create Coupon Modal */}
      {showForm && (
        <div onClick={(e) => { if (e.target === e.currentTarget) setShowForm(false); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.8)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 20 }}>
          <div style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", borderRadius: 14, padding: "26px 24px", width: "100%", maxWidth: 440 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 22 }}>
              <h2 style={{ fontFamily: "var(--font-main)", fontSize: 16, fontWeight: 700, color: "var(--text-primary)" }}>New Coupon</h2>
              <button onClick={() => setShowForm(false)} style={{ background: "none", border: "none", color: "var(--text-muted)", fontSize: 20, cursor: "pointer" }}>✕</button>
            </div>
            <form onSubmit={createCoupon}>
              <Lbl>Discount Type</Lbl>
              <div style={{ display: "flex", gap: 10, marginBottom: 14 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--text-secondary)", cursor: "pointer" }}>
                  <input type="radio" name="discount_type" value="percent" checked={form.discount_type === "percent"} onChange={handle} /> Percentage (%)
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--text-secondary)", cursor: "pointer" }}>
                  <input type="radio" name="discount_type" value="flat" checked={form.discount_type === "flat"} onChange={handle} /> Flat amount (₹)
                </label>
              </div>

              <Lbl>Discount Value</Lbl>
              <input
                name="discount_value" type="number" min="1" step="0.01" required value={form.discount_value} onChange={handle}
                placeholder={form.discount_type === "percent" ? "e.g. 20" : "e.g. 200"}
                style={{ ...inp, marginBottom: 14 }}
              />

              <Lbl>Applies To</Lbl>
              <select name="billing_cycle" value={form.billing_cycle} onChange={handle} style={{ ...inp, marginBottom: 6 }}>
                <option value="both">Monthly or Yearly (customer's choice)</option>
                <option value="monthly">Monthly only</option>
                <option value="yearly">Yearly only</option>
              </select>
              <p style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 20 }}>
                Pick Monthly-only or Yearly-only if the discount was meant for one cycle specifically — it won't be usable on the other.
              </p>

              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                <button type="button" onClick={() => setShowForm(false)} style={{ padding: "9px 18px", borderRadius: 8, background: "transparent", border: "1px solid var(--border)", color: "var(--text-secondary)", fontSize: 13, cursor: "pointer" }}>Cancel</button>
                <button type="submit" disabled={saving} style={{ padding: "9px 20px", borderRadius: 8, background: saving ? "var(--bg-hover)" : "var(--teal)", border: "none", color: "#fff", fontFamily: "var(--font-main)", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>
                  {saving ? "Creating..." : "Create Coupon"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Ready-made message modal */}
      {newCoupon && (
        <div onClick={(e) => { if (e.target === e.currentTarget) setNewCoupon(null); }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.8)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 20 }}>
          <div style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", borderRadius: 14, padding: "26px 24px", width: "100%", maxWidth: 480 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
              <h2 style={{ fontFamily: "var(--font-main)", fontSize: 16, fontWeight: 700, color: "var(--text-primary)" }}>Send this to the customer</h2>
              <button onClick={() => setNewCoupon(null)} style={{ background: "none", border: "none", color: "var(--text-muted)", fontSize: 20, cursor: "pointer" }}>✕</button>
            </div>
            <div style={{ fontFamily: "monospace", fontSize: 13, color: "var(--text-primary)", fontWeight: 700, marginBottom: 12 }}>
              Code: {newCoupon.code}
            </div>
            <textarea
              readOnly
              value={buildMessage(newCoupon)}
              rows={12}
              style={{ ...inp, resize: "vertical", lineHeight: 1.5, marginBottom: 14 }}
              onFocus={(e) => e.target.select()}
            />
            <button
              onClick={() => copyMessage(newCoupon)}
              style={{ width: "100%", padding: "10px", borderRadius: 8, background: copied ? "var(--success)" : "var(--teal)", border: "none", color: "#fff", fontFamily: "var(--font-main)", fontWeight: 600, fontSize: 13, cursor: "pointer" }}
            >
              {copied ? "Copied!" : "Copy Message"}
            </button>
          </div>
        </div>
      )}
    </SuperAdminShell>
  );
}

function Lbl({ children }) {
  return <label style={{ display: "block", fontSize: 10, color: "var(--text-secondary)", marginBottom: 5, fontWeight: 500, letterSpacing: "0.05em", textTransform: "uppercase", fontFamily: "var(--font-main)" }}>{children}</label>;
}
const inp = { width: "100%", padding: "9px 11px", background: "var(--bg-input)", border: "1px solid var(--border)", borderRadius: 8, color: "var(--text-primary)", fontSize: 13, outline: "none", fontFamily: "inherit" };
