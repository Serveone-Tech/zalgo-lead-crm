const express = require("express");
const ExcelJS = require("exceljs");
const { pool } = require("../db");
const { auth, requireSubscription, requirePlanFeature } = require("../middleware/auth");
const { hasPermission, isOwner } = require("../utils/permissions");
const { phoneKey, findDuplicateLeadByPhone, isValidPhone, cleanPhoneValue } = require("../utils/lead-dedup");
const { getOrCreateCustomerFromLead } = require("../utils/customer-conversion");
const { savePendingLead } = require("../utils/pending-leads");
const { getStageStockActions, isDeductStage, isDeliveredStage, anyDeductStageConfigured, deductStockForOrder } = require("../utils/inventory");
const { createCourierShipmentForOrder } = require("../utils/courier-shipment");
const { sendWhatsAppViaMeta, sendWhatsAppMediaViaMeta } = require("../utils/whatsapp-meta");
const whatsappUpload = require("../middleware/whatsapp-upload");
const fs = require("fs");

let fireTrigger = async () => {}; // safe default
try {
  fireTrigger = require("../utils/automation-trigger").fireTrigger;
} catch (e) {}

const router = express.Router();

// Sub-accounts without view_all_leads only see leads assigned to them.
// Every caller of this also gets `deleted_at IS NULL` for free — a
// soft-deleted (trashed) lead is excluded from every listing/count query
// that goes through here, which is nearly all of them, without having to
// repeat the condition at each call site.
const visibilityClause = (req, paramIndex) => {
  if (isOwner(req) || hasPermission(req, "view_all_leads")) return { clause: " AND deleted_at IS NULL", params: [] };
  return { clause: ` AND assigned_to=$${paramIndex} AND deleted_at IS NULL`, params: [req.user.id] };
};

// Builds the WHERE clause + params shared by /paged and /matching-ids —
// mirrors exactly the filtering the Leads page used to do client-side over
// the full fetched table (search across name/phone/last_message/notes/
// platform, stage, platform, overdue/today, assignee, created_at range),
// just expressed in SQL instead of a JS .filter(). Kept as one function so
// the two routes can never silently drift out of sync with each other.
function buildLeadFilterClause(req, query, startIndex) {
  const { search, stage, platform, dateFilter, assignee, dateFrom, dateTo, category } = query;
  const vis = visibilityClause(req, startIndex);
  const conditions = [`user_id=$1${vis.clause}`];
  const params = [req.tenantId, ...vis.params];

  if (search?.trim()) {
    params.push(`%${search.trim()}%`);
    const p = `$${params.length}`;
    conditions.push(`(name ILIKE ${p} OR phone ILIKE ${p} OR last_message ILIKE ${p} OR notes ILIKE ${p} OR platform ILIKE ${p})`);
  }
  if (stage) {
    params.push(stage);
    conditions.push(`stage=$${params.length}`);
  }
  if (platform) {
    params.push(platform);
    conditions.push(`platform=$${params.length}`);
  }
  if (dateFilter === "overdue") {
    conditions.push(`follow_up_date < NOW()`);
  } else if (dateFilter === "today") {
    conditions.push(`follow_up_date::date = CURRENT_DATE AND follow_up_date >= NOW()`);
  }
  if (assignee === "__unassigned__") {
    conditions.push(`assigned_to IS NULL`);
  } else if (assignee) {
    params.push(parseInt(assignee));
    conditions.push(`assigned_to=$${params.length}`);
  }
  if (category === "__uncategorized__") {
    conditions.push(`category_id IS NULL`);
  } else if (category) {
    params.push(parseInt(category));
    conditions.push(`category_id=$${params.length}`);
  }
  if (dateFrom) {
    params.push(dateFrom);
    conditions.push(`created_at::date >= $${params.length}`);
  }
  if (dateTo) {
    params.push(dateTo);
    conditions.push(`created_at::date <= $${params.length}`);
  }
  return { where: conditions.join(" AND "), params, nextIndex: params.length + 1 };
}

