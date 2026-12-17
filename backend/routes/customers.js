const express = require("express");
const { pool } = require("../db");
const { auth, requirePermission, requireSubscription, requirePlanFeature } = require("../middleware/auth");
const { fireTrigger } = require("../utils/automation-trigger");
const { isOwner, hasPermission } = require("../utils/permissions");
const { getStageStockActions, isDeductStage, isRestoreStage, isDeliveredStage, deductStockForOrder, restoreStockForOrder } = require("../utils/inventory");
const { createCourierShipmentForOrder } = require("../utils/courier-shipment");
const { PROVIDERS } = require("../utils/delivery-providers");
const { streamOrderInvoice, formatInvoiceNumber } = require("../utils/invoice");
const ExcelJS = require("exceljs");
const upload = require("../middleware/upload");

const router = express.Router();

// Employees only see customers assigned to them, unless granted
// view_all_customers — same override pattern as Leads' view_all_leads.
// (Previously this was a strict admin-sees-all / employee-sees-own split
// with no override at all, which blocked roles like a dispatch/ops
// employee who needs every order to ship/invoice but has none personally
// assigned to them.)
// Every caller of this also gets `c.deleted_at IS NULL` for free — a
// soft-deleted (trashed) customer is excluded from every listing/count
// query that goes through here (customerAggCTE, GET/UPDATE/DELETE by id,
// bulk-delete) without having to repeat the condition at each call site.
const visibilityClause = (req, paramIndex) => {
  if (isOwner(req) || hasPermission(req, "view_all_customers")) return { clause: " AND c.deleted_at IS NULL", params: [] };
  return { clause: ` AND c.assigned_to=$${paramIndex} AND c.deleted_at IS NULL`, params: [req.user.id] };
};

// Shared aggregation — same shape the old full-fetch GET / used, now reused
// as a CTE by /paged, /stats, and /matching-ids so all three agree on what
// a "customer row" looks like (including the derived latest_order_* /
// last_activity_at columns that search/stage/date filters key off below).
function customerAggCTE(visClause) {
  return `
    SELECT c.*, u.name AS assigned_to_name,
      -- Cancelled/returned orders (stage flagged excludes_dues) no longer
      -- count as a real sale at all — excluded from order value and
      -- collected the same way they're already excluded from what's
      -- still owed, so Total = Collected + Pending always reconciles
      -- instead of a cancelled order's value silently inflating Total.
      COALESCE(SUM(CASE WHEN NOT COALESCE(os_due.excludes_dues,false) THEN co.advance_paid ELSE 0 END),0) AS total_collected,
      COALESCE(SUM(CASE WHEN NOT COALESCE(os_due.excludes_dues,false) THEN co.amount ELSE 0 END),0) AS total_order_value,
      COALESCE(SUM(CASE WHEN co.payment_type='cod' AND NOT COALESCE(os_due.excludes_dues,false) THEN co.amount - COALESCE(co.advance_paid,0) ELSE 0 END),0) AS total_due_amount,
      -- Surfaced separately so cancelled money isn't just silently
      -- dropped from the totals above — it's visible as its own figure.
      COALESCE(SUM(CASE WHEN COALESCE(os_due.excludes_dues,false) THEN co.amount ELSE 0 END),0) AS cancelled_amount,
      COALESCE(COUNT(CASE WHEN COALESCE(os_due.excludes_dues,false) THEN 1 END),0) AS cancelled_order_count,
      (SELECT MIN(co2.next_due_date) FROM customer_orders co2
       LEFT JOIN order_stages os2 ON os2.user_id=co2.user_id AND os2.name=co2.stage
       WHERE co2.customer_id=c.id AND co2.payment_type='cod' AND co2.deleted_at IS NULL
         AND NOT COALESCE(os2.excludes_dues,false)
         AND (co2.amount - COALESCE(co2.advance_paid,0)) > 0) AS next_due_date,
      -- Whichever is more recent — the customer being added, or their most
      -- recent order — is what "just happened" for this customer, and
      -- what the list is sorted by so new activity always floats to top.
      GREATEST(c.created_at, COALESCE(MAX(co.created_at), c.created_at)) AS last_activity_at,
      (SELECT co3.id FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_id,
      (SELECT co3.created_at FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_created_at,
      (SELECT co3.stage FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_stage,
      (SELECT COALESCE(co3.stage_changed_at, co3.created_at) FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_stage_changed_at,
      (SELECT co3.amount FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_amount,
      (SELECT co3.payment_type FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_payment_type,
      (SELECT co3.tracking_id FROM customer_orders co3
       WHERE co3.customer_id=c.id AND co3.deleted_at IS NULL
       ORDER BY co3.created_at DESC LIMIT 1) AS latest_order_tracking_id,
      (SELECT COUNT(*) FROM customer_orders co4
       WHERE co4.customer_id=c.id AND co4.deleted_at IS NULL) AS order_count
    FROM customers c
    LEFT JOIN customer_orders co ON co.customer_id=c.id AND co.deleted_at IS NULL
    LEFT JOIN order_stages os_due ON os_due.user_id=co.user_id AND os_due.name=co.stage
    LEFT JOIN users u ON u.id=c.assigned_to
    WHERE c.user_id=$1${visClause}
    GROUP BY c.id, u.name
  `;
}

