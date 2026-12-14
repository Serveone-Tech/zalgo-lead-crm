const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { pool } = require('../db');
const { superadminAuth } = require('../middleware/auth');
const { PERMISSION_KEYS } = require('../utils/permissions');
const mailer = require('../utils/mailer');
const { getRazorpay, activateFromCharge } = require('../utils/razorpay-billing');
const { logAdminAction } = require('../utils/admin-audit');
const { validateFeatures } = require('../utils/plan-modules');
const { getEffectiveEmployeeLimit } = require('../utils/seat-limit');

const router = express.Router();

const sanitizePermissions = (input = {}) => {
  const clean = {};
  for (const key of PERMISSION_KEYS) clean[key] = input[key] === true;
  return clean;
};

// Confirms :id is an owner (not an employee/superadmin) and returns their
// row — every employee route below is scoped through this so Super Admin
// can only reach an employee via their actual parent, never by guessing ids.
async function requireOwner(id) {
  const { rows } = await pool.query("SELECT id FROM users WHERE id=$1 AND role='user' AND parent_id IS NULL", [id]);
  return rows[0] || null;
}

// ── GET all users with subscription info
// One page of the tenant list, filtered server-side by search (name/
// email/org name) and subscription status — the table used to fetch every
// tenant every load and paginate/filter client-side, fine at today's 10
// tenants but the same unbounded pattern fixed elsewhere this pass.
router.get('/users', superadminAuth, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 25));
    const search = (req.query.search || '').trim();
    const status = (req.query.status || '').trim();
    const conditions = [`u.role='user'`, `u.parent_id IS NULL`];
    const params = [];
    if (search) {
      params.push(`%${search}%`);
      conditions.push(`(u.name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR o.name ILIKE $${params.length})`);
    }
    if (status) {
      params.push(status);
      conditions.push(`s.status = $${params.length}`);
    }
    params.push(pageSize, (page - 1) * pageSize);
    const result = await pool.query(`
      SELECT
        u.id, u.name, u.email, u.role, u.onboarded, u.created_at, u.suspended_by_admin,
        o.name as org_name, o.phone as org_phone, o.logo_url,
        o.email as org_email, o.address as org_address, o.city as org_city,
        o.state as org_state, o.website as org_website,
        s.id as sub_id, s.status as sub_status, s.billing_cycle,
        s.starts_at, s.ends_at, s.trial_ends_at, s.amount_paid,
        s.superadmin_seat_override,
        s.razorpay_customer_id, s.razorpay_subscription_id,
        s.past_due_since, s.cancel_at_period_end,
        p.id as plan_id, p.name as plan_name, p.price_monthly, p.max_employees,
        (SELECT COUNT(*) FROM leads l WHERE l.user_id=u.id AND l.deleted_at IS NULL) as lead_count,
        (SELECT COUNT(*) FROM customers c WHERE c.user_id=u.id AND c.deleted_at IS NULL) as customer_count,
        (SELECT COUNT(*) FROM users e WHERE e.parent_id=u.id) as employee_count,
        (SELECT COALESCE(SUM(seats_added),0) FROM employee_addon_purchases
          WHERE user_id=u.id AND status='paid' AND (expires_at IS NULL OR expires_at > NOW())) as purchased_seats,
        COUNT(*) OVER() AS total_count
      FROM users u
      LEFT JOIN organisations o ON o.user_id=u.id
      LEFT JOIN LATERAL (
        SELECT * FROM subscriptions WHERE user_id=u.id ORDER BY created_at DESC LIMIT 1
      ) s ON true
      LEFT JOIN plans p ON p.id=s.plan_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY u.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `, params);
    const total = result.rows[0]?.total_count ? parseInt(result.rows[0].total_count) : 0;
    const rows = result.rows.map(({ total_count, ...rest }) => rest);
    res.json({ rows, total });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET search any employee by name/email across every tenant — the