// GET a page of leads matching the current filters — the actual fix for
// the Leads page fetching its tenant's entire table (SELECT * with no
// LIMIT) on every visit. Search/stage/platform/date/assignee filtering all
// happens in SQL now instead of over the full array in the browser.
// Returns the total matching count via a window function so pagination
// controls work without a second round trip.
router.get("/paged", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 25));
    const { where, params, nextIndex } = buildLeadFilterClause(req, req.query, 2);
    params.push(pageSize, (page - 1) * pageSize);

    const result = await pool.query(
      `SELECT *, COUNT(*) OVER() AS total_count FROM leads
       WHERE ${where} ORDER BY COALESCE(assigned_at, created_at) DESC
       LIMIT $${nextIndex} OFFSET $${nextIndex + 1}`,
      params,
    );
    const total = result.rows[0]?.total_count ? parseInt(result.rows[0].total_count) : 0;
    const rows = result.rows.map(({ total_count, ...rest }) => rest);
    res.json({ rows, total });
  } catch (e) {
    console.error("leads/paged failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET every lead matching the current filters, unpaginated — the Kanban
// board groups cards by stage across the *whole* matching set, so (unlike
// the table view) it genuinely can't work against just one page. Only
// fetched when the user actually switches to Kanban view, so the default
// (table) experience never pays this cost.
router.get("/filtered-all", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const { where, params } = buildLeadFilterClause(req, req.query, 2);
    const result = await pool.query(`SELECT * FROM leads WHERE ${where} ORDER BY COALESCE(assigned_at, created_at) DESC`, params);
    res.json(result.rows);
  } catch (e) {
    console.error("leads/filtered-all failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET just the ids matching the current filters — powers "select all N
// matching" for bulk actions, since with server-side pagination the
// browser no longer holds every matching row (just the current page) to
// derive that list from client-side the way it used to.
router.get("/matching-ids", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const { where, params } = buildLeadFilterClause(req, req.query, 2);
    const result = await pool.query(`SELECT id FROM leads WHERE ${where}`, params);
    res.json(result.rows.map((r) => r.id));
  } catch (e) {
    console.error("leads/matching-ids failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET the distinct platform values used across this tenant's leads — powers
// the "All Platforms" filter dropdown, which used to be derived client-side
// from the full fetched table (new Set(leads.map(l => l.platform))).
router.get("/platforms", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const result = await pool.query(
      `SELECT DISTINCT platform FROM leads WHERE user_id=$1 AND platform IS NOT NULL AND platform <> ''${vis.clause} ORDER BY platform`,
      [req.tenantId, ...vis.params],
    );
    res.json(result.rows.map((r) => r.platform));
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET the WhatsApp inbox's conversation list — id/name/phone/last_message/
// updated_at only, leads with a phone number, newest activity first. The
// inbox page polls this every 4s for live updates; polling the full /leads
// table (every column, every lead) that often was by far the single
// heaviest recurring cost in the app — this trims both the row set (phone
// IS NOT NULL) and the column set down to only what the chat list renders.
//
// Optional `since` (ISO timestamp): the inbox page's poll cycle passes the
// last timestamp it saw and merges the delta into what it already holds,
// instead of re-fetching (and re-serializing) every conversation on every
// 4s tick — on a tenant with a couple thousand phone-having leads that was
// genuinely re-transferring ~2000 rows, 8x/minute, whether or not anything
// had actually changed. The very first load of a page visit still has no
// `since` and returns the full list, same as before.
router.get("/whatsapp-inbox", auth, requireSubscription, requirePlanFeature("automation"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const params = [req.tenantId, ...vis.params];
    let sinceClause = "";
    if (req.query.since) {
      params.push(req.query.since);
      sinceClause = ` AND COALESCE(updated_at, created_at) > $${params.length}`;
    }
    const result = await pool.query(
      `SELECT id, name, phone, last_message, stage, updated_at, created_at FROM leads
       WHERE user_id=$1 AND phone IS NOT NULL AND phone <> ''${vis.clause}${sinceClause}
       ORDER BY COALESCE(updated_at, created_at) DESC`,
      params,
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET the small set of numbers the sidebar's notification badges need —
// polled every 60s from every page in the app (see Sidebar.js loadCounts),
// so this deliberately never pulls full row data the way /leads, /inventory
// etc. do. On a tenant with a few thousand leads, fetching the entire table
// just to count a handful of matches was measured taking 1.8s+ per poll;
// these are plain COUNT(*) queries instead, a few ms each.
router.get("/sidebar-counts", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const canViewAll = isOwner(req) || hasPermission(req, "view_all_leads");

    const queries = [
      pool.query(
        `SELECT COUNT(*) FROM leads
         WHERE user_id=$1 AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')
           AND (follow_up_date < NOW() OR follow_up_date::date = CURRENT_DATE)${vis.clause}`,
        [req.tenantId, ...vis.params],
      ),
      pool.query(
        `SELECT COUNT(*) FROM customer_orders co JOIN customers c ON c.id=co.customer_id
         LEFT JOIN order_stages os ON os.user_id=co.user_id AND os.name=co.stage
         WHERE c.user_id=$1 AND co.deleted_at IS NULL AND co.payment_type='cod'
           AND NOT COALESCE(os.excludes_dues,false) AND (co.amount - COALESCE(co.advance_paid,0)) > 0
           AND co.next_due_date::date <= CURRENT_DATE${canViewAll ? "" : " AND c.assigned_to=$2"}`,
        canViewAll ? [req.tenantId] : [req.tenantId, req.user.id],
      ),
      canViewAll
        ? pool.query("SELECT COUNT(*) FROM pending_leads WHERE user_id=$1", [req.tenantId])
        : Promise.resolve({ rows: [{ count: 0 }] }),
      pool.query(
        // LEFT JOIN, not an inner join on two user_id filters — a tenant
        // who has never opened Settings has no user_settings row at all
        // yet (it's only created on first GET /settings), and an inner
        // join would silently count zero low-stock items for them instead
        // of falling back to the same default-10 threshold /settings uses.
        `SELECT COUNT(*) FROM inventory_items ii
         LEFT JOIN user_settings us ON us.user_id = ii.user_id
         WHERE ii.user_id=$1 AND ii.stock_qty <= COALESCE(us.low_stock_threshold, 10)`,
        [req.tenantId],
      ),
      // Rows that power the Sidebar's due-follow-up POPUP specifically —
      // deliberately stricter than followup_count/due_count above in TWO
      // ways, both intentional:
      //  1. Timing: only leads whose exact follow_up_date/time has already
      //     passed (not the badge's same-day bucket) — a lead due at 5pm
      //     must not pop at 9am the same day.
      //  2. Visibility: the popup is an employee-facing "go call this
      //     lead" action, not a browsing view — it must NEVER use the
      //     general visibilityClause() (which widens to tenant-wide for
      //     anyone with view_all_leads). It's always strictly
      //     assigned_to=self for an employee, and it's never shown to an
      //     owner/superadmin at all — this query returns nothing for them,
      //     the Sidebar also never renders the popup for a non-employee.
      // ORDER BY ...DESC (not ASC): an employee who has let old overdue
      // leads pile up (real accounts have had 200+) would otherwise never
      // see a follow-up that's due RIGHT NOW — ASC + LIMIT 15 always
      // returned the 15 oldest stale leads first, permanently burying
      // anything freshly due behind that backlog. DESC surfaces the most
      // recently-due (most actionable) leads first instead.
      req.user.role === "employee"
        ? pool.query(
            `SELECT id, name, phone, notes, last_message, follow_up_date FROM leads
             WHERE user_id=$1 AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')
               AND follow_up_date < NOW() AND assigned_to=$2 AND deleted_at IS NULL
             ORDER BY follow_up_date DESC LIMIT 50`,
            [req.tenantId, req.user.id],
          )
        : Promise.resolve({ rows: [] }),
    ];
    const [followup, due, pending, lowStock, dueLeads] = await Promise.all(queries);

    res.json({
      followup_count: parseInt(followup.rows[0].count),
      due_count: parseInt(due.rows[0].count),
      pending_count: parseInt(pending.rows[0].count),
      low_stock_count: parseInt(lowStock.rows[0].count),
      due_leads: dueLeads.rows,
    });
  } catch (e) {
    console.error("sidebar-counts failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET all leads
router.get("/", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const result = await pool.query(
      `SELECT * FROM leads WHERE user_id=$1${vis.clause} ORDER BY created_at DESC`,
      [req.tenantId, ...vis.params],
    );
    res.json(result.rows);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET overdue
// "Overdue" = the exact scheduled moment (date+time) has already passed —
// not just that the calendar day has rolled over.
router.get("/overdue", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const result = await pool.query(
      `SELECT * FROM leads WHERE user_id=$1 AND follow_up_date<NOW() AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')${vis.clause} ORDER BY follow_up_date ASC`,
      [req.tenantId, ...vis.params],
    );
    res.json(result.rows);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET overdue + due-today leads together — what the Dashboard's "Team
// Follow-up Today" widget actually displays. Filters server-side instead
// of the dashboard fetching the tenant's entire lead table (every row,
// every column) just to keep the handful matching a date condition —
// same fix as /sidebar-counts below, but this one still needs to return
// real rows (the widget shows name/phone/stage), not just a count.
router.get("/followups", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const result = await pool.query(
      `SELECT * FROM leads
       WHERE user_id=$1 AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')
         AND (follow_up_date < NOW() OR follow_up_date::date = CURRENT_DATE)${vis.clause}
       ORDER BY follow_up_date ASC`,
      [req.tenantId, ...vis.params],
    );
    const overdue = [];
    const dueToday = [];
    const now = new Date();
    for (const row of result.rows) {
      const fu = row.follow_up_date ? new Date(row.follow_up_date) : null;
      if (fu && fu < now) overdue.push(row);
      else dueToday.push(row);
    }
    res.json({ overdue, today: dueToday });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// GET stats
router.get("/stats", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const visToday = visibilityClause(req, 2);
    // Customers/orders visibility is its own permission (view_all_customers),
    // independent of view_all_leads — an employee without it must only see
    // their own converted customers here, not the whole tenant's count.
    const customersVis = isOwner(req) || hasPermission(req, "view_all_customers")
      ? { clause: "", params: [] }
      : { clause: " AND assigned_to=$2", params: [req.user.id] };
    const [total, active, booked, lost, overdue, followup, customers] =
      await Promise.all([
        pool.query(`SELECT COUNT(*) FROM leads WHERE user_id=$1${vis.clause}`, [
          req.tenantId,
          ...vis.params,
        ]),
        // "Active" = not yet in a terminal stage — a literal stage='Active'
        // match was almost always 0 since new leads start on "New" and
        // tenants can rename/reorder their pipeline stages freely. Matches
        // the same Closed/Converted terminal-stage convention already used
        // by the overdue count below.
        pool.query(
          `SELECT COUNT(*) FROM leads WHERE user_id=$1 AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')${vis.clause}`,
          [req.tenantId, ...vis.params],
        ),
        pool.query(
          `SELECT COUNT(*) FROM leads WHERE user_id=$1 AND stage='Booked'${vis.clause}`,
          [req.tenantId, ...vis.params],
        ),
        // "Lost" — the other terminal stage besides Converted (won).
        pool.query(
          `SELECT COUNT(*) FROM leads WHERE user_id=$1 AND UPPER(stage) IN ('CLOSED','LOST')${vis.clause}`,
          [req.tenantId, ...vis.params],
        ),
        // Overdue: scheduled moment already passed (date+time), lead still open
        pool.query(
          `SELECT COUNT(*) FROM leads WHERE user_id=$1 AND follow_up_date<NOW() AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED')${visToday.clause}`,
          [req.tenantId, ...visToday.params],
        ),
        // Due today: same calendar day as today, and the moment hasn't passed yet
        pool.query(
          `SELECT COUNT(*) FROM leads WHERE user_id=$1 AND follow_up_date::date=CURRENT_DATE AND follow_up_date>=NOW()${visToday.clause}`,
          [req.tenantId, ...visToday.params],
        ),
        pool.query(`SELECT COUNT(*) FROM customers WHERE user_id=$1${customersVis.clause}`, [req.tenantId, ...customersVis.params]),
      ]);
    res.json({
      total: parseInt(total.rows[0].count),
      active: parseInt(active.rows[0].count),
      booked: parseInt(booked.rows[0].count),
      lost: parseInt(lost.rows[0].count),
      overdue: parseInt(overdue.rows[0].count),
      followup_today: parseInt(followup.rows[0].count),
      customers: parseInt(customers.rows[0].count),
    });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST create lead
router.post("/", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const {
    name,
    phone,
    email,
    platform,
    platform_link,
    stage,
    last_message,
    follow_up_date,
    notes,
    assigned_to,
    category_id,
  } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });

  // Employees without assign_leads can't hand a lead off to someone else, so
  // a lead they create has nowhere else to go — auto-assign it to themselves
  // instead of leaving it unassigned. Owners/assign_leads holders keep full
  // control over who a new lead lands with (including leaving it unassigned).
  const canAssign = isOwner(req) || hasPermission(req, "assign_leads");
  const finalAssignedTo = canAssign ? (assigned_to || null) : req.user.id;
  // Category is strictly an owner action (see /lead-categories) — an
  // employee's own POST never carries one through, no matter what's in
  // the request body.
  const finalCategoryId = isOwner(req) ? (category_id || null) : null;

  try {
    // Enforce max_leads plan limit (-1 = unlimited)
    const maxLeads = req.subscription?.max_leads ?? -1;
    if (maxLeads > 0) {
      const count = await pool.query("SELECT COUNT(*) FROM leads WHERE user_id=$1 AND deleted_at IS NULL", [req.tenantId]);
      if (parseInt(count.rows[0].count) >= maxLeads) {
        return res.status(403).json({
          error: "LEAD_LIMIT_REACHED",
          message: `Your plan allows a maximum of ${maxLeads} leads. Please upgrade to add more.`,
        });
      }
    }

    if (phone && phoneKey(phone)) {
      const dup = await findDuplicateLeadByPhone(req.tenantId, phone);
      if (dup) {
        return res.status(409).json({
          error: "DUPLICATE_PHONE",
          message: `A lead with this phone number already exists: "${dup.name}"`,
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO leads (user_id, assigned_to, name, phone, email, platform, platform_link, stage, last_message, follow_up_date, notes, category_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        req.tenantId,
        finalAssignedTo,
        name,
        phone || "",
        email || "",
        platform || "LinkedIn",
        platform_link || "",
        stage || "New",
        last_message || "",
        follow_up_date || null,
        notes || "",
        finalCategoryId,
      ],
    );
    const lead = result.rows[0];

    // Fire new_lead trigger
    fireTrigger("new_lead", req.tenantId, {
      name: lead.name,
      phone: lead.phone,
      email: lead.email,
    }).catch(() => {});

    res.json(lead);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// POST bulk create leads
router.post("/bulk", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req) && !hasPermission(req, "bulk_upload_leads")) {
    return res.status(403).json({ error: "Permission denied" });
  }
  const leads = req.body.leads;
  if (!Array.isArray(leads) || leads.length === 0)
    return res.status(400).json({ error: "No leads provided" });

  // Preload existing phone numbers for this tenant once, so duplicate checks
  // are O(1) per row instead of a query per row. Also catches duplicates
  // that appear more than once within the same uploaded batch.
  const existing = await pool.query(
    `SELECT regexp_replace(phone, '\\D', '', 'g') AS digits FROM leads
     WHERE user_id=$1 AND phone IS NOT NULL AND phone != ''`,
    [req.tenantId],
  );
  const seenPhones = new Set(
    existing.rows.map((r) => r.digits.slice(-10)).filter(Boolean),
  );

  let success = 0, failed = 0, duplicates = 0, pending = 0;
  const duplicateEntries = [];
  for (const lead of leads) {
    if (!lead.name?.trim()) { failed++; continue; }

    // Rows with no usable phone number (blank, or junk like "p:") don't go
    // into Leads — they go to Unverified Leads for manual review instead.
    const rawPhone = lead.phone;
    if (!isValidPhone(rawPhone)) {
      const added = await savePendingLead(req.tenantId, {
        name: lead.name.trim(),
        email: lead.email || "",
        platform: lead.platform || "Other",
        notes: lead.notes || "Auto-captured from bulk upload (no valid phone)",
      });
      if (added) pending++; else duplicates++;
      continue;
    }
    const phone = cleanPhoneValue(rawPhone);

    const key = phoneKey(phone);
    if (key && seenPhones.has(key)) {
      duplicates++;
      if (duplicateEntries.length < 20) {
        duplicateEntries.push({ name: lead.name.trim(), phone });
      }
      continue;
    }

    try {
      await pool.query(
        `INSERT INTO leads (user_id, name, phone, email, platform, platform_link, stage, last_message, follow_up_date, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          req.tenantId,
          lead.name.trim(),
          phone,
          lead.email || "",
          lead.platform || "Other",
          lead.platform_link || "",
          lead.stage || "New",
          lead.last_message || "",
          lead.follow_up_date || null,
          lead.notes || "",
        ]
      );
      success++;
      if (key) seenPhones.add(key);
    } catch { failed++; }
  }
  res.json({ success, failed, duplicates, pending, duplicateEntries });
});

// PUT bulk assign leads to an employee
router.put("/bulk-assign", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { lead_ids, assigned_to } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0)
    return res.status(400).json({ error: "No leads selected" });
  if (!isOwner(req) && !hasPermission(req, "assign_leads"))
    return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `UPDATE leads SET assigned_to=$1, updated_at=NOW(), assigned_at=NOW()
       WHERE id = ANY($2::int[]) AND user_id=$3`,
      [assigned_to || null, lead_ids, req.tenantId],
    );
    // Mirror onto any already-converted Customers for these leads (see the
    // single-lead PUT above for why this has to happen here too).
    await pool.query(
      `UPDATE customers SET assigned_to=$1, updated_at=NOW() WHERE lead_id = ANY($2::int[]) AND user_id=$3`,
      [assigned_to || null, lead_ids, req.tenantId],
    );
    res.json({ updated: result.rowCount });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT bulk change stage for a set of leads
router.put("/bulk-stage", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { lead_ids, stage } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0)
    return res.status(400).json({ error: "No leads selected" });
  if (!stage) return res.status(400).json({ error: "Stage is required" });
  if (!isOwner(req) && !hasPermission(req, "assign_leads"))
    return res.status(403).json({ error: "Permission denied" });
  try {
    // Leads moving INTO "Converted" for the first time also need the
    // Customers-mirror + automation trigger, same as a single-lead edit.
    let toConvert = [];
    if (stage === "Converted") {
      const existing = await pool.query(
        `SELECT id, name, phone, email, platform, platform_link, stage
         FROM leads WHERE id = ANY($1::int[]) AND user_id=$2 AND stage != 'Converted'`,
        [lead_ids, req.tenantId],
      );
      toConvert = existing.rows;
    }

    const result = await pool.query(
      `UPDATE leads SET stage=$1, updated_at=NOW()
       WHERE id = ANY($2::int[]) AND user_id=$3`,
      [stage, lead_ids, req.tenantId],
    );

    for (const lead of toConvert) {
      await getOrCreateCustomerFromLead(req.tenantId, lead);
    }

    res.json({ updated: result.rowCount });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT bulk assign a category to a set of leads — owner-only, same as the
// single-lead PUT's category_id handling and /lead-categories itself.
// category_id: null clears the category back to uncategorised.
router.put("/bulk-category", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { lead_ids, category_id } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0)
    return res.status(400).json({ error: "No leads selected" });
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `UPDATE leads SET category_id=$1, updated_at=NOW()
       WHERE id = ANY($2::int[]) AND user_id=$3`,
      [category_id || null, lead_ids, req.tenantId],
    );
    res.json({ updated: result.rowCount });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET export leads to Excel — either an explicit `lead_ids` selection (the
// Leads page's checkbox-driven "Export Selected"), or, with no lead_ids,
// every lead matching the normal filter params (stage/platform/search/
// assignee/etc. — see buildLeadFilterClause) so a report like "export all
// of Priya's Lost leads" doesn't require selecting hundreds of rows by
// hand across pages first. visibilityClause still applies either way, so
// an employee without view_all_leads can only ever export leads actually
// assigned to them, same as every other leads listing.
router.get("/export-excel", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const ids = (req.query.lead_ids || "")
    .toString()
    .split(",")
    .map((s) => parseInt(s.trim()))
    .filter((n) => !isNaN(n));
  try {
    let result;
    if (ids.length > 0) {
      const vis = visibilityClause(req, 3);
      result = await pool.query(
        `SELECT l.*, e.name AS assigned_name, cat.name AS category_name
         FROM leads l
         LEFT JOIN users e ON e.id = l.assigned_to
         LEFT JOIN lead_categories cat ON cat.id = l.category_id
         WHERE l.user_id=$1 AND l.id = ANY($2::int[])${vis.clause}
         ORDER BY l.created_at DESC`,
        [req.tenantId, ids, ...vis.params],
      );
    } else {
      // The CTE keeps buildLeadFilterClause's bare (unaliased) column
      // references working exactly as every other caller uses them — only
      // the outer SELECT introduces the users/lead_categories joins, where
      // everything is explicitly qualified, so there's no ambiguous
      // "name" between leads.name and users.name.
      const { where, params } = buildLeadFilterClause(req, req.query, 2);
      result = await pool.query(
        `WITH matched AS (SELECT * FROM leads WHERE ${where})
         SELECT matched.*, e.name AS assigned_name, cat.name AS category_name
         FROM matched
         LEFT JOIN users e ON e.id = matched.assigned_to
         LEFT JOIN lead_categories cat ON cat.id = matched.category_id
         ORDER BY matched.created_at DESC`,
        params,
      );
      if (result.rows.length === 0) return res.status(400).json({ error: "No leads match this filter" });
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Leads");
    sheet.columns = [
      { header: "Name", key: "name", width: 24 },
      { header: "Phone", key: "phone", width: 16 },
      { header: "Email", key: "email", width: 26 },
      { header: "Platform", key: "platform", width: 14 },
      { header: "Platform Link", key: "platform_link", width: 30 },
      { header: "Stage", key: "stage", width: 14 },
      { header: "Category", key: "category_name", width: 16 },
      { header: "Assigned To", key: "assigned_name", width: 20 },
      { header: "Follow-up Date", key: "follow_up_date", width: 20 },
      { header: "Notes", key: "notes", width: 32 },
      { header: "Last Message", key: "last_message", width: 32 },
      { header: "Created At", key: "created_at", width: 20 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const row of result.rows) {
      sheet.addRow({
        name: row.name,
        phone: row.phone || "",
        email: row.email || "",
        platform: row.platform || "",
        platform_link: row.platform_link || "",
        stage: row.stage || "",
        category_name: row.category_name || "",
        assigned_name: row.assigned_name || "",
        follow_up_date: row.follow_up_date ? row.follow_up_date.toISOString().slice(0, 16).replace("T", " ") : "",
        notes: row.notes || "",
        last_message: row.last_message || "",
        created_at: row.created_at ? row.created_at.toISOString().slice(0, 10) : "",
      });
    }

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="leads-export-${new Date().toISOString().split("T")[0]}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error("leads/export-excel failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT reset a batch of leads back to "fresh" — recycles old/stuck leads
// (assigned to someone, worked on, going nowhere) back into something that
// looks exactly like a brand-new lead so the owner can hand it out again.
// Owner-only, since it wipes everything accumulated on the lead: assignment,
// follow-up, notes, remarks (lead_messages) and admin notes. Leads already
// Converted are skipped — resetting one would desync the Customer record
// it already created.
router.put("/bulk-reset-fresh", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { lead_ids } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0)
    return res.status(400).json({ error: "No leads selected" });
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const freshStage = await pool.query(
      "SELECT name FROM stages WHERE user_id=$1 ORDER BY sort_order ASC, id ASC LIMIT 1",
      [req.tenantId],
    );
    const stageName = freshStage.rows[0]?.name || "New";

    const eligible = await pool.query(
      `SELECT id FROM leads WHERE id = ANY($1::int[]) AND user_id=$2 AND UPPER(stage) <> 'CONVERTED'`,
      [lead_ids, req.tenantId],
    );
    const eligibleIds = eligible.rows.map((r) => r.id);
    const skipped = lead_ids.length - eligibleIds.length;
    if (eligibleIds.length === 0) {
      return res.json({ updated: 0, skipped });
    }

    await pool.query(
      `UPDATE leads SET
         assigned_to=NULL, assigned_at=NULL, stage=$1, follow_up_date=NULL,
         followup_reminder_sent_date=NULL, notes='', last_message='',
         category_id=NULL, updated_at=NOW()
       WHERE id = ANY($2::int[]) AND user_id=$3`,
      [stageName, eligibleIds, req.tenantId],
    );
    await pool.query("DELETE FROM lead_messages WHERE lead_id = ANY($1::int[])", [eligibleIds]);
    await pool.query("DELETE FROM lead_admin_notes WHERE lead_id = ANY($1::int[])", [eligibleIds]);

    res.json({ updated: eligibleIds.length, skipped });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE bulk delete leads (owner or delete_leads permission)
router.delete("/bulk", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { lead_ids } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0)
    return res.status(400).json({ error: "No leads selected" });
  if (!isOwner(req) && !hasPermission(req, "delete_leads"))
    return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `UPDATE leads SET deleted_at=NOW() WHERE id = ANY($1::int[]) AND user_id=$2 AND deleted_at IS NULL`,
      [lead_ids, req.tenantId],
    );
    res.json({ deleted: result.rowCount });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET employee-wise lead report (owner / view_all_leads only)
router.get("/report/by-employee", auth, requireSubscription, requirePlanFeature("employees"), async (req, res) => {
  if (!isOwner(req) && !hasPermission(req, "view_all_leads"))
    return res.status(403).json({ error: "Permission denied" });
  try {
    const emps = await pool.query(
      `SELECT id, name, role_label FROM users WHERE parent_id=$1 ORDER BY name ASC`,
      [req.tenantId],
    );

    // Optional date range — filters which leads are counted by when they
    // were created, so the report can answer "how did the team do this
    // week/month" instead of only ever showing the whole-pipeline snapshot.
    const { from, to } = req.query;
    const conditions = ["user_id=$1"];
    const params = [req.tenantId];
    if (from) {
      params.push(from);
      conditions.push(`created_at::date >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      conditions.push(`created_at::date <= $${params.length}`);
    }

    // Stage-level counts for leads under this tenant (within the date
    // range, if one was given)
    const stageCounts = await pool.query(
      `SELECT
         assigned_to,
         stage,
         COUNT(*) AS cnt,
         COUNT(CASE WHEN follow_up_date < NOW() AND UPPER(stage) NOT IN ('CLOSED','LOST','CONVERTED') THEN 1 END) AS overdue
       FROM leads WHERE ${conditions.join(" AND ")}
       GROUP BY assigned_to, stage`,
      params,
    );

    res.json({ employees: emps.rows, stage_counts: stageCounts.rows });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT update lead
router.put("/:id", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const {
    name,
    phone,
    email,
    platform,
    platform_link,
    stage,
    last_message,
    follow_up_date,
    notes,
    assigned_to,
    category_id,
  } = req.body;
  try {
    const existing = await pool.query(
      "SELECT * FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    const lead = existing.rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });

    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    const isAssignee = lead.assigned_to === req.user.id;
    if (!canSeeAll && !isAssignee) {
      return res.status(403).json({ error: "Permission denied" });
    }

    const canAssign = isOwner(req) || hasPermission(req, "assign_leads");
    const nextAssignedTo = canAssign && assigned_to !== undefined
      ? (assigned_to || null)
      : lead.assigned_to;

    // Category assignment is owner-only (see /lead-categories) — an
    // employee saving the rest of a lead's form never changes it, even if
    // the request body happened to carry a value.
    const nextCategoryId = isOwner(req) && category_id !== undefined
      ? (category_id || null)
      : lead.category_id;

    // Name stays editable by whoever can already touch this lead (assignee
    // or above) — only the more sensitive contact/source fields (phone,
    // email, platform, platform_link) require owner or edit_lead_details.
    const canEditDetails = isOwner(req) || hasPermission(req, "edit_lead_details");
    const nextName = name || lead.name;
    const nextPhone = canEditDetails ? (phone ?? lead.phone) : lead.phone;
    const nextEmail = canEditDetails ? (email ?? lead.email) : lead.email;
    const nextPlatform = canEditDetails ? (platform || lead.platform) : lead.platform;
    const nextPlatformLink = canEditDetails ? (platform_link ?? lead.platform_link) : lead.platform_link;

    if (nextPhone && phoneKey(nextPhone) !== phoneKey(lead.phone)) {
      const dup = await findDuplicateLeadByPhone(req.tenantId, nextPhone, lead.id);
      if (dup) {
        return res.status(409).json({
          error: "DUPLICATE_PHONE",
          message: `A lead with this phone number already exists: "${dup.name}"`,
        });
      }
    }

    const oldStage = lead.stage;
    // assigned_at only moves when assigned_to actually changes value — not
    // on every save of this form (which touches assigned_to on every
    // request regardless of whether the value is different) — otherwise
    // editing a note or fixing a typo would also bump the lead to the top
    // of the "recently assigned" sort, which isn't what that sort means.
    const assignmentChanged = nextAssignedTo !== lead.assigned_to;
    const result = await pool.query(
      `UPDATE leads SET name=$1, phone=$2, email=$3, platform=$4, platform_link=$5,
       stage=$6, last_message=$7, follow_up_date=$8, notes=$9, assigned_to=$10, category_id=$14, updated_at=NOW(),
       assigned_at=CASE WHEN $13 THEN NOW() ELSE assigned_at END
       WHERE id=$11 AND user_id=$12 RETURNING *`,
      [
        nextName,
        nextPhone,
        nextEmail,
        nextPlatform,
        nextPlatformLink,
        stage,
        last_message,
        follow_up_date || null,
        notes,
        nextAssignedTo,
        req.params.id,
        req.tenantId,
        assignmentChanged,
        nextCategoryId,
      ],
    );
    const updated = result.rows[0];

    // Auto-create customer when converted (only once)
    if (stage === "Converted" && oldStage !== "Converted") {
      await getOrCreateCustomerFromLead(req.tenantId, updated);
    }

    // Keep the linked Customer record's assignment in sync — a customer is
    // only ever created from a lead, but assignment can keep changing on the
    // Leads page long after conversion, and that shouldn't silently drift
    // out of sync with the Customers view.
    await pool.query(
      `UPDATE customers SET assigned_to=$1, updated_at=NOW() WHERE lead_id=$2 AND user_id=$3`,
      [updated.assigned_to, updated.id, req.tenantId],
    );

    res.json(updated);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET a single lead — powers the Sidebar's follow-up popup's "Follow Up
// Now" deep link (/leads?openLead=<id>), which needs the full row to open
// LeadModal directly from any page, not just the ones that already hold a
// fetched list in memory.
router.get("/:id", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    const lead = result.rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });
    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    if (!canSeeAll && lead.assigned_to !== req.user.id) {
      return res.status(403).json({ error: "Permission denied" });
    }
    res.json(lead);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// POST — consciously skip a due follow-up instead of acting on it now.
// Deliberately does NOT touch leads.follow_up_date (confirmed with the
// tenant): the lead stays visibly overdue everywhere else (dashboard,
// sidebar badge, WhatsApp inbox sort) as a signal to the owner, and the
// popup itself won't re-fire for this same follow_up_date because the
// Sidebar's existing per-lead dismiss map already keys on it. This is what
// actually stops the nagging — the row here is purely an audit trail for
// the owner-facing Ignored Follow-ups view, not a status flag read back
// anywhere else.
router.post("/:id/ignore-followup", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const reason = (req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required" });
  try {
    const existing = await pool.query(
      "SELECT * FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    const lead = existing.rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });

    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    if (!canSeeAll && lead.assigned_to !== req.user.id) {
      return res.status(403).json({ error: "Permission denied" });
    }

    await pool.query(
      `INSERT INTO follow_up_ignores (user_id, lead_id, ignored_by, reason, follow_up_date_at_time)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.tenantId, lead.id, req.user.id, reason, lead.follow_up_date],
    );
    res.json({ success: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET the owner-facing audit list of every ignored follow-up — tenant
// owner only (not employees, even ones with view_all_leads — this is a
// deliberate exception to the usual visibility rule, same idea as other
// owner-only reporting views like Reports).
router.get("/ignored-followups/list", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const { employeeId, dateFrom, dateTo } = req.query;
    const conditions = ["f.user_id=$1"];
    const params = [req.tenantId];
    if (employeeId) {
      params.push(employeeId);
      conditions.push(`f.ignored_by=$${params.length}`);
    }
    if (dateFrom) {
      params.push(dateFrom);
      conditions.push(`f.created_at::date >= $${params.length}`);
    }
    if (dateTo) {
      params.push(dateTo);
      conditions.push(`f.created_at::date <= $${params.length}`);
    }
    const result = await pool.query(
      `SELECT f.id, f.reason, f.follow_up_date_at_time, f.created_at,
              l.id AS lead_id, l.name AS lead_name, l.phone AS lead_phone,
              u.id AS employee_id, u.name AS employee_name
       FROM follow_up_ignores f
       LEFT JOIN leads l ON l.id = f.lead_id
       LEFT JOIN users u ON u.id = f.ignored_by
       WHERE ${conditions.join(" AND ")}
       ORDER BY f.created_at DESC`,
      params,
    );
    res.json(result.rows);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE lead — soft delete (moves to Trash, see /trash below) so an
// accidental delete is recoverable. Still scoped to this tenant +
// deleted_at IS NULL so re-"deleting" an already-trashed lead is a no-op
// rather than an error.
router.delete("/:id", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req) && !hasPermission(req, "delete_leads")) {
    return res.status(403).json({ error: "Permission denied" });
  }
  try {
    await pool.query("UPDATE leads SET deleted_at=NOW() WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL", [
      req.params.id,
      req.tenantId,
    ]);
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// ── Trash — owner-only. Deliberately placed right after the single DELETE
// route above and BEFORE any other `/:id`-shaped route further down so
// "trash" is never swallowed as a lead id.
router.get("/trash/all", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `SELECT l.*, e.name AS assigned_name FROM leads l
       LEFT JOIN users e ON e.id = l.assigned_to
       WHERE l.user_id=$1 AND l.deleted_at IS NOT NULL
       ORDER BY l.deleted_at DESC`,
      [req.tenantId],
    );
    res.json(result.rows);
  } catch (e) {
    console.error("leads/trash failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/trash/:id/restore", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      "UPDATE leads SET deleted_at=NULL WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL RETURNING id",
      [req.params.id, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Lead not found in trash" });
    res.json({ success: true });
  } catch (e) {
    console.error("leads/trash restore failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Permanently removes a lead from trash — unlike the soft DELETE above,
// this really is unrecoverable (cascades to lead_messages/lead_admin_notes
// same as the old hard-delete always did).
router.delete("/trash/:id", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      "DELETE FROM leads WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL RETURNING id",
      [req.params.id, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Lead not found in trash" });
    res.json({ success: true });
  } catch (e) {
    console.error("leads/trash permanent-delete failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET conversation log for a lead — pass ?channel=whatsapp to get only real
// WhatsApp messages (used by the WhatsApp-styled chat views); omitted, this
// returns everything including private call-log notes (LeadModal's own
// "Conversation Log" view, which is plain text, not chat bubbles, and is
// meant to show the telecaller's full history including their own notes).
router.get("/:id/messages", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  try {
    const lead = await pool.query(
      "SELECT id, assigned_to FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });
    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    if (!canSeeAll && lead.rows[0].assigned_to !== req.user.id) {
      return res.status(403).json({ error: "Permission denied" });
    }

    const channelClause = req.query.channel === "whatsapp" ? " AND lm.channel='whatsapp'" : "";
    const result = await pool.query(
      `SELECT lm.*, u.name as author_name FROM lead_messages lm
       LEFT JOIN users u ON u.id = lm.user_id
       WHERE lm.lead_id=$1${channelClause} ORDER BY lm.message_date DESC, lm.created_at DESC`,
      [req.params.id],
    );
    res.json(result.rows);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST add a dated conversation entry — a private call-log note (e.g. "what
// was discussed on this call"), never actually sent anywhere. channel is
// always 'call_log' here; only the real /whatsapp-send routes below use
// 'whatsapp' — this is what keeps these notes out of the WhatsApp chat
// views instead of looking like a message that was actually delivered.
router.post("/:id/messages", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  const { message, message_date } = req.body;
  if (!message) return res.status(400).json({ error: "Message required" });
  try {
    const lead = await pool.query(
      "SELECT id, assigned_to FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });
    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    if (!canSeeAll && lead.rows[0].assigned_to !== req.user.id) {
      return res.status(403).json({ error: "Permission denied" });
    }

    const result = await pool.query(
      `INSERT INTO lead_messages (lead_id, user_id, message, message_date, channel)
       VALUES ($1,$2,$3,$4,'call_log') RETURNING *`,
      [req.params.id, req.user.id, message, message_date || new Date().toISOString()],
    );

    await pool.query(
      "UPDATE leads SET last_message=$1, updated_at=NOW() WHERE id=$2",
      [message, req.params.id],
    );

    res.json(result.rows[0]);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Admin-only private notes on a lead — deliberately separate from the
// Remarks/conversation log above, which any assigned employee can read and
// add to. These are gated to isOwner(req) alone (not a permission flag,
// since even an employee granted every other permission must never see or
// add these) and never returned from any employee-facing route.
router.get("/:id/admin-notes", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const lead = await pool.query("SELECT id FROM leads WHERE id=$1 AND user_id=$2", [req.params.id, req.tenantId]);
    if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });

    const result = await pool.query(
      `SELECT lan.*, u.name as author_name FROM lead_admin_notes lan
       LEFT JOIN users u ON u.id = lan.user_id
       WHERE lan.lead_id=$1 ORDER BY lan.created_at DESC`,
      [req.params.id],
    );
    res.json(result.rows);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/:id/admin-notes", auth, requireSubscription, requirePlanFeature("core"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  const note = (req.body.note || "").trim();
  if (!note) return res.status(400).json({ error: "Note is required" });
  try {
    const lead = await pool.query("SELECT id FROM leads WHERE id=$1 AND user_id=$2", [req.params.id, req.tenantId]);
    if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });

    const result = await pool.query(
      `INSERT INTO lead_admin_notes (lead_id, user_id, note) VALUES ($1,$2,$3)
       RETURNING *, (SELECT name FROM users WHERE id=$2) as author_name`,
      [req.params.id, req.user.id, note],
    );
    res.json(result.rows[0]);
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});

// POST send a live WhatsApp reply — unlike the note-only route above, this
// actually calls Meta's API to deliver the message, then logs it the same
// way an inbound message gets logged, so the two sides of the conversation
// sit in one thread.
router.post("/:id/whatsapp-send", auth, requireSubscription, requirePlanFeature("automation"), async (req, res) => {
  const { message } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: "Message required" });
  try {
    const lead = await pool.query(
      "SELECT id, phone, assigned_to FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });
    const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
    if (!canSeeAll && lead.rows[0].assigned_to !== req.user.id) {
      return res.status(403).json({ error: "Permission denied" });
    }
    if (!lead.rows[0].phone) return res.status(400).json({ error: "This lead has no phone number" });

    const credsRes = await pool.query(
      "SELECT * FROM automation_credentials WHERE user_id=$1",
      [req.tenantId],
    );
    const creds = credsRes.rows[0];
    if (!creds?.whatsapp_enabled) {
      return res.status(400).json({ error: "WhatsApp isn't connected — set it up under Automation first" });
    }

    const metaResult = await sendWhatsAppViaMeta(creds, lead.rows[0].phone, message.trim());
    const waMessageId = metaResult?.messages?.[0]?.id || null;

    const result = await pool.query(
      `INSERT INTO lead_messages (lead_id, user_id, message, message_date, direction, wa_message_id, wa_status, channel)
       VALUES ($1,$2,$3,NOW(),'out',$4,'accepted','whatsapp') RETURNING *`,
      [req.params.id, req.user.id, message.trim(), waMessageId],
    );
    await pool.query(
      "UPDATE leads SET last_message=$1, updated_at=NOW() WHERE id=$2",
      [message.trim(), req.params.id],
    );

    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message || "Failed to send WhatsApp message" });
  }
});

const WA_TYPE_BY_MIME_PREFIX = { image: "image", audio: "audio", video: "video" };

// POST send a live WhatsApp media reply (image/document/audio/video) —
// same idea as the text route above, but the file goes to Meta's media
// store first and gets referenced by id in the actual message.
router.post(
  "/:id/whatsapp-send-media",
  auth,
  requireSubscription,
  requirePlanFeature("automation"),
  (req, res) => {
    whatsappUpload.single("file")(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      try {
        const lead = await pool.query(
          "SELECT id, phone, assigned_to FROM leads WHERE id=$1 AND user_id=$2",
          [req.params.id, req.tenantId],
        );
        if (!lead.rows[0]) return res.status(404).json({ error: "Lead not found" });
        const canSeeAll = isOwner(req) || hasPermission(req, "view_all_leads");
        if (!canSeeAll && lead.rows[0].assigned_to !== req.user.id) {
          return res.status(403).json({ error: "Permission denied" });
        }
        if (!lead.rows[0].phone) return res.status(400).json({ error: "This lead has no phone number" });

        const credsRes = await pool.query("SELECT * FROM automation_credentials WHERE user_id=$1", [req.tenantId]);
        const creds = credsRes.rows[0];
        if (!creds?.whatsapp_enabled) {
          return res.status(400).json({ error: "WhatsApp isn't connected — set it up under Automation first" });
        }

        const mimePrefix = req.file.mimetype.split("/")[0];
        const type = WA_TYPE_BY_MIME_PREFIX[mimePrefix] || "document";
        const buffer = fs.readFileSync(req.file.path);
        const caption = (req.body.caption || "").trim();

        const metaResult = await sendWhatsAppMediaViaMeta(creds, lead.rows[0].phone, {
          buffer,
          mimeType: req.file.mimetype,
          filename: req.file.originalname,
          type,
          caption,
        });
        const waMessageId = metaResult?.messages?.[0]?.id || null;

        const mediaUrl = `/uploads/whatsapp-media/${req.file.filename}`;
        const result = await pool.query(
          `INSERT INTO lead_messages (lead_id, user_id, message, message_date, direction, media_url, media_type, media_name, wa_message_id, wa_status, channel)
           VALUES ($1,$2,$3,NOW(),'out',$4,$5,$6,$7,'accepted','whatsapp') RETURNING *`,
          [req.params.id, req.user.id, caption || `[${type}]`, mediaUrl, type, req.file.originalname, waMessageId],
        );
        await pool.query(
          "UPDATE leads SET last_message=$1, updated_at=NOW() WHERE id=$2",
          [caption || `[${type}]`, req.params.id],
        );

        res.json(result.rows[0]);
      } catch (e) {
        res.status(500).json({ error: e.message || "Failed to send WhatsApp media" });
      }
    });
  },
);

// POST fulfil an order for a lead — creates/reuses the matching Customer
// record (same as a stage-based conversion) and logs the order + items
// against it. Used by the "Fulfill Order" action shown once a lead reaches
// the admin-configured order-fulfillment stage. Open to every employee, no
// permission required — anyone working a lead should be able to log its
// order without needing to be granted manage_customers separately.
router.post("/:id/fulfill-order", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  const {
    name,
    email,
    alternate_phone,
    address,
    city,
    state,
    pincode,
    amount,
    payment_type,
    advance_paid,
    next_due_date,
    tracking_id,
    provider,
    order_type,
    stage,
    notes,
    items,
    package_weight_kg,
    package_length_cm,
    package_width_cm,
    package_height_cm,
  } = req.body;

  try {
    const leadRes = await pool.query(
      "SELECT * FROM leads WHERE id=$1 AND user_id=$2",
      [req.params.id, req.tenantId],
    );
    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });

    const customer = await getOrCreateCustomerFromLead(req.tenantId, lead);

    await pool.query(
      `UPDATE customers SET name=COALESCE($1, name), email=COALESCE($2, email),
       alternate_phone=$3, address=$4, pincode=$5, updated_at=NOW() WHERE id=$6 AND user_id=$7`,
      [
        name || null,
        email || null,
        alternate_phone || "",
        address || "",
        pincode || "",
        customer.id,
        req.tenantId,
      ],
    );

    // Prepaid orders are fully collected up front — advance_paid always
    // equals the order amount so the balance-due math elsewhere ("amount -
    // advance_paid") comes out to zero without needing a separate branch.
    const orderAmount = parseFloat(amount) || 0;
    const isCod = payment_type === "cod";
    const orderAdvance = isCod ? parseFloat(advance_paid) || 0 : orderAmount;

    const orderRes = await pool.query(
      `INSERT INTO customer_orders
        (user_id, customer_id, address, city, state, pincode, amount, payment_type, advance_paid, next_due_date, tracking_id, provider, stage, notes, package_weight_kg, package_length_cm, package_width_cm, package_height_cm, created_by, order_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [
        req.tenantId,
        customer.id,
        address || "",
        city || "",
        state || "",
        pincode || "",
        orderAmount,
        isCod ? "cod" : "prepaid",
        orderAdvance,
        next_due_date || null,
        tracking_id || "",
        provider || "",
        stage || "",
        notes || "",
        package_weight_kg !== undefined && package_weight_kg !== "" ? parseFloat(package_weight_kg) : null,
        package_length_cm !== undefined && package_length_cm !== "" ? parseFloat(package_length_cm) : null,
        package_width_cm !== undefined && package_width_cm !== "" ? parseFloat(package_width_cm) : null,
        package_height_cm !== undefined && package_height_cm !== "" ? parseFloat(package_height_cm) : null,
        req.user.id,
        order_type === "REPEAT" ? "REPEAT" : "FRESH",
      ],
    );
    const order = orderRes.rows[0];

    const itemRows = Array.isArray(items) ? items.filter((i) => i?.name?.trim()) : [];
    for (const item of itemRows) {
      const qty = parseInt(item.quantity) || 1;
      const invId = item.inventory_item_id ? parseInt(item.inventory_item_id) : null;
      await pool.query(
        "INSERT INTO order_items (order_id, inventory_item_id, name, quantity, price) VALUES ($1,$2,$3,$4,$5)",
        [order.id, invId, item.name.trim(), qty, parseFloat(item.price) || 0],
      );
    }

    // If the admin has marked any stage(s) as a stock-deduct trigger, only
    // draw down inventory now when this order is already starting on one of
    // them — otherwise it waits for a later stage change (see the order PUT
    // route in customers.js). No deduct stage configured anywhere means
    // "not using this feature" — keep the original immediate-deduct behavior.
    const stageRows = await getStageStockActions(req.tenantId);
    if (!anyDeductStageConfigured(stageRows) || isDeductStage(stageRows, stage || "")) {
      await deductStockForOrder(order.id, req.tenantId);
      // Same moment stock draws down is when the order should ship — create
      // it at whichever courier was picked (no-op if none was selected).
      await createCourierShipmentForOrder(order.id, req.tenantId);
    }
    // Rare, but an order can be fulfilled directly onto a delivered stage
    // (e.g. a walk-in sale logged after the fact) — the Sales Report needs
    // delivered_at set for it too, same as the stage-change path below.
    if (isDeliveredStage(stageRows, stage || "")) {
      await pool.query("UPDATE customer_orders SET delivered_at=NOW() WHERE id=$1", [order.id]);
    }

    res.json({ customer_id: customer.id, order_id: order.id });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