// Search/stage/date filters, applied on top of the agg CTE above (they key
// off latest_order_stage / latest_order_stage_changed_at, which only exist
// post-aggregation). Mirrors the page's old client-side `filtered` useMemo.
function buildCustomerFilterClause(query, startIndex) {
  const { search, stage, dateFrom, dateTo, assignee } = query;
  const conditions = [];
  const params = [];
  let idx = startIndex;
  if (search && search.trim()) {
    params.push(`%${search.trim()}%`);
    const p = `$${idx}`;
    idx++;
    conditions.push(`(name ILIKE ${p} OR phone ILIKE ${p} OR email ILIKE ${p} OR latest_order_tracking_id ILIKE ${p})`);
  }
  if (stage) {
    params.push(stage);
    conditions.push(`latest_order_stage=$${idx}`);
    idx++;
  }
  if (assignee === "__unassigned__") {
    conditions.push(`assigned_to IS NULL`);
  } else if (assignee) {
    params.push(parseInt(assignee));
    conditions.push(`assigned_to=$${idx}`);
    idx++;
  }
  // With a stage picked, the date range means "entered that stage on this
  // date" — without one, it falls back to when the customer was enrolled.
  const dateBasisCol = stage ? "latest_order_stage_changed_at" : "created_at";
  if (dateFrom) {
    params.push(dateFrom);
    conditions.push(`${dateBasisCol}::date >= $${idx}`);
    idx++;
  }
  if (dateTo) {
    params.push(dateTo);
    conditions.push(`${dateBasisCol}::date <= $${idx}`);
    idx++;
  }
  return { where: conditions.length ? conditions.join(" AND ") : "TRUE", params, nextIndex: idx };
}

