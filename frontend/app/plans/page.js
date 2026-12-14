"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import axios from "axios";
import { FEATURE_LABELS } from "../../lib/plan-features";
import { loadRazorpayScript } from "../../lib/razorpay";

const BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api";

function authHeaders() {
  const token =
    typeof window !== "undefined" ? localStorage.getItem("crm_token") : "";
  return { Authorization: `Bearer ${token}` };
}

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export default function PlansPage() {
  const router = useRouter();
  const [plans, setPlans] = useState([]);
  const [current, setCurrent] = useState(null);
  const [billing, setBilling] = useState("monthly");
  const [loading, setLoading] = useState(true);
  const [subscribing, setSubscribing] = useState(null);
  const [toast, setToast] = useState(null);
  const [upgradePrompt, setUpgradePrompt] = useState(false);
  const [isEmployee, setIsEmployee] = useState(false);
  const [couponCode, setCouponCode] = useState("");
  const [couponStatus, setCouponStatus] = useState("idle"); // idle | checking | valid | invalid
  const [couponError, setCouponError] = useState("");
  const [couponInfo, setCouponInfo] = useState(null); // { discount_type, discount_value }

  useEffect(() => {
    if (!localStorage.getItem("crm_token")) {
      router.push("/login");
      return;
    }
    // The subscription plan belongs to the account owner — an employee can
    // land here (e.g. the owner's plan expired and a gated action redirected
    // them), but they can't see pricing or self-activate anything themselves.
    const rawUser = localStorage.getItem("crm_user");
    const u = rawUser ? JSON.parse(rawUser) : null;
    if (u?.parent_id) {
      setIsEmployee(true);
      setLoading(false);
      return;
    }
    if (typeof window !== "undefined" && window.location.search.includes("upgrade=1")) {
      setUpgradePrompt(true);
    }
    loadAll();
  }, []);

  const showToast = (msg, type = "success") => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const loadAll = async () => {
    setLoading(true);
    try {
      const [plansRes, subRes] = await Promise.all([
        axios.get(`${BASE}/plans`),
        axios
          .get(`${BASE}/auth/subscription`, { headers: authHeaders() })
          .catch(() => ({ data: null })),
      ]);
      setPlans(plansRes.data);
      setCurrent(subRes.data);
    } catch {
      router.push("/login");
    } finally {
      setLoading(false);
    }
  };

  // A coupon was validated for whichever billing cycle was selected at the
  // time — switching Monthly/Yearly afterward could silently carry a
  // monthly-only discount onto a yearly charge (or vice versa), so any
  // applied coupon is cleared the moment the cycle changes and has to be
  // re-applied (the backend re-validates it against the new cycle too
  // either way — this is just so the UI doesn't show a stale "applied"
  // state).
  useEffect(() => {
    setCouponStatus("idle");
    setCouponInfo(null);
    setCouponError("");
  }, [billing]);

  const applyCoupon = async () => {
    if (!couponCode.trim()) return;
    setCouponStatus("checking");
    setCouponError("");
    try {
      const { data } = await axios.post(
        `${BASE}/payments/coupon/validate`,
        { code: couponCode.trim(), billing_cycle: billing },
        { headers: authHeaders() },
      );
      setCouponInfo(data);
      setCouponStatus("valid");
    } catch (err) {
      setCouponError(err.response?.data?.error || "Invalid coupon code");
      setCouponStatus("invalid");
      setCouponInfo(null);
    }
  };

  // Mirrors the backend's applyCouponDiscount — purely a display preview
  // here, the real amount is always computed and enforced server-side.
  const previewDiscounted = (amount) => {
    if (!couponInfo) return amount;
    const raw =
      couponInfo.discount_type === "percent"
        ? amount - (amount * parseFloat(couponInfo.discount_value)) / 100
        : amount - parseFloat(couponInfo.discount_value);
    return Math.max(Math.round(raw * 100) / 100, 1);
  };

  const subscribe = async (plan) => {
    setSubscribing(plan.id);
    try {
      await axios.post(
        `${BASE}/auth/subscribe`,
        { plan_id: plan.id, billing_cycle: plan.is_free ? "trial" : billing },
        { headers: authHeaders() },
      );
      showToast(
        plan.is_free
          ? `Free trial started! (${plan.trial_days} days)`
          : `Subscribed to ${plan.name}!`,
      );
      setTimeout(() => router.push("/dashboard"), 1200);
    } catch (err) {
      showToast(err.response?.data?.error || "Something went wrong", "error");
    } finally {
      setSubscribing(null);
    }
  };

  // Polls /payments/subscription-status every 3s for up to 60s. That
  // endpoint checks Razorpay directly (not just our own webhook) once the
  // attempt is a few seconds old, so a delayed/dropped webhook never
  // leaves the tenant stuck on "processing" after actually paying.
  const pollSubscriptionStatus = (razorpaySubscriptionId, planName) => {
    const startedAt = Date.now();
    const MAX_MS = 60000;
    const poll = async () => {
      try {
        const { data } = await axios.get(`${BASE}/payments/subscription-status`, {
          params: { razorpay_subscription_id: razorpaySubscriptionId },
          headers: authHeaders(),
        });
        if (data.status === "active") {
          showToast(`Payment successful! ${planName} plan activated.`);
          setTimeout(() => router.push("/dashboard"), 1200);
          setSubscribing(null);
          return;
        }
      } catch {
        // transient — keep polling until MAX_MS
      }
      if (Date.now() - startedAt < MAX_MS) {
        setTimeout(poll, 3000);
      } else {
        showToast("Still confirming your payment — refresh this page in a minute, or contact support if it doesn't update.", "error");
        setSubscribing(null);
      }
    };
    poll();
  };

  // Real payment, via Razorpay Checkout in subscription mode — a recurring
  // mandate is authorized once here, then every future renewal charges
  // automatically with no action needed. Used once an owner already has
  // some subscription (even just a trial) and wants to actually pay to
  // activate/renew, as opposed to the zero-friction free trial `subscribe`
  // above that brand-new signups get.
  const payNow = async (plan) => {
    setSubscribing(plan.id);
    try {
      const ok = await loadRazorpayScript();
      if (!ok) {
        showToast("Could not load payment gateway. Check your connection.", "error");
        setSubscribing(null);
        return;
      }
      const { data: sub } = await axios.post(
        `${BASE}/payments/subscribe`,
        {
          plan_id: plan.id,
          billing_cycle: billing,
          ...(couponStatus === "valid" ? { coupon_code: couponCode.trim() } : {}),
        },
        { headers: authHeaders() },
      );

      const rzp = new window.Razorpay({
        key: sub.key_id,
        subscription_id: sub.razorpay_subscription_id,
        name: "LeadLo",
        description: sub.starts_after_trial
          ? `${sub.plan_name} Plan — starts when your trial ends`
          : `${sub.plan_name} Plan — ${sub.billing_cycle}`,
        theme: { color: "#0066cc" },
        handler: () => {
          // Checkout closing successfully ≠ activated yet — the webhook
          // (or this poll's own fallback) is the real source of truth.
          showToast("Payment received — confirming your subscription…");
          pollSubscriptionStatus(sub.razorpay_subscription_id, sub.plan_name);
        },
        modal: {
          ondismiss: () => setSubscribing(null),
        },
      });
      rzp.on("payment.failed", () => {
        showToast("Payment failed. Please try again.", "error");
        setSubscribing(null);
      });
      rzp.open();
    } catch (err) {
      showToast(err.response?.data?.error || "Could not start payment", "error");
      setSubscribing(null);
    }
  };

  // Authorizes a recurring mandate on the CURRENT plan for a tenant who's
  // already active but on the old manual-checkout flow (no
  // razorpay_subscription_id yet) — same POST /payments/subscribe call as
  // payNow, just without the "is this actually activated yet" poll, since
  // they're already active today; this only adds a saved card for next
  // time. Mirrors Settings → Billing's identical action.
  const enableAutoRenew = async (plan) => {
    setSubscribing(plan.id);
    try {
      const ok = await loadRazorpayScript();
      if (!ok) {
        showToast("Could not load payment gateway. Check your connection.", "error");
        setSubscribing(null);
        return;
      }
      const { data: sub } = await axios.post(
        `${BASE}/payments/subscribe`,
        { plan_id: plan.id, billing_cycle: billing },
        { headers: authHeaders() },
      );
      const rzp = new window.Razorpay({
        key: sub.key_id,
        subscription_id: sub.razorpay_subscription_id,
        name: "LeadLo",
        description: `${sub.plan_name} Plan — ${sub.billing_cycle}`,
        theme: { color: "#0066cc" },
        handler: () => {
          showToast("Card saved — future renewals will charge automatically.");
          setSubscribing(null);
          loadAll();
        },
        modal: { ondismiss: () => setSubscribing(null) },
      });
      rzp.on("payment.failed", () => {
        showToast("Payment failed. Please try again.", "error");
        setSubscribing(null);
      });
      rzp.open();
    } catch (err) {
      showToast(err.response?.data?.error || "Could not start payment", "error");
      setSubscribing(null);
    }
  };

  // What the CURRENT plan's own card should show — "Current Plan" as a
  // dead label is only correct for exactly one of these (active + already
  // auto-renewing). Every other state has something the tenant actually
  // needs to do, and previously all of them silently collapsed into the
  // same disabled label with no way to act from this page.
  const currentPlanCardState = (sub) => {
    if (!sub) return { label: "Current Plan", action: null };
    if (sub.cancel_at_period_end) {
      return { label: "Reactivate", action: "payNow", tone: "warn" };
    }
    if (sub.status === "trialing") {
      return { label: "activate", action: "payNow", tone: null };
    }
    if (sub.status === "past_due") {
      return { label: "Update Payment Method", action: "payNow", tone: "danger" };
    }
    if (sub.status === "expired") {
      return { label: "Renew Now", action: "payNow", tone: "danger" };
    }
    if (sub.status === "active" && !sub.razorpay_subscription_id) {
      return { label: "Set Up Auto-Renewal", action: "enableAutoRenew", tone: null };
    }
    // active + razorpay_subscription_id + not cancelling — genuinely
    // nothing to do.
    return { label: "Current Plan", action: null };
  };

  if (loading)
    return (
      <div
        style={{
          minHeight: "100vh",
          background: "var(--bg-base)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--text-muted)",
          fontFamily: "var(--font-main)",
        }}
      >
        Loading plans...
      </div>
    );

  if (isEmployee)
    return (
      <div
        style={{
          minHeight: "100vh",
          background: "var(--bg-base)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 20,
        }}
      >
        <div
          style={{
            maxWidth: 420,
            textAlign: "center",
            background: "var(--bg-card)",
            border: "1px solid var(--border)",
            borderRadius: 14,
            padding: "32px 28px",
          }}
        >
          <div style={{ fontSize: 30, marginBottom: 12 }}>🔒</div>
          <div style={{ fontFamily: "var(--font-main)", fontWeight: 700, fontSize: 16, color: "var(--text-primary)", marginBottom: 8 }}>
            Subscription is managed by your admin
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.6, marginBottom: 20 }}>
            Only the account owner can view pricing or change the plan. If your organisation's subscription has
            expired, ask your admin to renew it — the software will be usable again as soon as they do.
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
            <button
              onClick={() => router.push("/dashboard")}
              style={{
                padding: "9px 20px",
                borderRadius: 8,
                background: "var(--teal)",
                border: "none",
                color: "#fff",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
                fontSize: 13,
                cursor: "pointer",
              }}
            >
              Back to Dashboard
            </button>
            <button
              onClick={() => {
                localStorage.removeItem("crm_token");
                localStorage.removeItem("crm_user");
                router.push("/login");
              }}
              style={{
                padding: "9px 20px",
                borderRadius: 8,
                background: "transparent",
                border: "1px solid var(--border)",
                color: "var(--text-secondary)",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
                fontSize: 13,
                cursor: "pointer",
              }}
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );

  const planColors = ["var(--teal)", "var(--blue)", "var(--warn)"];

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "var(--bg-base)",
        padding: "40px 20px",
      }}
    >
      {toast && (
        <div
          style={{
            position: "fixed",
            top: 20,
            right: 20,
            zIndex: 9999,
            background:
              toast.type === "success" ? "var(--success)" : "var(--danger)",
            color: "#fff",
            borderRadius: 10,
            padding: "12px 20px",
            fontFamily: "var(--font-main)",
            fontWeight: 600,
            fontSize: 13,
            boxShadow: "0 4px 20px rgba(0,0,0,0.3)",
          }}
        >
          {toast.msg}
        </div>
      )}

      <div style={{ maxWidth: 900, margin: "0 auto" }}>
        {/* Upgrade prompt banner */}
        {upgradePrompt && (
          <div style={{
            background: "rgba(230,168,23,0.12)", border: "1px solid var(--warn)",
            borderRadius: 12, padding: "14px 20px", marginBottom: 24,
            display: "flex", alignItems: "center", gap: 12,
          }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--warn)" strokeWidth="2" strokeLinecap="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
            </svg>
            <div>
              <div style={{ fontFamily: "var(--font-main)", fontWeight: 700, color: "var(--warn)", fontSize: 13 }}>
                Feature not available in your current plan
              </div>
              <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 2 }}>
                Upgrade your plan below to unlock this feature.
              </div>
            </div>
          </div>
        )}

        {/* Steps */}
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: 8,
            alignItems: "center",
            marginBottom: 36,
          }}
        >
          {["Register", "Organisation", "Choose Plan", "Dashboard"].map(
            (s, i) => (
              <div
                key={s}
                style={{ display: "flex", alignItems: "center", gap: 8 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <div
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: "50%",
                      background:
                        i < 2
                          ? "var(--success)"
                          : i === 2
                            ? "var(--teal)"
                            : "var(--bg-card)",
                      border: `2px solid ${i < 2 ? "var(--success)" : i === 2 ? "var(--teal)" : "var(--border)"}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 10,
                      fontWeight: 700,
                      color: i < 3 ? "#fff" : "var(--text-muted)",
                      fontFamily: "var(--font-main)",
                    }}
                  >
                    {i < 2 ? "✓" : i + 1}
                  </div>
                  <span
                    style={{
                      fontSize: 11,
                      color:
                        i < 2
                          ? "var(--success)"
                          : i === 2
                            ? "var(--teal)"
                            : "var(--text-muted)",
                      fontFamily: "var(--font-main)",
                      fontWeight: i <= 2 ? 600 : 400,
                    }}
                  >
                    {s}
                  </span>
                </div>
                {i < 3 && (
                  <span style={{ color: "var(--border)", fontSize: 16 }}>
                    ›
                  </span>
                )}
              </div>
            ),
          )}
        </div>

        <div style={{ textAlign: "center", marginBottom: 36 }}>
          <h1
            style={{
              fontFamily: "var(--font-main)",
              fontSize: 28,
              fontWeight: 700,
              color: "var(--text-primary)",
              marginBottom: 10,
            }}
          >
            Choose your plan
          </h1>
          <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
            Start free, upgrade anytime. No credit card required for trial.
          </p>
        </div>

        {/* Current subscription banner */}
        {current && (
          <div
            style={{
              background: "rgba(0,134,138,0.08)",
              border: "1px solid rgba(0,134,138,0.25)",
              borderRadius: 10,
              padding: "12px 20px",
              marginBottom: 28,
              display: "flex",
              alignItems: "center",
              gap: 12,
            }}
          >
            <span style={{ fontSize: 18 }}>📋</span>
            <div>
              <div
                style={{
                  fontFamily: "var(--font-main)",
                  fontWeight: 700,
                  color: "var(--teal-light)",
                  fontSize: 14,
                }}
              >
                Current Plan: {current.plan_name}
                <span
                  style={{
                    marginLeft: 10,
                    fontSize: 11,
                    background:
                      current.status === "active"
                        ? "rgba(82,184,138,0.15)"
                        : "rgba(91,163,217,0.15)",
                    color:
                      current.status === "active"
                        ? "var(--success)"
                        : "var(--blue)",
                    borderRadius: 20,
                    padding: "2px 8px",
                  }}
                >
                  {current.status}
                </span>
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: "var(--text-muted)",
                  marginTop: 2,
                }}
              >
                {current.status === "trialing"
                  ? `Trial ends ${fmtDate(current.trial_ends_at)}`
                  : current.status === "past_due"
                    ? "Payment issue — update your card to keep access"
                    : `Expires ${fmtDate(current.ends_at)}`}
              </div>
            </div>
          </div>
        )}

        {/* Billing toggle */}
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            marginBottom: 32,
          }}
        >
          <div
            style={{
              background: "var(--bg-card)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              padding: 4,
              display: "flex",
              gap: 4,
            }}
          >
            {["monthly", "yearly"].map((b) => (
              <button
                key={b}
                onClick={() => setBilling(b)}
                style={{
                  padding: "8px 24px",
                  borderRadius: 7,
                  cursor: "pointer",
                  fontFamily: "var(--font-main)",
                  fontWeight: 600,
                  fontSize: 13,
                  border: "none",
                  background: billing === b ? "var(--teal)" : "transparent",
                  color: billing === b ? "#fff" : "var(--text-secondary)",
                  transition: "all 0.15s",
                }}
              >
                {b === "monthly" ? "Monthly" : "Yearly"}
                {b === "yearly" && (
                  <span style={{ fontSize: 10, marginLeft: 6, opacity: 0.8 }}>
                    Save 17%
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Coupon code */}
        <div style={{ maxWidth: 380, margin: "0 auto 32px" }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              value={couponCode}
              onChange={(e) => {
                setCouponCode(e.target.value.toUpperCase());
                setCouponStatus("idle");
                setCouponInfo(null);
                setCouponError("");
              }}
              onKeyDown={(e) => e.key === "Enter" && applyCoupon()}
              placeholder="Have a coupon code?"
              style={{
                flex: 1,
                padding: "10px 12px",
                borderRadius: 8,
                border: `1px solid ${couponStatus === "invalid" ? "var(--danger)" : couponStatus === "valid" ? "var(--success)" : "var(--border)"}`,
                background: "var(--bg-card)",
                color: "var(--text-primary)",
                fontSize: 13,
                outline: "none",
                textTransform: "uppercase",
              }}
            />
            <button
              onClick={applyCoupon}
              disabled={!couponCode.trim() || couponStatus === "checking"}
              style={{
                padding: "10px 18px",
                borderRadius: 8,
                border: "none",
                background: couponStatus === "valid" ? "var(--success)" : "var(--teal)",
                color: "#fff",
                fontFamily: "var(--font-main)",
                fontWeight: 600,
                fontSize: 13,
                cursor: !couponCode.trim() || couponStatus === "checking" ? "not-allowed" : "pointer",
                opacity: !couponCode.trim() ? 0.6 : 1,
              }}
            >
              {couponStatus === "checking" ? "Checking..." : couponStatus === "valid" ? "Applied ✓" : "Apply"}
            </button>
          </div>
          {couponStatus === "valid" && couponInfo && (
            <div style={{ fontSize: 12, color: "var(--success)", marginTop: 6, textAlign: "center" }}>
              ✓ {couponInfo.discount_type === "percent" ? `${couponInfo.discount_value}% off` : `₹${couponInfo.discount_value} off`} your first {billing} payment
            </div>
          )}
          {couponStatus === "invalid" && (
            <div style={{ fontSize: 12, color: "var(--danger)", marginTop: 6, textAlign: "center" }}>{couponError}</div>
          )}
        </div>

        {/* Plan cards */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${Math.min(plans.length, 3)}, 1fr)`,
            gap: 20,
          }}
        >
          {plans.map((plan, i) => {
            const isCurrentPlan = current?.plan_id === plan.id;
            const cardState = isCurrentPlan ? currentPlanCardState(current) : null;
            const price =
              billing === "yearly" && !plan.is_free
                ? plan.price_yearly
                : plan.price_monthly;
            // Brand-new signups (no subscription yet) get the zero-friction
            // free trial via `subscribe`; anyone who already has some
            // subscription (even just a trial) pays for real via Razorpay
            // to activate/renew/switch plans.
            const isPaidAction = !!current && !plan.is_free;
            const accentColor = planColors[i % planColors.length];
            const features = Array.isArray(plan.features)
              ? plan.features
              : JSON.parse(plan.features || "[]");

            return (
              <div
                key={plan.id}
                style={{
                  background: "var(--bg-card)",
                  border: `2px solid ${isCurrentPlan ? "var(--teal)" : "var(--border)"}`,
                  borderRadius: 14,
                  overflow: "hidden",
                  position: "relative",
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <div style={{ height: 4, background: accentColor }} />

                {isCurrentPlan && (
                  <div
                    style={{
                      position: "absolute",
                      top: 16,
                      right: 16,
                      background: "var(--teal)",
                      color: "#fff",
                      fontSize: 10,
                      fontWeight: 700,
                      borderRadius: 20,
                      padding: "3px 10px",
                      fontFamily: "var(--font-main)",
                    }}
                  >
                    Current
                  </div>
                )}

                <div style={{ padding: "24px 22px", flex: 1 }}>
                  <div style={{ fontSize: 22, marginBottom: 10 }}>
                    {i === 0 ? "🆓" : i === 1 ? "⚡" : "🚀"}
                  </div>
                  <h2
                    style={{
                      fontFamily: "var(--font-main)",
                      fontSize: 18,
                      fontWeight: 700,
                      color: "var(--text-primary)",
                      marginBottom: 6,
                    }}
                  >
                    {plan.name}
                  </h2>
                  <p
                    style={{
                      fontSize: 12,
                      color: "var(--text-muted)",
                      marginBottom: 20,
                      lineHeight: 1.5,
                    }}
                  >
                    {plan.description}
                  </p>

                  <div style={{ marginBottom: 20 }}>
                    {plan.is_free ? (
                      <div>
                        <span
                          style={{
                            fontFamily: "var(--font-main)",
                            fontSize: 32,
                            fontWeight: 700,
                            color: accentColor,
                          }}
                        >
                          Free
                        </span>
                        <div
                          style={{
                            fontSize: 12,
                            color: "var(--text-muted)",
                            marginTop: 4,
                          }}
                        >
                          {plan.trial_days} days trial
                        </div>
                      </div>
                    ) : (
                      <div>
                        {couponStatus === "valid" && (
                          <div style={{ fontSize: 13, color: "var(--text-muted)", textDecoration: "line-through", marginBottom: 2 }}>
                            ₹{Number(price).toLocaleString()}
                          </div>
                        )}
                        <span
                          style={{
                            fontFamily: "var(--font-main)",
                            fontSize: 11,
                            color: "var(--text-muted)",
                            verticalAlign: "top",
                            lineHeight: "36px",
                          }}
                        >
                          ₹
                        </span>
                        <span
                          style={{
                            fontFamily: "var(--font-main)",
                            fontSize: 32,
                            fontWeight: 700,
                            color: accentColor,
                          }}
                        >
                          {Number(couponStatus === "valid" ? previewDiscounted(price) : price).toLocaleString()}
                        </span>
                        <span
                          style={{ fontSize: 12, color: "var(--text-muted)" }}
                        >
                          /{billing === "yearly" ? "yr" : "mo"}
                        </span>
                        {couponStatus === "valid" && (
                          <div style={{ fontSize: 10.5, color: "var(--success)", marginTop: 2 }}>first payment only</div>
                        )}
                      </div>
                    )}
                  </div>

                  <ul
                    style={{
                      listStyle: "none",
                      margin: 0,
                      padding: 0,
                      marginBottom: 24,
                    }}
                  >
                    {/* Limits */}
                    {[
                      plan.max_leads > 0 ? `Up to ${plan.max_leads} Leads` : "Unlimited Leads",
                      plan.max_customers > 0 ? `Up to ${plan.max_customers} Customers` : plan.max_customers === 0 ? null : "Unlimited Customers",
                      features.includes("employees") ? (plan.max_employees > 0 ? `Up to ${plan.max_employees} Team Members` : "Unlimited Team Members") : null,
                    ].filter(Boolean).map((label, li) => (
                      <li key={`limit-${li}`} style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 8, fontSize: 12, color: "var(--text-secondary)" }}>
                        <span style={{ color: accentColor, fontWeight: 700, flexShrink: 0, marginTop: 1 }}>✓</span>
                        {label}
                      </li>
                    ))}
                    {/* Feature keys */}
                    {features.map((f, fi) => (
                      <li
                        key={fi}
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: 8,
                          marginBottom: 8,
                          fontSize: 12,
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span
                          style={{
                            color: accentColor,
                            fontWeight: 700,
                            flexShrink: 0,
                            marginTop: 1,
                          }}
                        >
                          ✓
                        </span>
                        {FEATURE_LABELS[f] || f}
                      </li>
                    ))}
                  </ul>
                </div>

                <div style={{ padding: "0 22px 22px" }}>
                  {(() => {
                    const isDeadEnd = isCurrentPlan && !cardState.action;
                    const disabled = subscribing === plan.id || isDeadEnd;
                    const onClick = () => {
                      if (isCurrentPlan && cardState.action === "payNow") return payNow(plan);
                      if (isCurrentPlan && cardState.action === "enableAutoRenew") return enableAutoRenew(plan);
                      return isPaidAction ? payNow(plan) : subscribe(plan);
                    };
                    const btnBg = isDeadEnd
                      ? "var(--bg-surface)"
                      : isCurrentPlan && cardState.tone === "danger"
                        ? "var(--danger)"
                        : isCurrentPlan && cardState.tone === "warn"
                          ? "var(--warn)"
                          : accentColor;
                    const payPrice = couponStatus === "valid" ? previewDiscounted(price) : price;
                    const label = subscribing === plan.id
                      ? "Processing..."
                      : isCurrentPlan
                        ? cardState.action === "payNow" && cardState.label === "activate"
                          ? `Pay ₹${Math.round(payPrice).toLocaleString("en-IN")} — Activate`
                          : cardState.label
                        : isPaidAction
                          ? `Pay ₹${Math.round(payPrice).toLocaleString("en-IN")} — Activate`
                          : plan.is_free
                            ? `Start ${plan.trial_days}-Day Free Trial`
                            : "Subscribe Now";
                    return (
                      <button
                        onClick={onClick}
                        disabled={disabled}
                        style={{
                          width: "100%",
                          padding: "11px",
                          borderRadius: 9,
                          border: "none",
                          fontFamily: "var(--font-main)",
                          fontWeight: 600,
                          fontSize: 14,
                          cursor: disabled ? "not-allowed" : "pointer",
                          background: btnBg,
                          color: isDeadEnd ? "var(--text-muted)" : "#fff",
                          opacity: subscribing === plan.id ? 0.7 : 1,
                        }}
                      >
                        {label}
                      </button>
                    );
                  })()}
                  {isCurrentPlan && current?.status === "past_due" && (
                    <div style={{ fontSize: 11, color: "var(--danger)", marginTop: 8, textAlign: "center" }}>
                      Your last payment failed — update payment to keep access.
                    </div>
                  )}
                  {isCurrentPlan && current?.cancel_at_period_end && (
                    <div style={{ fontSize: 11, color: "var(--warn)", marginTop: 8, textAlign: "center" }}>
                      Cancels on {fmtDate(current.ends_at)} unless reactivated.
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {current && (
          <div style={{ textAlign: "center", marginTop: 24 }}>
            <a
              href="/dashboard"
              style={{
                color: "var(--teal)",
                fontSize: 13,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              ← Go back to Dashboard
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