// existing nested view (GET /users/:id/employees) only shows one tenant's
// staff at a time; this is for "find this specific person regardless of
// which tenant they belong to" (support/abuse requests referencing an
// email, not a company). Owners are excluded — this is about sub-accounts,
// the tenant list above already covers owners. Requires an actual query;
// an empty search returns nothing rather than dumping every employee.
router.get('/employees/search', superadminAuth, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    const result = await pool.query(
      `SELECT e.id, e.name, e.email, e.role_label, e.permissions, e.is_blocked, e.created_at,
              e.parent_id AS tenant_id, o.name AS tenant_name, o.email AS tenant_email
       FROM users e
       JOIN users o ON o.id = e.parent_id
       WHERE e.role='employee' AND (e.name ILIKE $1 OR e.email ILIKE $1)
       ORDER BY e.created_at DESC
       LIMIT 100`,
      [`%${q}%`],
    );
    res.json(result.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST manually retry reconciliation for one tenant's subscription ──
// Same razorpay.subscriptions.fetch() fallback the tenant-facing
// /payments/subscription-status poll uses (see utils/razorpay-billing.js),
// exposed here for support: a webhook can be delayed or dropped, and this
// lets an admin force a live check instead of waiting or SSH-ing in to poke
// the DB directly. Only acts when Razorpay reports the subscription as
// actually active/authenticated — it activates a tenant that's stuck
// un-activated after really paying, it does not silently downgrade/cancel
// anyone based on a live status read (that stays a deliberate, separate
// admin action).
router.post('/users/:id/reconcile-subscription', superadminAuth, async (req, res) => {
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    const subRes = await pool.query(
      'SELECT * FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1',
      [req.params.id],
    );
    const row = subRes.rows[0];
    if (!row?.razorpay_subscription_id) {
      return res.status(400).json({ error: 'This tenant has no Razorpay subscription to reconcile — they never set up a recurring mandate.' });
    }
    const razorpay = getRazorpay();
    if (!razorpay) return res.status(503).json({ error: 'Razorpay is not configured on this server.' });

    const live = await razorpay.subscriptions.fetch(row.razorpay_subscription_id);
    let result;
    if (live.status === 'active' || live.status === 'authenticated') {
      const endsAt = await activateFromCharge(row, {
        razorpaySubId: row.razorpay_subscription_id,
        billingCycle: live.notes?.billing_cycle,
        planId: live.notes?.plan_id ? parseInt(live.notes.plan_id) : null,
      });
      result = { reconciled: true, local_status: 'active', razorpay_status: live.status, ends_at: endsAt };
    } else {
      // Deliberately never auto-downgrades — but a tenant sitting
      // active/past_due locally while Razorpay says otherwise should never
      // be invisible, so flag it explicitly for the admin to act on
      // manually rather than silently reporting "no change."
      const localLooksLive = ['active', 'past_due', 'trialing'].includes(row.status);
      const razorpayLooksDead = ['cancelled', 'halted', 'expired'].includes(live.status);
      result = {
        reconciled: false,
        local_status: row.status,
        razorpay_status: live.status,
        mismatch: localLooksLive && razorpayLooksDead,
      };
    }

    await logAdminAction(req.userId, 'reconcile_subscription', 'tenant', parseInt(req.params.id), {
      razorpay_subscription_id: row.razorpay_subscription_id,
      ...result,
    });
    res.json(result);
  } catch (e) {
    console.error('Reconcile subscription failed:', e.message);
    res.status(500).json({ error: 'Could not reach Razorpay to reconcile — try again shortly.' });
  }
});

// ── POST impersonate a tenant owner — support tool. Issues a short-lived
// (30 min) token for the target account, valid exactly like their own
// normal session (same role, same middleware checks — this deliberately
// does NOT bypass suspension/subscription gating, so the admin sees
// exactly what the tenant would see). The frontend is responsible for
// stashing the admin's own session before swapping in this token, and
// restoring it via "Return to Admin" — this route only ever issues the
// token and logs the action; it never touches the calling admin's own
// session server-side.
router.post('/users/:id/impersonate', superadminAuth, async (req, res) => {
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    const target = await pool.query('SELECT id, name, email FROM users WHERE id=$1', [req.params.id]);
    const t = target.rows[0];

    const token = jwt.sign({ userId: t.id, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '30m' });

    await logAdminAction(req.userId, 'impersonate_start', 'tenant', parseInt(req.params.id), {
      tenant_name: t.name,
      tenant_email: t.email,
    });

    res.json({ token, tenant: { id: t.id, name: t.name, email: t.email } });
  } catch (e) {
    console.error('Impersonate failed:', e.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── POST log the end of an impersonation session ────────────────────
// Called by the frontend's "Return to Admin" action, authenticated as the
// ADMIN (the frontend passes the stashed admin token explicitly, not
// whatever token is currently active), so this always attributes correctly
// even though the browser was just acting as the tenant a moment ago.
// KNOWN GAP: if the admin closes the tab instead of clicking "Return to
// Admin," or just lets the 30-minute token expire, no end event fires —
// JWTs are stateless, so the server has no signal that a token merely
// expired without ever being used again. The start event plus the token's
// own 30-minute expiry bounds how stale an "unended" session can be, but a
// real end timestamp isn't recoverable for that path.
router.post('/impersonate/end', superadminAuth, async (req, res) => {
  const { tenant_id, tenant_name } = req.body;
  try {
    await logAdminAction(req.userId, 'impersonate_end', 'tenant', parseInt(tenant_id) || null, {
      tenant_name: tenant_name || '',
    });
    res.json({ success: true });
  } catch (e) {
    console.error('Impersonate-end logging failed:', e.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET one owner's employees — powers the nested view on the dashboard
// (mixing owners and their sub-accounts into one flat list was confusing).
router.get('/users/:id/employees', superadminAuth, async (req, res) => {
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    const result = await pool.query(
      `SELECT id, name, email, role_label, permissions, is_blocked, created_at
       FROM users WHERE parent_id=$1 ORDER BY created_at DESC`,
      [req.params.id],
    );
    res.json(result.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST add an employee under this owner — same shape as the tenant's own
// Team page, just triggered by Super Admin on their behalf.
router.post('/users/:id/employees', superadminAuth, async (req, res) => {
  const { name, email, password, role_label, permissions } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, password required' });
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });

    // Same seat-limit rule the tenant themselves is held to — Super Admin
    // sees the same error and can raise the limit from this same screen.
    const { limit } = await getEffectiveEmployeeLimit(req.params.id);
    if (limit != null && limit !== -1) {
      const { rows } = await pool.query('SELECT COUNT(*) FROM users WHERE parent_id=$1', [req.params.id]);
      if (parseInt(rows[0].count) >= limit) {
        return res.status(403).json({ error: `Employee limit reached (${limit}). Raise the seat limit first.` });
      }
    }

    const existing = await pool.query('SELECT id FROM users WHERE email=$1', [email]);
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Email already in use' });

    const hashed = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (name, email, password, role, onboarded, parent_id, role_label, permissions)
       VALUES ($1,$2,$3,'employee',true,$4,$5,$6)
       RETURNING id, name, email, role_label, permissions, is_blocked, created_at`,
      [name, email, hashed, req.params.id, role_label || '', sanitizePermissions(permissions)],
    );
    res.json(result.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT edit an employee (name/role/permissions, optional password reset)
router.put('/users/:id/employees/:empId', superadminAuth, async (req, res) => {
  const { name, role_label, permissions, password } = req.body;
  try {
    const owned = await pool.query('SELECT id FROM users WHERE id=$1 AND parent_id=$2', [req.params.empId, req.params.id]);
    if (!owned.rows[0]) return res.status(404).json({ error: 'Employee not found' });

    if (password) {
      const hashed = await bcrypt.hash(password, 10);
      await pool.query('UPDATE users SET password=$1 WHERE id=$2', [hashed, req.params.empId]);
    }

    const result = await pool.query(
      `UPDATE users SET name=$1, role_label=$2, permissions=$3
       WHERE id=$4 AND parent_id=$5
       RETURNING id, name, email, role_label, permissions, is_blocked, created_at`,
      [name, role_label || '', sanitizePermissions(permissions), req.params.empId, req.params.id],
    );
    res.json(result.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT block/unblock an employee — they simply can't log in or use an
// existing token while blocked; nothing else about their account changes.
router.put('/users/:id/employees/:empId/block', superadminAuth, async (req, res) => {
  const blocked = !!req.body.blocked;
  try {
    const result = await pool.query(
      `UPDATE users SET is_blocked=$1 WHERE id=$2 AND parent_id=$3
       RETURNING id, name, email, role_label, permissions, is_blocked, created_at`,
      [blocked, req.params.empId, req.params.id],
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Employee not found' });
    await logAdminAction(req.userId, blocked ? 'employee_deactivate' : 'employee_reactivate', 'employee', parseInt(req.params.empId), {
      employee_name: result.rows[0].name,
      employee_email: result.rows[0].email,
      tenant_id: parseInt(req.params.id),
    });
    res.json(result.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── DELETE an employee — unassign their leads first, same as the tenant's
// own Team page does.
router.delete('/users/:id/employees/:empId', superadminAuth, async (req, res) => {
  try {
    const owned = await pool.query('SELECT id FROM users WHERE id=$1 AND parent_id=$2', [req.params.empId, req.params.id]);
    if (!owned.rows[0]) return res.status(404).json({ error: 'Employee not found' });

    await pool.query('UPDATE leads SET assigned_to=NULL WHERE assigned_to=$1', [req.params.empId]);
    await pool.query('DELETE FROM users WHERE id=$1 AND parent_id=$2', [req.params.empId, req.params.id]);
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET dashboard stats
router.get('/stats', superadminAuth, async (req, res) => {
  try {
    const [total, active, trial, expired, cancelled, revenue, newContacts] = await Promise.all([
      pool.query("SELECT COUNT(*) FROM users WHERE role!='superadmin'"),
      pool.query("SELECT COUNT(*) FROM subscriptions WHERE status='active'"),
      pool.query("SELECT COUNT(*) FROM subscriptions WHERE status='trialing'"),
      pool.query("SELECT COUNT(*) FROM subscriptions WHERE status='expired'"),
      pool.query("SELECT COUNT(*) FROM subscriptions WHERE status IN ('canceled','past_due')"),
      pool.query("SELECT COALESCE(SUM(amount_paid),0) as total FROM subscriptions WHERE status='active'"),
      pool.query("SELECT COUNT(*) FROM contact_requests WHERE status='new'"),
    ]);
    res.json({
      total_users: parseInt(total.rows[0].count),
      active: parseInt(active.rows[0].count),
      trial: parseInt(trial.rows[0].count),
      expired: parseInt(expired.rows[0].count),
      cancelled: parseInt(cancelled.rows[0].count),
      total_revenue: parseFloat(revenue.rows[0].total),
      newContactRequests: parseInt(newContacts.rows[0].count),
    });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── GET a quick system health snapshot — DB connectivity, whether the
// billing cron is actually alive (last-run timestamp, persisted so it
// survives restarts), and whether Razorpay's webhook secret is configured
// (nothing activates/renews automatically without it — see the billing
// work's own go-live checklist). Cheap, all read-only, no caching needed.
// ── GET revenue/growth analytics ────────────────────────────────────
// One shared `days` window (default 30, options 30/60/90 from the
// frontend) drives the 3 time-windowed metrics below (conversion, churn,
// signups) so they stay comparable to each other. MRR and the subscriber
// breakdown are always "right now" snapshots, not affected by the window
// — there's no dedicated subscription-history/event table, so those two
// wouldn't be meaningfully reconstructable for a past date anyway.
//
// IMPORTANT CAVEAT, worth reading before trusting these numbers: MRR uses
// each plan's CURRENT list price (price_monthly, or price_yearly/12 for
// annual), not `subscriptions.amount_paid` — every single amount_paid
// value in the live DB is 0.00 (these subscriptions were almost all
// manually activated by Super Admin, which never set it, rather than
// through a real Razorpay payment), so amount_paid is currently useless
// as a revenue signal. Conversion and churn are reconstructed from
// existing row timestamps (starts_at/ends_at/trial_ends_at) rather than a
// true event log, since most historical plan changes insert a NEW
// subscriptions row per transition instead of updating one in place (only
// the newer Razorpay-webhook-driven recurring flow updates in place) — a
// user's trial "converting" is inferred as that same user later having
// any row reach active/past_due, not a single row's own status changing.
router.get('/analytics', superadminAuth, async (req, res) => {
  const days = [30, 60, 90].includes(parseInt(req.query.days)) ? parseInt(req.query.days) : 30;
  try {
    // 1. MRR by plan (current snapshot)
    const mrrRows = await pool.query(`
      SELECT p.id AS plan_id, p.name AS plan_name,
             SUM(CASE WHEN s.billing_cycle='yearly' THEN p.price_yearly / 12.0 ELSE p.price_monthly END) AS mrr,
             COUNT(*) AS subscriber_count
      FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.status IN ('active','past_due')
      GROUP BY p.id, p.name
      ORDER BY mrr DESC
    `);
    const mrrTotal = mrrRows.rows.reduce((sum, r) => sum + parseFloat(r.mrr), 0);

    // 2. Subscriber breakdown by plan + status (current snapshot)
    const breakdownRows = await pool.query(`
      SELECT p.name AS plan_name, s.status, COUNT(*) AS count
      FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.status IN ('trialing','active','past_due','canceled','expired')
      GROUP BY p.name, s.status
      ORDER BY p.name, s.status
    `);

    // 3. Trial-to-paid conversion — first trial row per user that started
    // within the window; "converted" = that same user later has any row
    // reach active/past_due.
    const conversionRes = await pool.query(`
      WITH trials AS (
        SELECT DISTINCT ON (user_id) user_id, starts_at
        FROM subscriptions
        WHERE trial_ends_at IS NOT NULL
          AND starts_at >= NOW() - INTERVAL '${days} days'
        ORDER BY user_id, starts_at ASC
      )
      SELECT
        COUNT(*) AS trial_count,
        COUNT(*) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM subscriptions p2
            WHERE p2.user_id = trials.user_id AND p2.status IN ('active','past_due') AND p2.starts_at >= trials.starts_at
          )
        ) AS converted_count
      FROM trials
    `);

    // 4. Churn — users with a non-trial row covering the start of the
    // window, of those, how many have a row that ended (canceled/expired)
    // during the window.
    const churnRes = await pool.query(`
      WITH active_at_start AS (
        SELECT DISTINCT user_id
        FROM subscriptions
        WHERE status <> 'trialing'
          AND starts_at <= NOW() - INTERVAL '${days} days'
          AND (ends_at IS NULL OR ends_at > NOW() - INTERVAL '${days} days')
      ),
      churned AS (
        SELECT DISTINCT a.user_id
        FROM active_at_start a
        JOIN subscriptions s2 ON s2.user_id = a.user_id
        WHERE s2.status IN ('canceled','expired')
          AND s2.ends_at IS NOT NULL
          AND s2.ends_at > NOW() - INTERVAL '${days} days'
          AND s2.ends_at <= NOW()
      )
      SELECT (SELECT COUNT(*) FROM active_at_start) AS base_count, (SELECT COUNT(*) FROM churned) AS churned_count
    `);

    // 5. New signups per day over the window
    const signupsRes = await pool.query(`
      SELECT DATE(created_at) AS day, COUNT(*) AS count
      FROM users
      WHERE role='user' AND parent_id IS NULL
        AND created_at >= NOW() - INTERVAL '${days} days'
      GROUP BY DATE(created_at)
      ORDER BY day ASC
    `);

    const conv = conversionRes.rows[0];
    const churn = churnRes.rows[0];

    res.json({
      window_days: days,
      mrr: {
        total: mrrTotal,
        by_plan: mrrRows.rows.map((r) => ({ plan_name: r.plan_name, mrr: parseFloat(r.mrr), subscriber_count: parseInt(r.subscriber_count) })),
      },
      subscribers: breakdownRows.rows.map((r) => ({ plan_name: r.plan_name, status: r.status, count: parseInt(r.count) })),
      conversion: {
        trial_count: parseInt(conv.trial_count),
        converted_count: parseInt(conv.converted_count),
        rate: parseInt(conv.trial_count) > 0 ? (parseInt(conv.converted_count) / parseInt(conv.trial_count)) * 100 : null,
      },
      churn: {
        base_count: parseInt(churn.base_count),
        churned_count: parseInt(churn.churned_count),
        rate: parseInt(churn.base_count) > 0 ? (parseInt(churn.churned_count) / parseInt(churn.base_count)) * 100 : null,
      },
      signups: signupsRes.rows.map((r) => ({ day: r.day, count: parseInt(r.count) })),
    });
  } catch (e) { console.error('Analytics query failed:', e.message); res.status(500).json({ error: 'Server error' }); }
});

router.get('/health', superadminAuth, async (req, res) => {
  const health = {
    db_ok: false,
    cron_last_run: null,
    cron_stale: null,
    razorpay_keys_configured: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    razorpay_webhook_secret_configured: !!process.env.RAZORPAY_WEBHOOK_SECRET,
    superadmin_count: null,
    failed_webhooks_24h: null,
  };
  try {
    await pool.query('SELECT 1');
    health.db_ok = true;
  } catch (e) {
    console.error('Health check: DB ping failed:', e.message);
  }
  try {
    const cronRow = await pool.query("SELECT value FROM platform_config WHERE key='billing_cron_last_run'");
    if (cronRow.rows[0]) {
      health.cron_last_run = cronRow.rows[0].value;
      // The cron runs hourly — more than 90 minutes since the last run
      // means it's either stuck or the process restarted and hasn't
      // ticked yet, worth flagging rather than silently trusting a stale
      // timestamp.
      health.cron_stale = (Date.now() - new Date(cronRow.rows[0].value).getTime()) > 90 * 60 * 1000;
    }
  } catch (e) {
    console.error('Health check: cron status query failed:', e.message);
  }
  try {
    const saCount = await pool.query("SELECT COUNT(*) FROM users WHERE role='superadmin'");
    health.superadmin_count = parseInt(saCount.rows[0].count);
  } catch (e) {
    console.error('Health check: superadmin count query failed:', e.message);
  }
  try {
    // Failed webhooks get no automatic retry from either side (see
    // routes/webhooks.js) — this is currently the only passive signal that
    // one happened at all, short of opening the dedicated Webhook Events
    // page.
    const failedRow = await pool.query(
      "SELECT COUNT(*) FROM razorpay_webhook_events WHERE status='failed' AND processed_at > NOW() - INTERVAL '24 hours'",
    );
    health.failed_webhooks_24h = parseInt(failedRow.rows[0].count);
  } catch (e) {
    console.error('Health check: failed-webhooks query failed:', e.message);
  }
  res.json(health);
});

// ── GET the Razorpay webhook event log — newest first, tenant name joined
// in where resolved. A failed or delayed webhook is visible here without
// SSH-ing into the server to grep logs (see routes/webhooks.js for how
// status/error_message get set).
router.get('/webhook-events', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT e.event_id, e.event_type, e.status, e.error_message, e.processed_at,
             u.id AS tenant_id, u.name AS tenant_name
      FROM razorpay_webhook_events e
      LEFT JOIN users u ON u.id = e.user_id
      ORDER BY e.processed_at DESC
      LIMIT 200
    `);
    res.json(result.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET the system email log — billing receipts, dunning, trial/renewal
// reminders, OTPs, contact-form notifications: every send attempt through
// EMAIL_USER (see utils/mailer.js's send() wrapper). Deliberately excludes
// tenant-facing outbound automation email, which goes through each
// tenant's own SMTP credentials on a different code path.
router.get('/email-log', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, recipient, email_type, status, error_message, created_at
       FROM system_email_log ORDER BY created_at DESC LIMIT 200`,
    );
    res.json(result.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET contact form submissions (marketing site inbox)
router.get('/contact-requests', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM contact_requests ORDER BY created_at DESC');
    res.json(result.rows);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── PUT update a contact request's status
router.put('/contact-requests/:id', superadminAuth, async (req, res) => {
  const { status } = req.body;
  if (!['new', 'contacted', 'closed'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  try {
    const result = await pool.query(
      'UPDATE contact_requests SET status=$1 WHERE id=$2 RETURNING *',
      [status, req.params.id],
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(result.rows[0]);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── GET all plans
router.get('/plans', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM plans ORDER BY sort_order ASC');
    res.json(result.rows);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── POST create plan
router.post('/plans', superadminAuth, async (req, res) => {
  const { name, description, price_monthly, price_yearly, trial_days, is_free, max_leads, max_customers, features, sort_order } = req.body;
  if (!name) return res.status(400).json({ error: 'Plan name required' });
  const featuresError = validateFeatures(features || []);
  if (featuresError) return res.status(400).json({ error: featuresError });
  try {
    const result = await pool.query(
      `INSERT INTO plans (name, description, price_monthly, price_yearly, trial_days, is_free, max_leads, max_customers, features, sort_order, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) RETURNING *`,
      [name, description||'', parseFloat(price_monthly)||0, parseFloat(price_yearly)||0,
       parseInt(trial_days)||0, !!is_free, parseInt(max_leads)||-1, parseInt(max_customers)||-1,
       JSON.stringify(features||[]), parseInt(sort_order)||0]
    );
    res.json(result.rows[0]);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── PUT update plan
router.put('/plans/:id', superadminAuth, async (req, res) => {
  const { name, description, price_monthly, price_yearly, trial_days, is_free, max_leads, max_customers, features, is_active, sort_order } = req.body;
  const featuresError = validateFeatures(features || []);
  if (featuresError) return res.status(400).json({ error: featuresError });
  try {
    const result = await pool.query(
      `UPDATE plans SET name=$1, description=$2, price_monthly=$3, price_yearly=$4,
       trial_days=$5, is_free=$6, max_leads=$7, max_customers=$8, features=$9, is_active=$10, sort_order=$11
       WHERE id=$12 RETURNING *`,
      [name, description||'', parseFloat(price_monthly)||0, parseFloat(price_yearly)||0,
       parseInt(trial_days)||0, !!is_free, parseInt(max_leads)||-1, parseInt(max_customers)||-1,
       JSON.stringify(features||[]), !!is_active, parseInt(sort_order)||0, req.params.id]
    );
    res.json(result.rows[0]);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── DELETE plan
router.delete('/plans/:id', superadminAuth, async (req, res) => {
  try {
    // Check if any active subscriptions on this plan
    const active = await pool.query(
      "SELECT COUNT(*) FROM subscriptions WHERE plan_id=$1 AND status IN ('active','trialing','past_due')",
      [req.params.id]
    );
    if (parseInt(active.rows[0].count) > 0) {
      return res.status(400).json({ error: `Cannot delete — ${active.rows[0].count} active subscriptions on this plan` });
    }
    await pool.query('DELETE FROM plans WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── Discount coupons ─────────────────────────────────────────────────
// One-time-use codes a Super Admin hands out by hand to a customer asking
// for a deal — see routes/payments.js for how redemption/first-cycle-only
// discounting actually works.

// Avoids 0/O/1/I so a code read aloud or typed by hand is never ambiguous.
const COUPON_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateCouponCode() {
  let code = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) code += COUPON_ALPHABET[bytes[i] % COUPON_ALPHABET.length];
  return `LEADLO-${code}`;
}

// ── GET all coupons
router.get('/coupons', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.*, u.name AS used_by_name, u.email AS used_by_email
       FROM coupons c LEFT JOIN users u ON u.id = c.used_by_user_id
       ORDER BY c.created_at DESC`,
    );
    res.json(result.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST create a coupon
router.post('/coupons', superadminAuth, async (req, res) => {
  const { discount_type, discount_value, billing_cycle } = req.body;
  const type = discount_type === 'flat' ? 'flat' : 'percent';
  const value = parseFloat(discount_value);
  const cycle = ['monthly', 'yearly', 'both'].includes(billing_cycle) ? billing_cycle : 'both';
  if (!value || value <= 0) return res.status(400).json({ error: 'Discount value must be greater than 0' });
  if (type === 'percent' && value > 100) return res.status(400).json({ error: 'Percent discount cannot exceed 100' });
  try {
    let code, inserted;
    // Vanishingly unlikely to collide (33^8 possibilities), but retry on
    // the off chance rather than ever surfacing a raw unique-constraint
    // error to the admin.
    for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
      code = generateCouponCode();
      try {
        inserted = await pool.query(
          `INSERT INTO coupons (code, discount_type, discount_value, billing_cycle, created_by)
           VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [code, type, value, cycle, req.userId],
        );
      } catch (e) {
        if (!/duplicate key/.test(e.message)) throw e;
      }
    }
    if (!inserted) return res.status(500).json({ error: 'Could not generate a unique coupon code — try again' });
    await logAdminAction(req.userId, 'coupon_create', 'coupon', inserted.rows[0].id, { code, discount_type: type, discount_value: value, billing_cycle: cycle });
    res.json(inserted.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── DELETE a coupon — only while still unused, so a redeemed coupon's
// record (and the subscription row pointing at it) never dangles.
router.delete('/coupons/:id', superadminAuth, async (req, res) => {
  try {
    const existing = await pool.query('SELECT * FROM coupons WHERE id=$1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Coupon not found' });
    if (existing.rows[0].used_at) return res.status(400).json({ error: 'This coupon has already been redeemed and cannot be deleted' });
    await pool.query('DELETE FROM coupons WHERE id=$1', [req.params.id]);
    await logAdminAction(req.userId, 'coupon_delete', 'coupon', req.params.id, { code: existing.rows[0].code });
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST update user subscription (upgrade/downgrade/cancel/extend)
router.post('/users/:id/subscription', superadminAuth, async (req, res) => {
  const { action, plan_id, billing_cycle, days, notes } = req.body;
  const userId = req.params.id;
  try {
    // Fetch user info for emails
    const userRow = await pool.query('SELECT name, email FROM users WHERE id=$1', [userId]);
    const u = userRow.rows[0];

    if (action === 'activate') {
      const plan = await pool.query('SELECT * FROM plans WHERE id=$1', [plan_id]);
      if (!plan.rows[0]) return res.status(404).json({ error: 'Plan not found' });
      const now = new Date();
      const d = parseInt(days) || (billing_cycle === 'yearly' ? 365 : 30);
      const ends_at = new Date(now.getTime() + d * 86400000);

      // Changing plans replaces the subscription row — carry over any
      // Super Admin seat override so switching plans doesn't silently
      // reset a manually-granted seat increase. Purchased addon bundles
      // aren't affected either way, since employee_addon_purchases is
      // keyed by tenant (user_id), not by this subscription row.
      const prevOverride = await pool.query(
        'SELECT superadmin_seat_override FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId]
      );
      await pool.query("UPDATE subscriptions SET status='canceled' WHERE user_id=$1", [userId]);
      await pool.query(
        `INSERT INTO subscriptions (user_id, plan_id, status, billing_cycle, starts_at, ends_at, notes, created_by, superadmin_seat_override)
         VALUES ($1,$2,'active',$3,$4,$5,$6,$7,$8)`,
        [userId, plan_id, billing_cycle||'monthly', now, ends_at, notes||'', req.userId, prevOverride.rows[0]?.superadmin_seat_override ?? null]
      );
      if (u) mailer.sendPlanActivated(u.email, u.name, plan.rows[0].name, billing_cycle||'monthly', ends_at);

    } else if (action === 'extend') {
      const sub = await pool.query(
        'SELECT s.*, p.name as plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.user_id=$1 ORDER BY s.created_at DESC LIMIT 1', [userId]
      );
      if (!sub.rows[0]) return res.status(404).json({ error: 'No subscription found' });
      const s = sub.rows[0];
      const extDays = parseInt(days) || 30;
      const base = s.ends_at ? new Date(s.ends_at) : new Date();
      const newEnd = new Date(base.getTime() + extDays * 86400000);
      await pool.query(
        "UPDATE subscriptions SET ends_at=$1, status='active', expiry_reminder_sent=false, expired_email_sent=false, notes=$2, updated_at=NOW() WHERE id=$3",
        [newEnd, notes||s.notes, s.id]
      );
      if (u) mailer.sendPlanExtended(u.email, u.name, s.plan_name, newEnd, extDays);

    } else if (action === 'cancel') {
      const sub = await pool.query(
        'SELECT s.*, p.name as plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.user_id=$1 ORDER BY s.created_at DESC LIMIT 1', [userId]
      );
      // Tear down any recurring mandate too — a Super Admin force-cancel
      // must not leave Razorpay still scheduled to charge this tenant.
      if (sub.rows[0]?.razorpay_subscription_id) {
        const razorpay = getRazorpay();
        if (razorpay) {
          await razorpay.subscriptions.cancel(sub.rows[0].razorpay_subscription_id, { cancel_at_cycle_end: 0 }).catch((e) => {
            console.error('Razorpay cancel (superadmin) failed:', e.message);
          });
        }
      }
      await pool.query(
        "UPDATE subscriptions SET status='canceled', notes=$1, updated_at=NOW() WHERE user_id=$2",
        [notes||'Cancelled by admin', userId]
      );
      if (u && sub.rows[0]) mailer.sendPlanCancelled(u.email, u.name, sub.rows[0].plan_name);

    } else if (action === 'trial') {
      const plan = await pool.query('SELECT * FROM plans WHERE id=$1', [plan_id || 1]);
      const now = new Date();
      const trial_ends_at = new Date(now.getTime() + (parseInt(days)||14) * 86400000);
      const prevOverride = await pool.query(
        'SELECT superadmin_seat_override FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId]
      );
      await pool.query("UPDATE subscriptions SET status='canceled' WHERE user_id=$1", [userId]);
      await pool.query(
        `INSERT INTO subscriptions (user_id, plan_id, status, billing_cycle, starts_at, trial_ends_at, notes, created_by, superadmin_seat_override)
         VALUES ($1,$2,'trialing','trial',$3,$4,$5,$6,$7)`,
        [userId, plan.rows[0]?.id || 1, now, trial_ends_at, notes||'Trial extended by admin', req.userId, prevOverride.rows[0]?.superadmin_seat_override ?? null]
      );
      if (u) mailer.sendTrialStarted(u.email, u.name, plan.rows[0]?.name || 'Trial', trial_ends_at);
    }

    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT set a per-tenant employee-seat override — used when a tenant on
// Basic/Pro (10 seats) or Pro Max (15) asks for more than their plan allows.
// A null/empty limit clears the override back to the plan's own default.
// Extra seats granted by hand, ADDITIVE on top of the plan's own
// max_employees and any active purchased addon bundles — not a total
// replacement the way the old employee_limit_override worked (that field
// is kept, unused going forward, for the one-time migration in db/index.js).
router.put('/users/:id/employee-limit', superadminAuth, async (req, res) => {
  const { limit } = req.body;
  const userId = req.params.id;
  try {
    const value = limit === '' || limit === null || limit === undefined ? null : parseInt(limit);
    if (value !== null && (isNaN(value) || value < 0)) {
      return res.status(400).json({ error: 'Limit must be a non-negative number' });
    }
    const result = await pool.query(
      `UPDATE subscriptions SET superadmin_seat_override=$1, updated_at=NOW()
       WHERE id = (SELECT id FROM subscriptions WHERE user_id=$2 ORDER BY created_at DESC LIMIT 1)
       RETURNING id`,
      [value, userId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'No subscription found' });
    res.json({ success: true, superadmin_seat_override: value });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── DELETE user
// ── PUT suspend/reactivate a whole tenant ───────────────────────────
// Now the default "remove access" action — reversible, and unlike hard
// delete, keeps every byte of the tenant's data intact. See the cascading
// check in middleware/auth.js: suspending the owner locks out every one of
// their employees too, without touching any employee's own is_blocked
// state, so reactivating restores everyone exactly as they were.
router.put('/users/:id/suspend', superadminAuth, async (req, res) => {
  const suspended = !!req.body.suspended;
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    const result = await pool.query(
      'UPDATE users SET suspended_by_admin=$1 WHERE id=$2 RETURNING id, name, email, suspended_by_admin',
      [suspended, req.params.id],
    );
    await logAdminAction(req.userId, suspended ? 'tenant_suspend' : 'tenant_reactivate', 'tenant', parseInt(req.params.id), {
      tenant_name: result.rows[0].name,
    });
    res.json(result.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── DELETE a tenant permanently — irreversible, requires typing the exact
// tenant name to confirm (checked here, not just in the UI, so this can
// never be triggered by a stray/replayed API call without that match).
// Suspend (above) is the default action now; this stays available for
// genuine cleanup (spam signups, GDPR-style requests, etc.).
router.delete('/users/:id', superadminAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const owner = await requireOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    const target = await pool.query('SELECT name FROM users WHERE id=$1', [req.params.id]);
    const tenantName = target.rows[0]?.name || '';
    if (!req.body.confirm_name || req.body.confirm_name.trim() !== tenantName.trim()) {
      return res.status(400).json({ error: `Type the tenant's exact name ("${tenantName}") to confirm deletion.` });
    }
    // Employees reference the owner via parent_id with no cascade rule —
    // delete them first or the owner delete below hits a foreign key
    // violation whenever the tenant has any employees (pre-existing bug,
    // only ever hit if a tenant with staff was actually deleted, which the
    // old confirm()-only guard apparently never got tested against).
    await client.query('BEGIN');
    await client.query("DELETE FROM users WHERE parent_id=$1", [req.params.id]);
    await client.query("DELETE FROM users WHERE id=$1 AND role!='superadmin'", [req.params.id]);
    await client.query('COMMIT');
    await logAdminAction(req.userId, 'tenant_hard_delete', 'tenant', parseInt(req.params.id), { tenant_name: tenantName });
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Tenant hard-delete failed:', e.message);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// ── GET platform-wide pricing config (currently just the employee
// seat add-on price) — a tiny key/value store so this changes without a
// code deploy.
router.get('/config', superadminAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT key, value FROM platform_config');
    const config = {};
    result.rows.forEach((r) => { config[r.key] = r.value; });
    res.json(config);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT update one platform config value
router.put('/config/:key', superadminAuth, async (req, res) => {
  const { value } = req.body;
  if (value === undefined || value === null || value === '') {
    return res.status(400).json({ error: 'value required' });
  }
  try {
    await pool.query(
      `INSERT INTO platform_config (key, value) VALUES ($1,$2)
       ON CONFLICT (key) DO UPDATE SET value=$2`,
      [req.params.key, String(value)],
    );
    res.json({ success: true, key: req.params.key, value: String(value) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET the logged-in admin's own account info ─────────────────────
router.get('/account', superadminAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name, email FROM users WHERE id=$1', [req.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'Account not found' });
    res.json(rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT update the logged-in admin's own name/email ─────────────────
// Env vars SUPERADMIN_EMAIL/SUPERADMIN_PASSWORD only ever matter for the
// one-time seed (db/index.js) — once that row exists, this is the real,
// permanent source of truth. Changing it here does not touch the env var,
// which becomes irrelevant after first login, same as any seeded account.
router.put('/account', superadminAuth, async (req, res) => {
  const { name, email } = req.body;
  if (!name?.trim() || !email?.trim()) return res.status(400).json({ error: 'Name and email are required' });
  const trimmedEmail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) return res.status(400).json({ error: 'Invalid email address' });
  try {
    const dup = await pool.query('SELECT id FROM users WHERE email=$1 AND id<>$2', [trimmedEmail, req.userId]);
    if (dup.rows.length > 0) return res.status(400).json({ error: 'Email already in use' });

    const before = await pool.query('SELECT name, email FROM users WHERE id=$1', [req.userId]);
    const result = await pool.query(
      'UPDATE users SET name=$1, email=$2 WHERE id=$3 RETURNING id, name, email',
      [name.trim(), trimmedEmail, req.userId],
    );
    await logAdminAction(req.userId, 'account_update', 'admin_account', req.userId, {
      fields_changed: {
        name: before.rows[0].name !== name.trim() ? { from: before.rows[0].name, to: name.trim() } : undefined,
        email: before.rows[0].email !== trimmedEmail ? { from: before.rows[0].email, to: trimmedEmail } : undefined,
      },
    });
    res.json(result.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── PUT change the logged-in admin's own password ───────────────────
router.put('/account/password', superadminAuth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: 'Current and new password are required' });
  if (new_password.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  try {
    const { rows } = await pool.query('SELECT password FROM users WHERE id=$1', [req.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'Account not found' });
    const match = await bcrypt.compare(current_password, rows[0].password);
    if (!match) return res.status(400).json({ error: 'Current password is incorrect' });

    const hashed = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password=$1 WHERE id=$2', [hashed, req.userId]);
    // Never put the actual password (old or new) in the audit log.
    await logAdminAction(req.userId, 'account_update', 'admin_account', req.userId, { fields_changed: { password: true } });
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

module.exports = router;