// GET one page of customers matching the current filters — replaces the old
// full-table fetch (GET /) that shipped every customer on every load.
router.get("/paged", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 25));
    const vis = visibilityClause(req, 2);
    const { where, params: filterParams, nextIndex } = buildCustomerFilterClause(req.query, 2 + vis.params.length);
    const params = [req.tenantId, ...vis.params, ...filterParams, pageSize, (page - 1) * pageSize];
    const result = await pool.query(
      `WITH agg AS (${customerAggCTE(vis.clause)})
       SELECT *, COUNT(*) OVER() AS total_count FROM agg
       WHERE ${where}
       ORDER BY last_activity_at DESC
       LIMIT $${nextIndex} OFFSET $${nextIndex + 1}`,
      params,
    );
    const total = result.rows[0]?.total_count ? parseInt(result.rows[0].total_count) : 0;
    const rows = result.rows.map(({ total_count, ...rest }) => rest);
    res.json({ rows, total });
  } catch (e) {
    console.error("customers/paged failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET aggregate counts/sums for the current filters — called twice by the
// page: once with no params (header's overall total + overdue badge), once
// with the active search/stage/date filters (the summary cards, which are
// meant to reflect what's currently filtered, not the whole tenant).
router.get("/stats", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const { where, params: filterParams } = buildCustomerFilterClause(req.query, 2 + vis.params.length);
    const params = [req.tenantId, ...vis.params, ...filterParams];
    const result = await pool.query(
      `WITH agg AS (${customerAggCTE(vis.clause)})
       SELECT COUNT(*)::int AS total,
         COALESCE(SUM(total_order_value),0) AS total_order_value,
         COALESCE(SUM(total_collected),0) AS total_collected,
         COALESCE(SUM(total_due_amount),0) AS total_due,
         COALESCE(SUM(cancelled_amount),0) AS total_cancelled,
         COALESCE(SUM(cancelled_order_count),0)::int AS cancelled_order_count,
         COUNT(*) FILTER (WHERE next_due_date IS NOT NULL AND next_due_date::date < CURRENT_DATE)::int AS overdue_count
       FROM agg WHERE ${where}`,
      params,
    );
    res.json(result.rows[0]);
  } catch (e) {
    console.error("customers/stats failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET ids matching the current filters — powers "select all" without the
// browser ever holding the full customer list client-side.
router.get("/matching-ids", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const { where, params: filterParams } = buildCustomerFilterClause(req.query, 2 + vis.params.length);
    const params = [req.tenantId, ...vis.params, ...filterParams];
    const result = await pool.query(
      `WITH agg AS (${customerAggCTE(vis.clause)}) SELECT id FROM agg WHERE ${where}`,
      params,
    );
    res.json(result.rows.map((r) => r.id));
  } catch (e) {
    console.error("customers/matching-ids failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET due/upcoming — BEFORE /:id. Pulls unpaid balances from COD orders.
router.get("/due/upcoming", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 2);
    const result = await pool.query(
      `SELECT co.id, co.customer_id, c.name AS customer_name, c.phone, c.email,
         co.next_due_date AS due_date, (co.amount - COALESCE(co.advance_paid,0)) AS amount
       FROM customer_orders co JOIN customers c ON c.id=co.customer_id
       LEFT JOIN order_stages os ON os.user_id=co.user_id AND os.name=co.stage
       WHERE c.user_id=$1 AND co.deleted_at IS NULL AND co.payment_type='cod' AND NOT COALESCE(os.excludes_dues,false) AND (co.amount - COALESCE(co.advance_paid,0)) > 0${vis.clause}
       ORDER BY co.next_due_date ASC NULLS LAST LIMIT 30`,
      [req.tenantId, ...vis.params],
    );
    res.json(result.rows);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ── GET Sales Report (Excel) — one row per order, one row per item within it.
// BEFORE /:id so "reports" never gets swallowed as an :id param. Mirrors
// whatever's currently filtered on the Customers page itself — `stage` and
// `search` are optional and match those controls exactly, so what downloads
// is what's on screen, not a fixed separate report. With no `stage` given
// this keeps its original meaning: delivered orders only (is_delivered
// flagged in Settings → Order Stages — any number of stages can carry that
// flag, since tenants rename/retype their own stages, e.g. "DELIVERDED").
// The date range's meaning follows `stage` the same way the page's date
// filter does: stage_changed_at once a stage is picked, else delivered_at.
router.get("/reports/sales-excel", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const { from, to, stage, search, assignee } = req.query;

    const params = [req.tenantId];
    const conditions = ["co.deleted_at IS NULL"];
    // "All Stages" (no stage filter) must mean every order regardless of
    // stage, matching the same dropdown on the Customers page — it used to
    // silently restrict to delivered-only orders here, which didn't match
    // what "All Stages" shows on screen.
    const stageJoin = "LEFT JOIN order_stages os ON os.user_id = co.user_id AND os.name = co.stage";
    const dateBasisExpr = "COALESCE(co.delivered_at, co.stage_changed_at, co.created_at)";

    if (stage) {
      params.push(stage);
      conditions.push(`co.stage = $${params.length}`);
    }
    if (from) {
      params.push(from);
      conditions.push(`${dateBasisExpr} >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      conditions.push(`${dateBasisExpr} < ($${params.length}::date + INTERVAL '1 day')`);
    }
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(c.name ILIKE $${idx} OR c.phone ILIKE $${idx} OR c.email ILIKE $${idx} OR co.tracking_id ILIKE $${idx})`);
    }
    if (assignee === "__unassigned__") {
      conditions.push(`c.assigned_to IS NULL`);
    } else if (assignee) {
      params.push(parseInt(assignee));
      conditions.push(`c.assigned_to = $${params.length}`);
    }

    const vis = visibilityClause(req, params.length + 1);

    // Auto-assign an invoice number to every DELIVERED order in this
    // report that doesn't have one yet, instead of only showing numbers
    // for orders someone happened to already download an invoice for —
    // same per-tenant sequential claim (user_settings.invoice_seq_next)
    // the single-order invoice route uses, just run here for every
    // qualifying order at once. Only orders whose current stage is both
    // is_delivered-flagged and enables_invoice (an owner can disable
    // invoicing for a specific stage) are eligible — claimed oldest-first
    // by the same date basis the report itself sorts by, so numbering
    // stays chronological instead of assigned in arbitrary scan order.
    const missingInvoiceRes = await pool.query(
      `SELECT co.id FROM customer_orders co
       JOIN customers c ON c.id = co.customer_id
       ${stageJoin}
       WHERE co.user_id=$1 AND ${conditions.join(" AND ")}${vis.clause}
         AND COALESCE(os.is_delivered, false) = true
         AND COALESCE(os.enables_invoice, true) = true
         AND (co.invoice_number IS NULL OR co.invoice_number = '')
       ORDER BY ${dateBasisExpr} ASC, co.id ASC`,
      [...params, ...vis.params],
    );
    if (missingInvoiceRes.rows.length > 0) {
      await pool.query("INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [req.tenantId]);
      for (const { id: orderId } of missingInvoiceRes.rows) {
        const claim = await pool.query(
          `UPDATE user_settings SET invoice_seq_next = invoice_seq_next + 1
           WHERE user_id=$1 RETURNING invoice_seq_next - 1 AS assigned_seq, invoice_seq_pattern`,
          [req.tenantId],
        );
        const invoiceNo = formatInvoiceNumber(claim.rows[0].invoice_seq_pattern, claim.rows[0].assigned_seq);
        await pool.query("UPDATE customer_orders SET invoice_number=$1 WHERE id=$2", [invoiceNo, orderId]);
      }
    }

    // One row per ORDER, not per item — items/HSN/quantity are aggregated
    // into comma-separated lists (still positionally aligned with each
    // other) so a 3-item order doesn't repeat its full total 3 times.
    // Employee = the customer's assigned employee, not who logged the
    // order — that's what "Employee" is meant to answer here.
    const result = await pool.query(
      `SELECT
         ${dateBasisExpr} AS report_date,
         co.created_at AS order_created_at,
         c.name AS customer_name,
         c.phone AS customer_phone,
         co.stage AS order_stage,
         co.city, co.pincode, co.state,
         items_agg.item_names,
         items_agg.hsn_codes,
         items_agg.quantities,
         co.payment_type,
         co.amount AS total_amount,
         emp.name AS employee_name,
         co.order_type,
         co.invoice_number,
         co.tracking_id,
         co.provider
       FROM customer_orders co
       JOIN customers c ON c.id = co.customer_id
       ${stageJoin}
       LEFT JOIN users emp ON emp.id = c.assigned_to
       LEFT JOIN (
         SELECT oi.order_id,
                STRING_AGG(oi.name, ', ' ORDER BY oi.id) AS item_names,
                STRING_AGG(NULLIF(i.hsn_code, ''), ', ' ORDER BY oi.id) AS hsn_codes,
                STRING_AGG(oi.quantity::text, ', ' ORDER BY oi.id) AS quantities
         FROM order_items oi
         LEFT JOIN inventory_items i ON i.id = oi.inventory_item_id
         GROUP BY oi.order_id
       ) items_agg ON items_agg.order_id = co.id
       WHERE co.user_id=$1 AND ${conditions.join(" AND ")}${vis.clause}
       ORDER BY report_date DESC, co.id`,
      [...params, ...vis.params],
    );

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sales Report");
    sheet.columns = [
      { header: "Date", key: "report_date", width: 18 },
      { header: "Order Created On", key: "order_created_at", width: 18 },
      { header: "Stage", key: "order_stage", width: 14 },
      { header: "Customer Name", key: "customer_name", width: 24 },
      { header: "Mobile Number", key: "customer_phone", width: 16 },
      { header: "City", key: "city", width: 16 },
      { header: "Pincode", key: "pincode", width: 10 },
      { header: "State", key: "state", width: 16 },
      { header: "HSN Code", key: "hsn_code", width: 16 },
      { header: "Item", key: "item_name", width: 32 },
      { header: "Quantity", key: "quantity", width: 12 },
      { header: "COD", key: "cod", width: 10 },
      { header: "Total Amount", key: "total_amount", width: 14 },
      { header: "Employee", key: "employee_name", width: 20 },
      { header: "Order Type", key: "order_type", width: 12 },
      { header: "Invoice Number", key: "invoice_number", width: 20 },
      { header: "Tracking ID", key: "tracking_id", width: 20 },
      { header: "Courier", key: "courier", width: 16 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const row of result.rows) {
      sheet.addRow({
        report_date: row.report_date ? row.report_date.split("T")[0] : "",
        order_created_at: row.order_created_at ? row.order_created_at.split("T")[0] : "",
        order_stage: row.order_stage || "",
        customer_name: row.customer_name,
        customer_phone: row.customer_phone || "",
        city: row.city || "",
        pincode: row.pincode || "",
        state: row.state || "",
        hsn_code: row.hsn_codes || "",
        item_name: row.item_names || "",
        quantity: row.quantities || "",
        cod: row.payment_type === "cod" ? "COD" : "Prepaid",
        total_amount: parseFloat(row.total_amount) || 0,
        employee_name: row.employee_name || "",
        order_type: row.order_type || "FRESH",
        invoice_number: row.invoice_number || "",
        tracking_id: row.tracking_id || "",
        courier: PROVIDERS[row.provider]?.label || row.provider || "",
      });
    }

    const rangeLabel = from && to ? `${from}-to-${to}` : new Date().toISOString().split("T")[0];
    const stageLabel = stage ? `-${stage.replace(/[^a-zA-Z0-9]+/g, "_")}` : "";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="sales-report${stageLabel}-${rangeLabel}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error("Sales report error:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET order counts per employee, split by order stage (Delivered, RTO,
// Cancelled, etc. — whatever stages this tenant has configured in
// Settings → Order Stages, picked up automatically). Orders don't carry
// their own assignee — attribution follows the customer's assigned_to,
// same as everywhere else in Customers. Owner-only: unlike leads there's
// no "view all customers" override permission an employee can hold, so a
// cross-employee breakdown can't be gated any looser than that without
// leaking data an employee isn't otherwise allowed to see.
router.get("/report/by-employee", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const emps = await pool.query(`SELECT id, name, role_label FROM users WHERE parent_id=$1 ORDER BY name ASC`, [req.tenantId]);

    const { from, to } = req.query;
    const conditions = ["co.user_id=$1", "co.deleted_at IS NULL"];
    const params = [req.tenantId];
    if (from) {
      params.push(from);
      conditions.push(`co.created_at::date >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      conditions.push(`co.created_at::date <= $${params.length}`);
    }

    const stageCounts = await pool.query(
      `SELECT c.assigned_to, co.stage, COUNT(*) AS cnt
       FROM customer_orders co JOIN customers c ON c.id=co.customer_id
       WHERE ${conditions.join(" AND ")}
       GROUP BY c.assigned_to, co.stage`,
      params,
    );

    res.json({ employees: emps.rows, stage_counts: stageCounts.rows });
  } catch (e) {
    console.error("customers/report/by-employee failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ── Trash — owner-only, and BEFORE /:id so "trash" never gets swallowed as
// an :id param. Orders deleted below land here instead of being destroyed
// outright; only the owner can see this list or permanently remove
// something from it.
router.get("/trash/orders", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const orders = await pool.query(
      `SELECT co.*, c.name AS customer_name
       FROM customer_orders co JOIN customers c ON c.id=co.customer_id
       WHERE c.user_id=$1 AND co.deleted_at IS NOT NULL
       ORDER BY co.deleted_at DESC`,
      [req.tenantId],
    );
    const orderIds = orders.rows.map((o) => o.id);
    let items = [];
    if (orderIds.length > 0) {
      const itemsRes = await pool.query(
        "SELECT * FROM order_items WHERE order_id = ANY($1::int[])",
        [orderIds],
      );
      items = itemsRes.rows;
    }
    res.json(orders.rows.map((o) => ({ ...o, items: items.filter((i) => i.order_id === o.id) })));
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/trash/orders/:orderId", auth, async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `DELETE FROM customer_orders co USING customers c
       WHERE co.id=$1 AND co.customer_id=c.id AND c.user_id=$2 AND co.deleted_at IS NOT NULL
       RETURNING co.id`,
      [req.params.orderId, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Order not found in trash" });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/trash/orders/:orderId/restore", auth, async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `UPDATE customer_orders co SET deleted_at=NULL
       FROM customers c
       WHERE co.id=$1 AND co.customer_id=c.id AND c.user_id=$2 AND co.deleted_at IS NOT NULL
       RETURNING co.id`,
      [req.params.orderId, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Order not found in trash" });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET single customer
router.get("/:id", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("view_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 3);
    const [cust, orders] = await Promise.all([
      pool.query(
        `SELECT c.*, u.name AS assigned_to_name FROM customers c
         LEFT JOIN users u ON u.id=c.assigned_to
         WHERE c.id=$1 AND c.user_id=$2${vis.clause}`,
        [req.params.id, req.tenantId, ...vis.params],
      ),
      pool.query(
        "SELECT * FROM customer_orders WHERE customer_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC",
        [req.params.id],
      ),
    ]);
    if (!cust.rows[0]) return res.status(404).json({ error: "Not found" });

    const orderIds = orders.rows.map((o) => o.id);
    let items = [];
    if (orderIds.length > 0) {
      const itemsRes = await pool.query(
        "SELECT * FROM order_items WHERE order_id = ANY($1::int[])",
        [orderIds],
      );
      items = itemsRes.rows;
    }
    const ordersWithItems = orders.rows.map((o) => ({
      ...o,
      items: items.filter((i) => i.order_id === o.id),
    }));

    res.json({ ...cust.rows[0], orders: ordersWithItems });
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// POST create customer
router.post("/", auth, requireSubscription, requirePlanFeature("customers"), requirePermission("manage_customers"), async (req, res) => {
  const { name, phone, email, platform, platform_link, total_fee, notes } =
    req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  try {
    // Enforce max_customers plan limit (-1 = unlimited)
    const maxCust = req.subscription?.max_customers ?? -1;
    if (maxCust > 0) {
      const count = await pool.query("SELECT COUNT(*) FROM customers WHERE user_id=$1", [req.tenantId]);
      if (parseInt(count.rows[0].count) >= maxCust) {
        return res.status(403).json({
          error: "CUSTOMER_LIMIT_REACHED",
          message: `Your plan allows a maximum of ${maxCust} customers. Please upgrade to add more.`,
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO customers (user_id, name, phone, email, platform, platform_link, total_fee, amount_paid, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8) RETURNING *`,
      [
        req.tenantId,
        name,
        phone || "",
        email || "",
        platform || "",
        platform_link || "",
        parseFloat(total_fee) || 0,
        notes || "",
      ],
    );
    const customer = result.rows[0];

    // ✅ Fire lead_converted trigger
    fireTrigger("lead_converted", req.tenantId, {
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      amount: customer.total_fee,
    }).catch(() => {});

    res.json(customer);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT update customer
router.put("/:id", auth, requirePermission("manage_customers"), async (req, res) => {
  const {
    name,
    phone,
    email,
    platform,
    platform_link,
    total_fee,
    notes,
    status,
    address,
    pincode,
    assigned_to,
  } = req.body;
  try {
    const vis = visibilityClause(req, 14);
    // assigned_to only gets touched when the caller actually sent it — the
    // main Edit Customer form doesn't include an assignment field at all, so
    // treating a missing key as "unassign" was silently wiping out whatever
    // assignment a lead had carried over on every unrelated detail edit.
    const touchAssignment = assigned_to !== undefined;
    const result = await pool.query(
      `UPDATE customers c SET name=$1,phone=$2,email=$3,platform=$4,platform_link=$5,
       total_fee=$6,notes=$7,status=$8,address=$9,pincode=$10,
       assigned_to=CASE WHEN $11 THEN $12::int ELSE assigned_to END,
       updated_at=NOW()
       WHERE id=$13 AND user_id=$14${vis.clause} RETURNING *`,
      [
        name,
        phone || "",
        email || "",
        platform || "",
        platform_link || "",
        parseFloat(total_fee) || 0,
        notes || "",
        status || "Active",
        address || "",
        pincode || "",
        touchAssignment,
        touchAssignment ? assigned_to || null : null,
        req.params.id,
        req.tenantId,
        ...vis.params,
      ],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Not found" });
    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE customer — soft delete (moves to Trash, see /trash below) so an
// accidental delete is recoverable. Their orders stay exactly as they are
// (not trashed themselves) — restoring the customer brings those orders
// back into view too, since they were never touched.
router.delete("/:id", auth, requirePermission("delete_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 3);
    await pool.query(`UPDATE customers c SET deleted_at=NOW() WHERE id=$1 AND user_id=$2${vis.clause}`, [
      req.params.id,
      req.tenantId,
      ...vis.params,
    ]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// POST bulk delete — same soft delete as the single-customer route above,
// just applied to a whole list-page selection at once. POST (not DELETE)
// so the id list can travel safely in the body.
router.post("/bulk-delete", auth, requirePermission("delete_customers"), async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: "No customers selected" });
  }
  try {
    const vis = visibilityClause(req, 3);
    const result = await pool.query(
      `UPDATE customers c SET deleted_at=NOW() WHERE id=ANY($1) AND user_id=$2${vis.clause} RETURNING id`,
      [ids, req.tenantId, ...vis.params],
    );
    res.json({ success: true, deleted: result.rows.length });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ── Customer Trash — owner-only, and BEFORE /:id (further up this file)
// isn't a concern here since these all have an extra path segment past
// "/trash", same reasoning as the existing /trash/orders routes above.
router.get("/trash/all", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      `SELECT c.*, u.name AS assigned_to_name FROM customers c
       LEFT JOIN users u ON u.id = c.assigned_to
       WHERE c.user_id=$1 AND c.deleted_at IS NOT NULL
       ORDER BY c.deleted_at DESC`,
      [req.tenantId],
    );
    res.json(result.rows);
  } catch (e) {
    console.error("customers/trash failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/trash/:id/restore", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      "UPDATE customers SET deleted_at=NULL WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL RETURNING id",
      [req.params.id, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Customer not found in trash" });
    res.json({ success: true });
  } catch (e) {
    console.error("customers/trash restore failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Permanently removes a customer from trash — their orders cascade-delete
// with them (customer_orders.customer_id is ON DELETE CASCADE), same as
// the old hard-delete always did.
router.delete("/trash/:id", auth, requireSubscription, requirePlanFeature("customers"), async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Permission denied" });
  try {
    const result = await pool.query(
      "DELETE FROM customers WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL RETURNING id",
      [req.params.id, req.tenantId],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Customer not found in trash" });
    res.json({ success: true });
  } catch (e) {
    console.error("customers/trash permanent-delete failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT order — the full Order Fulfillment record (customer name/email/alt
// phone/address, order amount/payment/tracking, items) stays editable after
// submission, since none of it is reliably final at the moment of first
// fulfillment (a courier's tracking number, a COD collection, even a typo'd
// address). Only the customer's primary phone is intentionally excluded —
// that's the identity key the order was created against.
router.put("/:id/orders/:orderId", auth, requirePermission("manage_customers"), async (req, res) => {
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
    const vis = visibilityClause(req, 3);
    const owns = await pool.query(
      `SELECT id FROM customers c WHERE id=$1 AND user_id=$2${vis.clause}`,
      [req.params.id, req.tenantId, ...vis.params],
    );
    if (!owns.rows[0]) return res.status(404).json({ error: "Not found" });

    await pool.query(
      `UPDATE customers SET
         name=COALESCE($1, name),
         email=COALESCE($2, email),
         alternate_phone=COALESCE($3, alternate_phone),
         address=COALESCE($4, address),
         pincode=COALESCE($5, pincode),
         updated_at=NOW()
       WHERE id=$6 AND user_id=$7`,
      [
        name || null,
        email !== undefined ? email : null,
        alternate_phone !== undefined ? alternate_phone : null,
        address !== undefined ? address : null,
        pincode !== undefined ? pincode : null,
        req.params.id,
        req.tenantId,
      ],
    );

    const result = await pool.query(
      `UPDATE customer_orders SET
         address=COALESCE($1, address),
         pincode=COALESCE($2, pincode),
         amount=COALESCE($3, amount),
         payment_type=COALESCE($4, payment_type),
         advance_paid=COALESCE($5, advance_paid),
         next_due_date=COALESCE($6, next_due_date),
         tracking_id=COALESCE($7, tracking_id),
         provider=COALESCE($8, provider),
         stage=COALESCE($9, stage),
         -- stage here still reads the pre-update value (all SET
         -- expressions in one UPDATE see the same pre-statement row), so
         -- this only stamps a new timestamp on an actual transition, not
         -- every save that happens to re-submit the same stage.
         stage_changed_at=CASE WHEN $9 IS NOT NULL AND $9 IS DISTINCT FROM stage THEN NOW() ELSE stage_changed_at END,
         notes=COALESCE($10, notes),
         city=COALESCE($11, city),
         state=COALESCE($12, state),
         package_weight_kg=COALESCE($13, package_weight_kg),
         package_length_cm=COALESCE($14, package_length_cm),
         package_width_cm=COALESCE($15, package_width_cm),
         package_height_cm=COALESCE($16, package_height_cm),
         order_type=COALESCE($17, order_type)
       WHERE id=$18 AND customer_id=$19 AND deleted_at IS NULL RETURNING *`,
      [
        address !== undefined ? address : null,
        pincode !== undefined ? pincode : null,
        amount !== undefined && amount !== "" ? parseFloat(amount) : null,
        payment_type === "cod" || payment_type === "prepaid" ? payment_type : null,
        advance_paid !== undefined && advance_paid !== "" ? parseFloat(advance_paid) : null,
        next_due_date !== undefined ? (next_due_date || null) : null,
        tracking_id !== undefined ? tracking_id : null,
        provider !== undefined ? provider : null,
        stage !== undefined ? stage : null,
        notes !== undefined ? notes : null,
        city !== undefined ? city : null,
        state !== undefined ? state : null,
        package_weight_kg !== undefined && package_weight_kg !== "" ? parseFloat(package_weight_kg) : null,
        package_length_cm !== undefined && package_length_cm !== "" ? parseFloat(package_length_cm) : null,
        package_width_cm !== undefined && package_width_cm !== "" ? parseFloat(package_width_cm) : null,
        package_height_cm !== undefined && package_height_cm !== "" ? parseFloat(package_height_cm) : null,
        order_type === "FRESH" || order_type === "REPEAT" ? order_type : null,
        req.params.orderId,
        req.params.id,
      ],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Order not found" });

    // Items are a full replace-set rather than a diff — simplest correct
    // behavior for a form that just resubmits its whole items list. Note:
    // unlike order creation, editing an order's items does NOT adjust
    // inventory stock — reconciling a diff against whatever stock changes
    // may have happened since is more complexity than this needs right now.
    if (Array.isArray(items)) {
      await pool.query("DELETE FROM order_items WHERE order_id=$1", [req.params.orderId]);
      const itemRows = items.filter((i) => i?.name?.trim());
      for (const item of itemRows) {
        await pool.query(
          "INSERT INTO order_items (order_id, inventory_item_id, name, quantity, price) VALUES ($1,$2,$3,$4,$5)",
          [
            req.params.orderId,
            item.inventory_item_id ? parseInt(item.inventory_item_id) : null,
            item.name.trim(),
            parseInt(item.quantity) || 1,
            parseFloat(item.price) || 0,
          ],
        );
      }
    }

    // A stage change can trigger stock moving either direction:
    //  - into a 'deduct' stage (e.g. Confirmed) draws down stock, but only
    //    if it hasn't already been drawn down for this order.
    //  - into a 'restore' stage (e.g. Hold, Cancelled) gives it back, but
    //    only if it was actually deducted in the first place — moving an
    //    order that was never confirmed straight to Cancelled has nothing
    //    to restore.
    // The inventory_deducted flag is what makes both directions safe to run
    // repeatedly as the stage flips back and forth.
    let shipped = false;
    let stageRows = null;
    if (stage !== undefined) {
      stageRows = await getStageStockActions(req.tenantId);
      if (!result.rows[0].inventory_deducted && isDeductStage(stageRows, stage)) {
        await deductStockForOrder(req.params.orderId, req.tenantId);
        result.rows[0].inventory_deducted = true;
        // Same stage transition that draws down stock is what ships the
        // order — create it at whichever courier was picked (no-op if none).
        await createCourierShipmentForOrder(req.params.orderId, req.tenantId);
        shipped = true;
      } else if (result.rows[0].inventory_deducted && isRestoreStage(stageRows, stage)) {
        await restoreStockForOrder(req.params.orderId, req.tenantId);
        result.rows[0].inventory_deducted = false;
      }

      // Set once, the first time this order reaches a delivered stage — the
      // Sales Report filters/sorts by this. Guarded so flipping back and
      // forth between stages later doesn't keep resetting the original date.
      if (isDeliveredStage(stageRows, stage) && !result.rows[0].delivered_at) {
        await pool.query("UPDATE customer_orders SET delivered_at=NOW() WHERE id=$1", [req.params.orderId]);
        result.rows[0].delivered_at = new Date().toISOString();
      }
    }

    // Admin picked/changed the Delivery Provider on an order that hasn't
    // shipped yet — e.g. fixing a wrong choice after a failed attempt.
    // Without this, changing the dropdown only updated the `provider`
    // column and left the *previous* provider's courier_error sitting
    // there unchanged, which read as if the retry had already happened.
    // Only auto-ship once the order's stage is actually confirmed (a
    // 'deduct' stage) — picking a courier while still on an unconfirmed
    // stage (e.g. the default Processing) just saves the choice for later.
    if (!shipped && provider !== undefined && !result.rows[0].courier_order_created) {
      if (stageRows === null) stageRows = await getStageStockActions(req.tenantId);
      if (isDeductStage(stageRows, result.rows[0].stage)) {
        await pool.query("UPDATE customer_orders SET courier_error='' WHERE id=$1", [req.params.orderId]);
        if (provider) await createCourierShipmentForOrder(req.params.orderId, req.tenantId);
        shipped = true;
      }
    }

    // createCourierShipmentForOrder wrote tracking_id/courier_error directly
    // to the row — re-fetch so the response reflects it instead of the
    // stale in-memory copy from before that call.
    if (shipped) {
      const fresh = await pool.query("SELECT * FROM customer_orders WHERE id=$1", [req.params.orderId]);
      if (fresh.rows[0]) result.rows[0] = fresh.rows[0];
    }

    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET a PDF invoice for an order — available once the order reaches a stage
// the tenant has flagged (Settings -> Order Stages -> "Generate invoice"),
// e.g. only once it's Shipped/Delivered rather than while it's still a
// draft. Generated fresh on every request (nothing stored on disk) straight
// from the order/customer/items already on record, so it always reflects
// the latest data.
router.get("/:id/orders/:orderId/invoice", auth, requirePermission("view_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 3);
    const custRes = await pool.query(
      `SELECT c.* FROM customers c WHERE c.id=$1 AND c.user_id=$2${vis.clause}`,
      [req.params.id, req.tenantId, ...vis.params],
    );
    const customer = custRes.rows[0];
    if (!customer) return res.status(404).json({ error: "Not found" });

    const orderRes = await pool.query(
      "SELECT * FROM customer_orders WHERE id=$1 AND customer_id=$2 AND deleted_at IS NULL",
      [req.params.orderId, req.params.id],
    );
    const order = orderRes.rows[0];
    if (!order) return res.status(404).json({ error: "Order not found" });

    const stageRes = await pool.query(
      "SELECT enables_invoice FROM order_stages WHERE user_id=$1 AND name=$2",
      [req.tenantId, order.stage],
    );
    // No matching stage row (e.g. it was renamed/deleted since) falls back
    // to allowed, rather than hard-blocking an otherwise valid order.
    const invoiceEnabled = stageRes.rows[0] ? !!stageRes.rows[0].enables_invoice : true;
    if (!invoiceEnabled) {
      return res.status(400).json({ error: `Invoice is not available while this order is on the "${order.stage}" stage.` });
    }

    const [itemsRes, userRes, orgRes, settingsRes] = await Promise.all([
      pool.query("SELECT name, quantity, price FROM order_items WHERE order_id=$1 ORDER BY id", [order.id]),
      pool.query("SELECT name, email FROM users WHERE id=$1", [req.tenantId]),
      pool.query("SELECT * FROM organisations WHERE user_id=$1", [req.tenantId]),
      pool.query("SELECT * FROM user_settings WHERE user_id=$1", [req.tenantId]),
    ]);
    const userRow = userRes.rows[0] || {};
    const org = orgRes.rows[0] || {};
    const settingsRow = settingsRes.rows[0] || {};
    const cityLine = [org.city, org.state].filter(Boolean).join(", ");

    // Invoice number is assigned once per order and reused on every later
    // download — a fresh sequential number on every request would mean
    // re-downloading the same invoice gives it a different number each
    // time, defeating the point of sequential numbering.
    let invoiceNo = order.invoice_number;
    if (!invoiceNo) {
      await pool.query("INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [req.tenantId]);
      const claim = await pool.query(
        `UPDATE user_settings SET invoice_seq_next = invoice_seq_next + 1
         WHERE user_id=$1 RETURNING invoice_seq_next - 1 AS assigned_seq, invoice_seq_pattern`,
        [req.tenantId],
      );
      const assignedSeq = claim.rows[0].assigned_seq;
      const pattern = claim.rows[0].invoice_seq_pattern;
      invoiceNo = formatInvoiceNumber(pattern, assignedSeq);
      await pool.query("UPDATE customer_orders SET invoice_number=$1 WHERE id=$2", [invoiceNo, order.id]);
    }

    res.setHeader("Content-Type", "application/pdf");
    // The invoice number itself can contain "/" (e.g. a financial-year style
    // pattern like "AY17/18-{seq}") which is meaningful in the number but
    // not valid inside a filename — replace only for the download name, the
    // number printed inside the PDF is untouched.
    const safeFilename = invoiceNo.replace(/[\\/]/g, "-");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}.pdf"`);
    await streamOrderInvoice(res, {
      seller: {
        name: org.name || userRow.name || "Invoice",
        addressLine: org.address || "",
        cityLine,
        phone: org.phone || "",
        email: org.email || userRow.email || "",
        logoUrl: org.logo_url || "",
      },
      customer,
      order,
      items: itemsRes.rows,
      invoiceNo,
      currencySymbol: settingsRow.currency_symbol || "₹",
    });
  } catch (e) {
    console.error("Invoice generation failed:", e.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Optional proof file attached from the fulfillment form — an advance
// payment screenshot, a report, whatever the tenant wants on record for
// this order. Re-uploading replaces whatever was attached before.
//
// Not gated on manage_customers alone: POST /leads/:id/fulfill-order (the
// initial "convert a lead to an order" flow this attachment usually comes
// from) only requires plain auth, no manage_customers — so an employee
// without that permission could already create the order itself, and the
// attachment upload immediately after was silently 403ing on them (order
// saved, file quietly dropped, no error visible since the modal had
// already closed by the time the request failed). An employee who created
// this exact order gets the same pass here; editing someone else's order
// still needs manage_customers.
router.post("/:id/orders/:orderId/attachment", auth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    try {
      const vis = visibilityClause(req, 3);
      const owns = await pool.query(
        `SELECT id FROM customers c WHERE id=$1 AND user_id=$2${vis.clause}`,
        [req.params.id, req.tenantId, ...vis.params],
      );
      if (!owns.rows[0]) return res.status(404).json({ error: "Not found" });

      if (!hasPermission(req, "manage_customers")) {
        const created = await pool.query(
          "SELECT created_by FROM customer_orders WHERE id=$1 AND customer_id=$2 AND deleted_at IS NULL",
          [req.params.orderId, req.params.id],
        );
        if (!created.rows[0] || created.rows[0].created_by !== req.user.id) {
          return res.status(403).json({ error: "Permission denied" });
        }
      }

      const attachmentPath = `/uploads/order-attachments/${req.file.filename}`;
      const result = await pool.query(
        `UPDATE customer_orders SET attachment_path=$1, attachment_name=$2
         WHERE id=$3 AND customer_id=$4 AND deleted_at IS NULL RETURNING id, attachment_path, attachment_name`,
        [attachmentPath, req.file.originalname, req.params.orderId, req.params.id],
      );
      if (!result.rows[0]) return res.status(404).json({ error: "Order not found" });
      res.json(result.rows[0]);
    } catch (e) {
      res.status(500).json({ error: "Server error" });
    }
  });
});

// DELETE order — soft delete only. An employee with manage_customers can
// remove a mistaken/duplicate order from the customer's view, but the row
// itself moves to Trash rather than being destroyed — only the owner can
// permanently delete it from there (see /trash/orders below).
router.delete("/:id/orders/:orderId", auth, requirePermission("manage_customers"), async (req, res) => {
  try {
    const vis = visibilityClause(req, 3);
    const owns = await pool.query(
      `SELECT id FROM customers c WHERE id=$1 AND user_id=$2${vis.clause}`,
      [req.params.id, req.tenantId, ...vis.params],
    );
    if (!owns.rows[0]) return res.status(404).json({ error: "Not found" });

    const result = await pool.query(
      "UPDATE customer_orders SET deleted_at=NOW() WHERE id=$1 AND customer_id=$2 AND deleted_at IS NULL RETURNING id",
      [req.params.orderId, req.params.id],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Order not found" });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
