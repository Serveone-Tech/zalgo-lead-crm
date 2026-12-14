const { Pool, types } = require("pg");
require("dotenv").config();

// node-postgres parses DATE/TIMESTAMP columns into local-timezone JS Date
// objects by default. Serializing those via JSON later (toISOString, always
// UTC) shifts the calendar day/time backwards for any positive UTC offset
// (e.g. IST), so a lead due "today" ends up reported as "yesterday" to the
// frontend. Returning the raw string sidesteps the timezone round-trip
// entirely. TIMESTAMP values get their space separator swapped for 'T' so
// they parse the same way plain DATE strings already do (d.split("T")[0]).
types.setTypeParser(types.builtins.DATE, (val) => val);
types.setTypeParser(types.builtins.TIMESTAMP, (val) =>
  val ? val.replace(" ", "T") : val,
);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Left at pg's default (10) previously, by omission rather than a
  // deliberate choice — bumped for headroom as tenant count grows. Cheap:
  // this just raises the ceiling on concurrent in-flight queries, it
  // doesn't hold 20 connections open at idle.
  max: 20,
});

// The DB session's own timezone defaulted to GMT, while every
// follow_up_date/datetime value the app ever writes is a naive IST
// wall-clock string (the browser's <input type="datetime-local"> sends
// local time with no offset, and it's stored as-is in a TIMESTAMP WITHOUT
// TIME ZONE column) — every tenant is India-based. Any query comparing
// that column against NOW()/CURRENT_DATE was silently comparing IST
// wall-clock values against a UTC clock, a stray 5.5h offset that made a
// 6:30pm follow-up not register as "due" until midnight. Setting the
// session timezone here means NOW()/CURRENT_DATE are themselves expressed
// in IST on every connection this pool ever hands out, matching what's
// actually stored — fixes every follow_up_date/CURRENT_DATE comparison in
// the app at the root, not just the one route that surfaced it.
pool.on("connect", (client) => {
  client.query("SET TIME ZONE 'Asia/Kolkata'").catch((e) => console.error("Failed to set session timezone:", e.message));
});

const initDB = async () => {
  const client = await pool.connect();
  try {
    // ── STEP 1: Create base tables if not exist ──────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // ── STEP 2: ALTER existing tables — add missing columns ──
    // These run safely whether columns already exist or not
    const alterUsers = [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'user'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded BOOLEAN DEFAULT false`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES users(id)`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS role_label VARCHAR(50) DEFAULT ''`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '{}'`,
      // Super Admin can block a specific employee login without touching the
      // tenant's own subscription or their other employees.
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT false`,
      // Defaults true so every existing row (and every non-self-registration
      // path — employees added by an owner, superadmin-created accounts)
      // stays unaffected; only the /register route explicitly sets this
      // false, gating login until the OTP step completes.
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT true`,
      // Super Admin suspending a whole tenant (distinct from is_blocked,
      // which a tenant owner uses to deactivate their own employees).
      // Only meaningful on an owner row (parent_id IS NULL) — see the
      // `auth` middleware, which checks the OWNER's flag for every request
      // from that owner AND every one of their employees, so suspending
      // the owner locks the whole tenant out without touching any
      // employee's own is_blocked state — reactivating restores everyone
      // to exactly whatever state they were already in.
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_by_admin BOOLEAN DEFAULT false`,
    ];
    for (const q of alterUsers) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    const alterLeads = [
      `ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL`,
      // Same once-per-day guard as customer_orders' payment reminders, for
      // the follow_up_due automation trigger.
      `ALTER TABLE leads ADD COLUMN IF NOT EXISTS followup_reminder_sent_date DATE`,
      // Set only when assigned_to actually changes value (see the PUT /:id
      // and /bulk-assign routes) — powers the leads list's default sort
      // (COALESCE(assigned_at, created_at) DESC) so a freshly-(re)assigned
      // old lead surfaces near the top for whoever it was just given to,
      // instead of staying wherever its creation date put it.
      `ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMP`,
    ];

    // Turns the flat conversation log into a real two-way chat: which side
    // sent it, and — for WhatsApp — any attached media. NULL user_id used to
    // be the only signal a row was inbound; direction makes that explicit
    // and survives even if a message is later re-attributed.
    const alterLeadMessages = [
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS direction VARCHAR(10) DEFAULT 'out'`,
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS media_url TEXT`,
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS media_type VARCHAR(20)`,
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS media_name TEXT`,
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS wa_message_id VARCHAR(120)`,
      // Meta's send API accepting a message only means "queued" — a freeform
      // reply to someone outside the 24h customer-service window is accepted
      // the same way, then silently fails to deliver. These track the real
      // outcome once the async status webhook reports back (see webhooks.js).
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS wa_status VARCHAR(20) DEFAULT ''`,
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS wa_error TEXT DEFAULT ''`,
      // Distinguishes a real WhatsApp message ('whatsapp' — actually sent/
      // received through Meta) from a private call-log note typed into a
      // lead's "Conversation Log" (POST /:id/messages, 'call_log') — both
      // used to land in this same table indistinguishably, so a telecaller's
      // internal notes rendered identically to a real sent message in the
      // WhatsApp-styled chat views. No default here on purpose — see the
      // one-time IS NULL-guarded backfill below.
      `ALTER TABLE lead_messages ADD COLUMN IF NOT EXISTS channel VARCHAR(20)`,
    ];
    for (const q of alterLeadMessages) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    // One-time backfill for rows that predate the `direction` column — a
    // NULL user_id meant "came from the webhook" under the old convention.
    // Idempotent: already-migrated rows no longer match direction='out'.
    await client
      .query(`UPDATE lead_messages SET direction='in' WHERE user_id IS NULL AND direction='out'`)
      .catch((e) => console.log("backfill skip:", e.message));
    // Best available guess for pre-existing rows: inbound is always real
    // WhatsApp (only source today), as is anything that carries a Meta
    // message id or attached media — everything else is assumed to be a
    // call-log note (the more common case, and the safer default: better to
    // under-classify an old real send than keep showing a private note as
    // if it were actually delivered). Safe to re-run: never touches a row
    // that already has a channel.
    await client
      .query(`UPDATE lead_messages SET channel = CASE WHEN direction='in' OR wa_message_id IS NOT NULL OR media_url IS NOT NULL THEN 'whatsapp' ELSE 'call_log' END WHERE channel IS NULL`)
      .catch((e) => console.log("backfill skip:", e.message));

    const alterSubscriptions = [
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expiry_reminder_sent BOOLEAN DEFAULT false`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expired_email_sent BOOLEAN DEFAULT false`,
      // NULL = use the plan's own max_employees; set by Super Admin when a
      // tenant asks for more seats than their plan allows.
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS employee_limit_override INTEGER`,
    ];
    const alterPlans = [
      `ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_employees INTEGER DEFAULT 10`,
      // Razorpay's own Plan objects (amount + interval), created lazily on
      // first subscribe and cached here — separate from this table's own
      // id, which stays the source of truth for features/limits.
      `ALTER TABLE plans ADD COLUMN IF NOT EXISTS razorpay_plan_id_monthly VARCHAR(64)`,
      `ALTER TABLE plans ADD COLUMN IF NOT EXISTS razorpay_plan_id_yearly VARCHAR(64)`,
    ];
    for (const q of alterPlans) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    const alterAutomationCredentials = [
      `ALTER TABLE automation_credentials ADD COLUMN IF NOT EXISTS webhook_token VARCHAR(64) UNIQUE`,
    ];
    for (const q of alterAutomationCredentials) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    for (const q of alterSubscriptions) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    for (const q of alterLeads) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    // One-time backfill: an already-assigned lead that predates this column
    // gets its creation date as a starting assigned_at — safe/idempotent,
    // only touches rows that are assigned but have no assigned_at yet, so
    // it never overwrites a real (re)assignment timestamp on a later run.
    await client
      .query(`UPDATE leads SET assigned_at = created_at WHERE assigned_to IS NOT NULL AND assigned_at IS NULL`)
      .catch((e) => console.log("assigned_at backfill skip:", e.message));

    const alterCustomers = [
      `ALTER TABLE customers ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL`,
      `ALTER TABLE customers ADD COLUMN IF NOT EXISTS address TEXT DEFAULT ''`,
      `ALTER TABLE customers ADD COLUMN IF NOT EXISTS pincode VARCHAR(10) DEFAULT ''`,
      `ALTER TABLE customers ADD COLUMN IF NOT EXISTS alternate_phone VARCHAR(20) DEFAULT ''`,
    ];
    for (const q of alterCustomers) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    const alterUserSettings = [
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS order_fulfillment_stage VARCHAR(50) DEFAULT ''`,
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER DEFAULT 10`,
      // Fallback weight used for order items with no catalog link (custom
      // items typed by hand), so a courier shipment can still be created.
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS default_item_weight_kg DECIMAL(10,3) DEFAULT 0.5`,
      // Configurable invoice numbering — pattern supports {seq} (the
      // running counter, zero-padded), {dd}/{mm}/{yyyy}/{yy} (today's date
      // at generation time). invoice_seq_next is the actual running
      // counter (auto-incremented every time an order's invoice number is
      // first assigned — see GET .../invoice); invoice_seq_start only
      // resets it when the admin explicitly changes the starting number in
      // Settings.
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS invoice_seq_start INTEGER DEFAULT 0`,
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS invoice_seq_pattern VARCHAR(100) DEFAULT 'INV-{seq}'`,
      `ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS invoice_seq_next INTEGER DEFAULT 0`,
    ];
    for (const q of alterUserSettings) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    const alterCustomerOrders = [
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS payment_type VARCHAR(20) DEFAULT 'prepaid'`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS advance_paid DECIMAL(12,2) DEFAULT 0`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS stage VARCHAR(50) DEFAULT ''`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS inventory_deducted BOOLEAN DEFAULT false`,
      // city/state — couriers' create-order APIs require these separately
      // from the free-text address; the existing `provider`/`tracking_id`
      // columns are reused as "which courier this ships with" / "AWB".
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS city VARCHAR(100) DEFAULT ''`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS state VARCHAR(100) DEFAULT ''`,
      // Guards against double-shipping the same order, same pattern as
      // inventory_deducted. courier_error surfaces the courier's own
      // failure message so a bad pickup-location name etc is fixable
      // instead of silently never shipping.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS courier_order_created BOOLEAN DEFAULT false`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS courier_error TEXT DEFAULT ''`,
      // Optional manual overrides for the courier shipment's weight/box
      // dimensions — NULL means "use the auto-computed default" (item
      // weights summed, and a conservative fixed box size), since the
      // auto default is often wrong for the actual physical parcel.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS package_weight_kg DECIMAL(10,3)`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS package_length_cm DECIMAL(10,2)`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS package_width_cm DECIMAL(10,2)`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS package_height_cm DECIMAL(10,2)`,
      // Who placed this order — powers the Sales Report's "Employee" column.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL`,
      // Set once, the first time this order's stage reaches an
      // is_delivered-flagged stage — the Sales Report's date filter runs
      // against this (falling back to created_at for older orders that
      // reached that stage before this column/flag existed).
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP`,
      // Whether this is the customer's first order or a repeat purchase —
      // shown on the fulfillment form and as a Sales Report column.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS order_type VARCHAR(10) DEFAULT 'FRESH'`,
      // An optional proof file (advance payment screenshot, a report, etc.)
      // attached from the fulfillment form. Stored on disk under
      // /uploads/order-attachments; this column holds its public path.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS attachment_path TEXT DEFAULT ''`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS attachment_name TEXT DEFAULT ''`,
      // Assigned once, the first time this order's invoice is generated
      // (see GET .../invoice) — formatted from the tenant's invoice
      // sequence pattern/counter in Settings. Reused on every later
      // download of the same order's invoice instead of being
      // recomputed, so a sequential numbering scheme never skips or
      // reissues a number just because someone downloaded twice.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(50) DEFAULT ''`,
      // Guards the payment_due/payment_overdue automation triggers against
      // re-firing every time the scheduled check runs — set once per
      // calendar day this order actually sent a reminder.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS payment_due_reminder_sent_date DATE`,
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS payment_overdue_reminder_sent_date DATE`,
      // Updated every time `stage` actually changes (see the order PUT route)
      // — unlike delivered_at (which only ever fires once, for is_delivered
      // stages specifically), this is generic to whichever stage the order
      // is in right now, so Customers' stage+date filter can ask "which
      // orders entered stage X within this date range" for any stage. No
      // DEFAULT here on purpose — existing rows land NULL so the one-time
      // backfill below (guarded by IS NULL) stays safely idempotent across
      // every server restart instead of re-stamping already-correct rows.
      `ALTER TABLE customer_orders ADD COLUMN IF NOT EXISTS stage_changed_at TIMESTAMP`,
    ];
    for (const q of alterCustomerOrders) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    // One-time backfill for rows that predate the column — best available
    // guess for an order already delivered is delivered_at, otherwise
    // created_at. Safe to re-run: once a row has a value it's never NULL
    // again (every future write path always sets a real timestamp).
    await client
      .query(`UPDATE customer_orders SET stage_changed_at = COALESCE(delivered_at, created_at) WHERE stage_changed_at IS NULL`)
      .catch((e) => console.log("backfill skip:", e.message));
    // Only affects future INSERTs that don't explicitly set it — existing
    // rows above are already backfilled and untouched by this.
    await client
      .query(`ALTER TABLE customer_orders ALTER COLUMN stage_changed_at SET DEFAULT NOW()`)
      .catch((e) => console.log("alter skip:", e.message));

    const alterOrderStages = [
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS deduct_inventory BOOLEAN DEFAULT false`,
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS stock_action VARCHAR(10) DEFAULT 'none'`,
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS is_default BOOLEAN DEFAULT false`,
      // Any number of stages (Cancelled, Returned, ...) can be flagged so
      // orders sitting there stop counting toward pending-dues totals.
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS excludes_dues BOOLEAN DEFAULT false`,
      // Any number of stages (Delivered, Completed, ...) can be flagged so
      // orders that reach them show up in the Sales Report.
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS is_delivered BOOLEAN DEFAULT false`,
      // Which stage(s) an order must be on before its invoice can be
      // downloaded. Defaults true so existing tenants see no change until
      // they deliberately narrow it down to specific stages.
      `ALTER TABLE order_stages ADD COLUMN IF NOT EXISTS enables_invoice BOOLEAN DEFAULT true`,
    ];
    for (const q of alterOrderStages) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    // One-time backfill: carry the old single deduct_inventory flag over to
    // the new stock_action column so an already-configured tenant doesn't
    // lose their setting.
    await client
      .query(`UPDATE order_stages SET stock_action='deduct' WHERE deduct_inventory=true AND stock_action='none'`)
      .catch((e) => console.log("alter skip:", e.message));
    // One-time backfill: an already-existing "Cancelled"/"Returned" stage
    // almost certainly should stop counting toward pending dues, even
    // though it predates the excludes_dues column.
    await client
      .query(`UPDATE order_stages SET excludes_dues=true WHERE excludes_dues=false AND LOWER(name) IN ('cancelled', 'canceled', 'returned', 'return')`)
      .catch((e) => console.log("alter skip:", e.message));
    // One-time backfill: an already-existing "Delivered"/"Completed" stage
    // almost certainly should count toward the Sales Report, even though it
    // predates the is_delivered column.
    await client
      .query(`UPDATE order_stages SET is_delivered=true WHERE is_delivered=false AND LOWER(name) IN ('delivered', 'completed', 'complete')`)
      .catch((e) => console.log("alter skip:", e.message));

    // inventory_items predates weight_kg/hsn_code — add them for already-existing tenants.
    await client
      .query(`ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS weight_kg DECIMAL(10,3) DEFAULT 0`)
      .catch((e) => console.log("alter skip:", e.message));
    await client
      .query(`ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(20) DEFAULT ''`)
      .catch((e) => console.log("alter skip:", e.message));

    // delivery_credentials predates multi-provider support and was created
    // with a single UNIQUE(user_id) — CREATE TABLE IF NOT EXISTS above
    // won't retroactively fix that on an already-existing table, so swap
    // the constraint explicitly for tenants who already have a row.
    await client
      .query(`ALTER TABLE delivery_credentials DROP CONSTRAINT IF EXISTS delivery_credentials_user_id_key`)
      .catch((e) => console.log("alter skip:", e.message));
    await client
      .query(`ALTER TABLE delivery_credentials ADD CONSTRAINT delivery_credentials_user_provider_key UNIQUE(user_id, provider)`)
      .catch((e) => console.log("alter skip:", e.message));

    // ── STEP 3: Rest of the tables ───────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS organisations (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE UNIQUE,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) DEFAULT '',
        phone VARCHAR(50) DEFAULT '',
        address TEXT DEFAULT '',
        city VARCHAR(100) DEFAULT '',
        state VARCHAR(100) DEFAULT '',
        website VARCHAR(255) DEFAULT '',
        logo_url TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS plans (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT DEFAULT '',
        price_monthly DECIMAL(10,2) DEFAULT 0,
        price_yearly DECIMAL(10,2) DEFAULT 0,
        trial_days INTEGER DEFAULT 0,
        features JSONB DEFAULT '[]',
        max_leads INTEGER DEFAULT -1,
        max_customers INTEGER DEFAULT -1,
        is_active BOOLEAN DEFAULT true,
        is_free BOOLEAN DEFAULT false,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
        status VARCHAR(20) DEFAULT 'trial',
        billing_cycle VARCHAR(10) DEFAULT 'monthly',
        starts_at TIMESTAMP DEFAULT NOW(),
        ends_at TIMESTAMP,
        trial_ends_at TIMESTAMP,
        amount_paid DECIMAL(10,2) DEFAULT 0,
        payment_ref VARCHAR(255) DEFAULT '',
        notes TEXT DEFAULT '',
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- Public "Contact Us" form submissions from the marketing site — not
      -- tenant-scoped (no user_id), since the submitter may not have an
      -- account yet. Surfaced in the Super Admin inbox.
      CREATE TABLE IF NOT EXISTS contact_requests (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        phone VARCHAR(50) DEFAULT '',
        company VARCHAR(255) DEFAULT '',
        message TEXT DEFAULT '',
        source VARCHAR(50) DEFAULT '',
        status VARCHAR(20) DEFAULT 'new',
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE UNIQUE,
        currency VARCHAR(10) DEFAULT 'INR',
        currency_symbol VARCHAR(10) DEFAULT '₹',
        institute_name VARCHAR(255) DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        platform VARCHAR(100) DEFAULT 'LinkedIn',
        platform_link TEXT DEFAULT '',
        stage VARCHAR(50) DEFAULT 'New',
        last_message TEXT DEFAULT '',
        follow_up_date TIMESTAMP,
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pending_leads (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) DEFAULT '',
        platform VARCHAR(100) DEFAULT '',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS lead_messages (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        message TEXT NOT NULL,
        message_date TIMESTAMP NOT NULL DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS lead_admin_notes (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        note TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        platform VARCHAR(100) DEFAULT '',
        platform_link TEXT DEFAULT '',
        stage VARCHAR(50) DEFAULT '',
        notes TEXT DEFAULT '',
        total_fee DECIMAL(12,2) DEFAULT 0,
        amount_paid DECIMAL(12,2) DEFAULT 0,
        status VARCHAR(50) DEFAULT 'Active',
        converted_at TIMESTAMP DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS customer_payments (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        amount DECIMAL(12,2) NOT NULL,
        payment_date DATE NOT NULL,
        due_date DATE,
        payment_mode VARCHAR(50) DEFAULT 'Cash',
        status VARCHAR(50) DEFAULT 'Paid',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- One fulfilment/delivery event for a customer: items given, address,
      -- amount, and (optionally) a courier tracking number.
      CREATE TABLE IF NOT EXISTS customer_orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
        address TEXT DEFAULT '',
        pincode VARCHAR(10) DEFAULT '',
        amount DECIMAL(12,2) DEFAULT 0,
        payment_type VARCHAR(20) DEFAULT 'prepaid',
        advance_paid DECIMAL(12,2) DEFAULT 0,
        next_due_date DATE,
        tracking_id VARCHAR(100) DEFAULT '',
        provider VARCHAR(50) DEFAULT '',
        stage VARCHAR(50) DEFAULT '',
        -- Guards against double-deducting inventory: set true the moment
        -- this order's items are drawn down (either at creation, if no
        -- deduct-stage is configured, or when it first reaches that stage).
        inventory_deducted BOOLEAN DEFAULT false,
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Admin-managed catalog so order items can be picked from a dropdown
      -- instead of typed by hand every time, with price pulled in
      -- automatically. stock_qty is decremented as orders are fulfilled.
      CREATE TABLE IF NOT EXISTS inventory_items (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        price DECIMAL(12,2) DEFAULT 0,
        stock_qty INTEGER DEFAULT 0,
        -- Used to compute a courier shipment's total package weight.
        weight_kg DECIMAL(10,3) DEFAULT 0,
        -- Tax classification code shown per line item in the Sales Report.
        hsn_code VARCHAR(20) DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS order_items (
        id SERIAL PRIMARY KEY,
        order_id INTEGER REFERENCES customer_orders(id) ON DELETE CASCADE,
        inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        quantity INTEGER DEFAULT 1,
        price DECIMAL(12,2) DEFAULT 0
      );

      -- Admin-configurable order pipeline (mirrors the lead "stages" table)
      -- so each tenant can name their own fulfillment stages instead of a
      -- fixed enum.
      CREATE TABLE IF NOT EXISTS order_stages (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(50) NOT NULL,
        color VARCHAR(7) DEFAULT '#00868a',
        sort_order INTEGER DEFAULT 0,
        -- Superseded by stock_action below (kept, unused, to avoid a risky
        -- column drop on an already-live table).
        deduct_inventory BOOLEAN DEFAULT false,
        -- Any number of stages can be 'deduct' or 'restore' — an order's
        -- items draw down stock the first time it reaches a 'deduct' stage,
        -- and give it back if it later reaches a 'restore' stage (e.g. put
        -- on hold or cancelled after being confirmed). If no stage anywhere
        -- is 'deduct', stock is drawn down immediately at order creation
        -- instead (the original, simpler behavior).
        stock_action VARCHAR(10) DEFAULT 'none',
        -- At most one stage per tenant has this true — where a freshly
        -- fulfilled order starts out.
        is_default BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Per-tenant delivery-provider config — a tenant can connect any
      -- number of these (Delhivery, Shiprocket, a generic link-out, ...),
      -- one row per provider type. 'credentials' shape depends on
      -- 'provider' so new providers can be added later without a schema
      -- change. Order-creation providers also stash a 'pickup_location'
      -- inside 'credentials' (just another dynamic field from the registry).
      CREATE TABLE IF NOT EXISTS delivery_credentials (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        provider VARCHAR(50) DEFAULT '',
        enabled BOOLEAN DEFAULT false,
        credentials JSONB DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, provider)
      );

      CREATE TABLE IF NOT EXISTS automation_credentials (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE UNIQUE,
        email_enabled BOOLEAN DEFAULT false,
        email_api_key TEXT DEFAULT '',
        email_from VARCHAR(255) DEFAULT '',
        email_from_name VARCHAR(255) DEFAULT '',
        sms_enabled BOOLEAN DEFAULT false,
        sms_account_sid TEXT DEFAULT '',
        sms_auth_token TEXT DEFAULT '',
        sms_from VARCHAR(50) DEFAULT '',
        whatsapp_enabled BOOLEAN DEFAULT false,
        wa_account_sid TEXT DEFAULT '',
        wa_auth_token TEXT DEFAULT '',
        wa_from VARCHAR(50) DEFAULT '',
        meta_app_id VARCHAR(50) DEFAULT '',
        webhook_token VARCHAR(64) UNIQUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- One connected Facebook Page per tenant, used to pull Meta Lead Ads
      -- form submissions straight into Leads. page_access_token is the
      -- Page-scoped token from /me/accounts at connect time (long-lived —
      -- Pages don't expire these the way user tokens do), used both to
      -- subscribe this app to the page's "leadgen" webhook field and later
      -- to fetch each lead's actual field_data from its leadgen_id.
      CREATE TABLE IF NOT EXISTS meta_ads_credentials (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        page_id VARCHAR(50) NOT NULL,
        page_name VARCHAR(255) DEFAULT '',
        page_access_token TEXT NOT NULL,
        enabled BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_meta_ads_page_id ON meta_ads_credentials(page_id);

      CREATE TABLE IF NOT EXISTS automation_triggers (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        trigger_id VARCHAR(100) NOT NULL,
        enabled BOOLEAN DEFAULT false,
        channels TEXT[] DEFAULT '{}',
        template TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, trigger_id)
      );

      -- Logs each bulk send (festival offers, win-back campaigns, etc.) so
      -- the admin can see what was sent to whom and when — the send itself
      -- reuses the same per-channel senders as automation triggers.
      -- Every Razorpay order this platform creates for a plan purchase —
      -- kept even for orders that are never paid (status stays 'created')
      -- so there's a full audit trail independent of the subscriptions
      -- table, which only reflects the current state.
      CREATE TABLE IF NOT EXISTS payments (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
        billing_cycle VARCHAR(20),
        amount DECIMAL(12,2) NOT NULL,
        razorpay_order_id VARCHAR(64) NOT NULL UNIQUE,
        razorpay_payment_id VARCHAR(64),
        status VARCHAR(20) DEFAULT 'created',
        created_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );

      -- A tenant's self-purchased extra employee seats (5 per bundle). Each
      -- paid, non-expired bundle counts toward the tenant's effective seat
      -- limit (see utils/seat-limit.js) — expires_at (added below) is what
      -- makes this a real time-boxed pack rather than a silently-permanent
      -- bump, since a one-time Razorpay Order has no ongoing mandate to
      -- revisit it otherwise.
      CREATE TABLE IF NOT EXISTS employee_addon_purchases (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        bundles INTEGER NOT NULL,
        seats_added INTEGER NOT NULL,
        amount DECIMAL(12,2) NOT NULL,
        razorpay_order_id VARCHAR(64) NOT NULL UNIQUE,
        razorpay_payment_id VARCHAR(64),
        status VARCHAR(20) DEFAULT 'created',
        created_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );

      -- Small key/value store for platform-wide pricing knobs that aren't
      -- tied to a specific plan (e.g. the per-bundle price of extra
      -- employee seats) — editable by Super Admin without a code deploy.
      CREATE TABLE IF NOT EXISTS platform_config (
        key VARCHAR(50) PRIMARY KEY,
        value TEXT
      );

      -- Cross-product routing table for a single shared Meta App used as a
      -- WhatsApp Tech Provider across multiple separate SaaS products
      -- (lead-management, school-erp, erp, lab, etc — each its own codebase/
      -- server). Meta only accepts ONE webhook callback URL per App, so this
      -- CRM's backend acts as the central receiver (see /api/webhooks/whatsapp/meta
      -- in routes/webhooks.js) and forwards each event to whichever product
      -- registered the WABA that event belongs to. A row with product_key
      -- 'lead-management' is never needed here — this app's own tenants are
      -- matched directly against automation_credentials instead.
      CREATE TABLE IF NOT EXISTS webhook_registry (
        id SERIAL PRIMARY KEY,
        product_key VARCHAR(50) NOT NULL,
        waba_id VARCHAR(50) NOT NULL UNIQUE,
        phone_number_id VARCHAR(50) DEFAULT '',
        forward_url TEXT NOT NULL,
        forward_secret VARCHAR(100) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- WhatsApp message templates a tenant has submitted to Meta for
      -- approval. A template is required to message anyone outside the
      -- free 24-hour customer-service window (which plain text can't do),
      -- so this is what makes a real broadcast to a cold audience possible.
      CREATE TABLE IF NOT EXISTS whatsapp_templates (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        language VARCHAR(10) DEFAULT 'en',
        category VARCHAR(20) NOT NULL,
        body_text TEXT NOT NULL,
        header_text TEXT DEFAULT '',
        footer_text TEXT DEFAULT '',
        variable_count INTEGER DEFAULT 0,
        meta_template_id VARCHAR(64),
        status VARCHAR(20) DEFAULT 'pending',
        rejection_reason TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, name, language)
      );

      -- Audit trail of every submit-to-Meta attempt for a template — the
      -- payload actually sent and the raw response/error Meta gave back, so
      -- a rejection or failure can be diagnosed without re-deriving what was
      -- sent at the time (the template row itself may have since changed).
      CREATE TABLE IF NOT EXISTS whatsapp_template_submissions (
        id SERIAL PRIMARY KEY,
        template_id INTEGER REFERENCES whatsapp_templates(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload JSONB,
        response JSONB,
        http_status INTEGER,
        status VARCHAR(20) DEFAULT 'error',
        meta_error_code VARCHAR(50) DEFAULT '',
        meta_error_message TEXT DEFAULT '',
        submitted_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS broadcast_campaigns (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        audience VARCHAR(30) NOT NULL,
        audience_days INTEGER,
        channels TEXT[] DEFAULT '{}',
        message TEXT NOT NULL,
        recipient_count INTEGER DEFAULT 0,
        sent_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Per-recipient outcome for a broadcast's WhatsApp leg — Meta's send
      -- API returning success only means the message was *accepted for
      -- delivery*, not that it actually reached anyone (a freeform message
      -- to someone outside the 24h window is silently accepted, then fails
      -- async — see the statuses handling in webhooks.js). This is what
      -- lets a campaign's history show what really happened per customer,
      -- not just the synchronous accept count.
      CREATE TABLE IF NOT EXISTS broadcast_recipients (
        id SERIAL PRIMARY KEY,
        campaign_id INTEGER REFERENCES broadcast_campaigns(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        recipient_name VARCHAR(255) DEFAULT '',
        phone VARCHAR(50) DEFAULT '',
        wa_message_id VARCHAR(64),
        status VARCHAR(20) DEFAULT 'accepted',
        error TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS stages (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(50) NOT NULL,
        color VARCHAR(7) DEFAULT '#00868a',
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Admin-defined labels for what a lead is actually about (e.g. a
      -- tenant running separate ad campaigns for "Stone" and "Thyroid"
      -- treatments into the same pipeline) — distinct from "stage", which
      -- tracks where a lead is in the sales process, not what it's for.
      CREATE TABLE IF NOT EXISTS lead_categories (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(50) NOT NULL,
        color VARCHAR(7) DEFAULT '#00868a',
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Each row is one phone number a tenant has wired up through a
      -- call-tracking app (MacroDroid, etc.) — its own unique webhook_token
      -- so a missed/ended call on THAT number is identifiable, unlike the
      -- single shared automation_credentials.webhook_token every other
      -- source (Sheets, Google Ads, WhatsApp) uses. category_id lets a
      -- dedicated number (e.g. a "Thyroid" line) auto-tag every lead it
      -- creates, same as lead_categories.
      CREATE TABLE IF NOT EXISTS call_sources (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        label VARCHAR(100) NOT NULL,
        phone_number VARCHAR(30) DEFAULT '',
        category_id INTEGER REFERENCES lead_categories(id) ON DELETE SET NULL,
        webhook_token VARCHAR(64) UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Super Admin-issued discount codes, sent by hand to a customer
      -- asking for a deal. One-time use GLOBALLY (not per-customer) —
      -- used_by_user_id/used_at get stamped the moment it's redeemed and
      -- every later attempt (same or different customer) is rejected.
      -- billing_cycle pins it to Monthly-only, Yearly-only, or either, so
      -- a yearly-sized discount can never land on a monthly charge.
      CREATE TABLE IF NOT EXISTS coupons (
        id SERIAL PRIMARY KEY,
        code VARCHAR(32) UNIQUE NOT NULL,
        discount_type VARCHAR(10) NOT NULL DEFAULT 'percent', -- 'percent' | 'flat'
        discount_value DECIMAL(10,2) NOT NULL,
        billing_cycle VARCHAR(10) NOT NULL DEFAULT 'both', -- 'monthly' | 'yearly' | 'both'
        created_by INTEGER,
        used_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        used_at TIMESTAMP,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS password_otps (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        otp VARCHAR(6) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS register_otps (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        otp VARCHAR(6) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // ── STEP 3.5: Widen follow-up date columns to carry a time too ──
    // (safe to re-run: altering a column to the type it already is is a no-op)
    const alterDateTimeCols = [
      `ALTER TABLE leads ALTER COLUMN follow_up_date TYPE TIMESTAMP USING follow_up_date::timestamp`,
      `ALTER TABLE lead_messages ALTER COLUMN message_date TYPE TIMESTAMP USING message_date::timestamp`,
    ];
    for (const q of alterDateTimeCols) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    // Runs here (after inventory_items is created above), not in the early
    // STEP 2 alters — the FK target has to already exist.
    await client
      .query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL`)
      .catch((e) => console.log("alter skip:", e.message));

    // Same reason — lead_categories is created above with stages, after the
    // early STEP 2 alters already ran.
    await client
      .query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES lead_categories(id) ON DELETE SET NULL`)
      .catch((e) => console.log("alter skip:", e.message));

    // Up to 3 CTA buttons (URL/PHONE_NUMBER/QUICK_REPLY) on a WhatsApp
    // template — stored as the same JSON array shape Meta's Template API
    // expects for the BUTTONS component, so it can be passed straight
    // through on create and re-shown as-is when editing.
    await client
      .query(`ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS buttons JSONB DEFAULT '[]'`)
      .catch((e) => console.log("alter skip:", e.message));

    // Template Builder v2 columns — additive, backward compatible with the
    // original flat header_text/body_text/footer_text/buttons columns
    // (still kept in sync on every save so the legacy automation.js routes
    // and the broadcast module keep working unmodified). `components` is
    // the canonical structured config (header/body/footer/buttons, each
    // with per-variable name+sample) the new builder UI reads/writes;
    // header_format lets the builder distinguish a template with no header
    // from one with a text header without parsing header_text emptiness.
    // Meta's App ID — needed alongside the access token/WABA id to use the
    // Resumable Upload API for template header media (image/video/document
    // examples). Not a secret (Facebook App IDs are public), so unlike
    // wa_auth_token it's never masked before reaching the frontend.
    await client
      .query(`ALTER TABLE automation_credentials ADD COLUMN IF NOT EXISTS meta_app_id VARCHAR(50) DEFAULT ''`)
      .catch((e) => console.log("alter skip:", e.message));

    // The 6-digit PIN used to register a connected number with WhatsApp
    // itself (see utils/meta-embedded-signup.js registerPhoneNumber) — not
    // a secret in the usual sense (it only re-proves ownership of a number
    // we already control the access token for), but kept server-side only
    // since it's never needed by the frontend.
    await client
      .query(`ALTER TABLE automation_credentials ADD COLUMN IF NOT EXISTS wa_pin VARCHAR(6) DEFAULT ''`)
      .catch((e) => console.log("alter skip:", e.message));

    const templateBuilderCols = [
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS header_format VARCHAR(20) DEFAULT 'NONE'`,
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS components JSONB DEFAULT '{}'`,
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS waba_id VARCHAR(50) DEFAULT ''`,
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS phone_number_id VARCHAR(50) DEFAULT ''`,
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP`,
      `ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP`,
    ];
    for (const q of templateBuilderCols) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    // Backfill header_format for rows created before this column existed —
    // one-time, idempotent (only touches rows still at the column default).
    await client
      .query(`UPDATE whatsapp_templates SET header_format='TEXT' WHERE header_format='NONE' AND header_text IS NOT NULL AND header_text <> ''`)
      .catch((e) => console.log("backfill skip:", e.message));

    // ── STEP 3.6: Indexes ─────────────────────────────────────
    // Every query in this app filters by tenant (user_id) first — without an
    // index on it, Postgres was doing a full sequential scan of these tables
    // on every single request, which is what made the app feel slow as data
    // grew. CREATE INDEX IF NOT EXISTS is safe to run on every boot.
    const indexes = [
      `CREATE INDEX IF NOT EXISTS idx_leads_user_id ON leads(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_user_stage ON leads(user_id, stage)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_user_assigned ON leads(user_id, assigned_to)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_user_followup ON leads(user_id, follow_up_date)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_category_id ON leads(category_id)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_categories_user_id ON lead_categories(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_call_sources_user_id ON call_sources(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_call_sources_webhook_token ON call_sources(webhook_token)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_user_created ON leads(user_id, created_at DESC)`,
      // Backs the leads list's default sort (ORDER BY COALESCE(assigned_at,
      // created_at) DESC) — matches the exact expression used in the query.
      `CREATE INDEX IF NOT EXISTS idx_leads_user_assigned_at ON leads(user_id, (COALESCE(assigned_at, created_at)) DESC)`,
      // Powers the phone-duplicate check (regexp_replace(phone,...)) used on every lead add/import.
      `CREATE INDEX IF NOT EXISTS idx_leads_phone_digits ON leads(user_id, (regexp_replace(phone, '\\D', '', 'g')))`,
      `CREATE INDEX IF NOT EXISTS idx_customers_user_id ON customers(user_id)`,
      // Looked up on every inbound WhatsApp status webhook to match a
      // delivery/failure update back to the recipient it belongs to.
      `CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_wa_msg ON broadcast_recipients(wa_message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_messages_wa_msg ON lead_messages(wa_message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_campaign ON broadcast_recipients(campaign_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_payments_user_id ON customer_payments(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_payments_customer_id ON customer_payments(customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_messages_lead_id ON lead_messages(lead_id)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_admin_notes_lead_id ON lead_admin_notes(lead_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stages_user_id ON stages(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_order_stages_user_id ON order_stages(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_pending_leads_user_id ON pending_leads(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_automation_triggers_user_id ON automation_triggers(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_users_parent_id ON users(parent_id)`,
      `CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_orders_customer_id ON customer_orders(customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_orders_user_id ON customer_orders(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customers_assigned_to ON customers(assigned_to)`,
      `CREATE INDEX IF NOT EXISTS idx_inventory_items_user_id ON inventory_items(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_templates_user_id ON whatsapp_templates(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_templates_user_status ON whatsapp_templates(user_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_template_submissions_template ON whatsapp_template_submissions(template_id)`,
      `CREATE INDEX IF NOT EXISTS idx_webhook_registry_waba ON webhook_registry(waba_id)`,
    ];
    for (const q of indexes) {
      await client.query(q).catch((e) => console.log("index skip:", e.message));
    }

    // ── STEP 3.6b: Trigram search indexes ────────────────────
    // The leads search box (buildLeadFilterClause in routes/leads.js) does
    // a leading-wildcard ILIKE across 5 columns — a plain btree index can't
    // help a `%term%` match at all, so at low row counts Postgres just
    // scans (cheap today, since the busiest tenant currently has ~2000
    // leads) but degrades to a real sequential-scan cost as any tenant's
    // lead count grows. pg_trgm + a GIN index per searched column lets the
    // planner satisfy `%term%` via a bitmap index scan instead. One index
    // per column, not a single combined one — Postgres has no single-index
    // way to cover "OR across 5 different text columns."
    await client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`).catch((e) => console.log("extension skip:", e.message));
    const trigramIndexes = [
      `CREATE INDEX IF NOT EXISTS idx_leads_name_trgm ON leads USING GIN (name gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_phone_trgm ON leads USING GIN (phone gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_last_message_trgm ON leads USING GIN (last_message gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_notes_trgm ON leads USING GIN (notes gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_leads_platform_trgm ON leads USING GIN (platform gin_trgm_ops)`,
    ];
    for (const q of trigramIndexes) {
      await client.query(q).catch((e) => console.log("trigram index skip:", e.message));
    }

    // ── STEP 4: Seed default plans ───────────────────────────
    const planCount = await client.query("SELECT COUNT(*) FROM plans");
    if (parseInt(planCount.rows[0].count) === 0) {
      await client.query(`
        INSERT INTO plans (name, description, price_monthly, price_yearly, trial_days, is_free, is_active, sort_order, max_leads, max_customers, features) VALUES
        ('Free Trial', 'Get started with basic features', 0, 0, 14, true, true, 0, 50, 20,
          '["Up to 50 Leads", "Up to 20 Customers", "Basic Follow-up Reminders", "14 Day Free Trial"]'::jsonb),
        ('Basic', 'Perfect for individual coaches', 499, 4999, 0, false, true, 1, 500, 200,
          '["Up to 500 Leads", "Up to 200 Customers", "Payment Tracking", "Follow-up Automation", "Email Support"]'::jsonb),
        ('Pro', 'For growing coaching businesses', 999, 9999, 0, false, true, 2, -1, -1,
          '["Unlimited Leads", "Unlimited Customers", "Full Automation (Email+SMS+WhatsApp)", "Priority Support", "Custom Branding"]'::jsonb)
      `);
      console.log("✅ Default plans seeded");
    }

    await client
      .query(`INSERT INTO platform_config (key, value) VALUES ('employee_addon_price', '499') ON CONFLICT (key) DO NOTHING`)
      .catch((e) => console.log("config seed skip:", e.message));
    // Rough estimate only, shown to tenants before a broadcast — Meta's
    // real per-message rate varies and Super Admin can adjust this here.
    await client
      .query(`INSERT INTO platform_config (key, value) VALUES ('whatsapp_marketing_rate', '0.85') ON CONFLICT (key) DO NOTHING`)
      .catch((e) => console.log("config seed skip:", e.message));

    // ── STEP 5: Migrate plan features to machine-readable keys ──
    // Only updates plans that still have old human-readable feature strings
    await client.query(`
      UPDATE plans SET features='["customers"]'::jsonb
      WHERE sort_order=0 AND (features IS NULL OR features::text LIKE '%Up to%' OR features::text LIKE '%Day Free%');

      UPDATE plans SET features='["customers"]'::jsonb
      WHERE sort_order=1 AND (features IS NULL OR features::text LIKE '%Up to%');

      UPDATE plans SET features='["customers","automation","employees"]'::jsonb
      WHERE sort_order=2 AND (features IS NULL OR features::text LIKE '%Unlimited%' OR features::text LIKE '%Full Automation%');
    `).catch((e) => console.log("plan migration skip:", e.message));

    // ── STEP 5b: every plan gets "core" for free ────────────────
    // Basic lead + order management (Leads, Inventory read, Settings, lead/
    // order Stage config, Unverified Leads) must never be miscategorized as
    // a paid add-on — every tenant on any plan needs it to function at all.
    // Idempotent: only touches plans that don't already have the key, so
    // this is safe to run on every boot and also self-heals any future
    // plan an admin creates without remembering to include it.
    await client
      .query(`UPDATE plans SET features = features || '["core"]'::jsonb WHERE NOT (features @> '["core"]'::jsonb)`)
      .catch((e) => console.log("core feature backfill skip:", e.message));

    // ── STEP 5c: recurring billing (Razorpay Subscriptions) ─────
    const alterSubscriptionsBilling = [
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN DEFAULT false`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS razorpay_customer_id VARCHAR(64)`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS razorpay_subscription_id VARCHAR(64)`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS past_due_since TIMESTAMP`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS card_last4 VARCHAR(4)`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS card_network VARCHAR(20)`,
      // One-time nudge for tenants who subscribed under the old one-time
      // Checkout flow (no saved mandate) to either add a card for
      // auto-renewal or keep renewing manually — sent once per row.
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS migration_notice_sent BOOLEAN DEFAULT false`,
      // Extra seats a Super Admin grants by hand, ADDITIVE on top of the
      // plan's own max_employees and any active purchased add-on bundles
      // (see utils/seat-limit.js) — replaces employee_limit_override's old
      // total-replacement semantic (that column is kept, unused, for the
      // one-time migration below, not dropped).
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS superadmin_seat_override INTEGER`,
      // Set when a coupon was redeemed on this subscription's current
      // signup — `coupon_reverted` flips true once activateFromCharge has
      // already scheduled the Razorpay subscription back to the normal
      // full-price plan for cycle 2 onward, so a webhook retry (or the
      // polling fallback racing it) never re-schedules the same change
      // twice or re-marks an already-used coupon.
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS coupon_id INTEGER REFERENCES coupons(id) ON DELETE SET NULL`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS coupon_reverted BOOLEAN DEFAULT false`,
    ];
    for (const q of alterSubscriptionsBilling) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    // ── Trash / restore for Leads and Customers — a soft "delete" just
    // stamps this instead of removing the row, so nothing is lost to an
    // accidental delete. Every normal listing/count query for leads and
    // customers already funnels through routes/leads.js and
    // routes/customers.js's own `visibilityClause`, which both now add
    // `deleted_at IS NULL` — see those files for the full reasoning.
    const alterTrash = [
      `ALTER TABLE leads ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`,
      `ALTER TABLE customers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`,
    ];
    for (const q of alterTrash) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }
    await client
      .query(`CREATE INDEX IF NOT EXISTS idx_leads_deleted_at ON leads(deleted_at) WHERE deleted_at IS NOT NULL`)
      .catch((e) => console.log("index skip:", e.message));
    await client
      .query(`CREATE INDEX IF NOT EXISTS idx_customers_deleted_at ON customers(deleted_at) WHERE deleted_at IS NOT NULL`)
      .catch((e) => console.log("index skip:", e.message));

    await client
      .query(`ALTER TABLE employee_addon_purchases ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP`)
      .catch((e) => console.log("alter skip:", e.message));
    // One-time backfill: a purchase made before expires_at existed gets the
    // same 30-day window as every purchase going forward, counted from its
    // actual paid_at — not treated as permanently exempt from the rule
    // this migration exists to introduce.
    await client
      .query(`UPDATE employee_addon_purchases SET expires_at = paid_at + INTERVAL '30 days' WHERE status='paid' AND expires_at IS NULL AND paid_at IS NOT NULL`)
      .catch((e) => console.log("addon expires_at backfill skip:", e.message));

    // One-time migration: the old employee_limit_override was a single
    // mutated integer that REPLACED the effective limit outright (set once
    // by Super Admin, or bumped by every addon purchase) — it can't be
    // moved wholesale into the new additive superadmin_seat_override
    // column without double-counting whatever a tenant already paid for.
    // The residual left after subtracting the plan's own max_employees and
    // every paid addon bundle's seats is what was actually attributable to
    // a real Super Admin grant; that residual (floored at 0) is what
    // migrates. Guarded by superadmin_seat_override IS NULL so this only
    // ever runs once per row, even though it's on every boot.
    await client
      .query(`
        UPDATE subscriptions s
        SET superadmin_seat_override = GREATEST(0, s.employee_limit_override - p.max_employees - COALESCE((
          SELECT SUM(a.seats_added) FROM employee_addon_purchases a WHERE a.user_id = s.user_id AND a.status = 'paid'
        ), 0))
        FROM plans p
        WHERE p.id = s.plan_id AND s.employee_limit_override IS NOT NULL AND s.superadmin_seat_override IS NULL
      `)
      .catch((e) => console.log("superadmin_seat_override migration skip:", e.message));

    // Dedupe table for Razorpay webhook retries — a webhook delivery can be
    // retried by Razorpay itself, so the event id (not the subscription/
    // payment id) is the idempotency key. Also doubles as the event log the
    // Super Admin panel reads (status/error_message/user_id let a failed or
    // delayed webhook actually be diagnosed from the UI instead of SSH-ing
    // into the server to grep logs).
    await client.query(`
      CREATE TABLE IF NOT EXISTS razorpay_webhook_events (
        event_id VARCHAR(64) PRIMARY KEY,
        event_type VARCHAR(64),
        processed_at TIMESTAMP DEFAULT NOW()
      )
    `).catch((e) => console.log("razorpay_webhook_events create skip:", e.message));
    const alterWebhookEvents = [
      `ALTER TABLE razorpay_webhook_events ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id)`,
      `ALTER TABLE razorpay_webhook_events ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'received'`,
      `ALTER TABLE razorpay_webhook_events ADD COLUMN IF NOT EXISTS error_message TEXT`,
    ];
    for (const q of alterWebhookEvents) {
      await client.query(q).catch((e) => console.log("alter skip:", e.message));
    }

    // Logs every platform/system email send attempt — billing receipts,
    // dunning, trial/renewal reminders, OTPs, contact-form notifications —
    // everything sent through EMAIL_USER via utils/mailer.js's shared
    // send() wrapper. Deliberately does NOT cover tenant-facing outbound
    // automation email (WhatsApp/email/SMS triggers, broadcasts), which
    // goes through each tenant's own SMTP credentials — that's the
    // tenant's own business communication on a different code path, not
    // "did our own system emails silently fail," which is what this table
    // is for.
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_email_log (
        id SERIAL PRIMARY KEY,
        recipient VARCHAR(255),
        email_type VARCHAR(60),
        status VARCHAR(20),
        error_message TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch((e) => console.log("system_email_log create skip:", e.message));
    await client.query(`CREATE INDEX IF NOT EXISTS idx_system_email_log_created_at ON system_email_log(created_at DESC)`).catch(() => {});

    // Every state-changing Super Admin action (plan changes, subscription
    // overrides, tenant suspend/reactivate, impersonation, account-settings
    // changes, ...) writes one row here — see utils/admin-audit.js. Purely
    // read-only actions (viewing a tenant, viewing logs) don't log anything.
    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id SERIAL PRIMARY KEY,
        admin_user_id INTEGER REFERENCES users(id),
        action_type VARCHAR(60) NOT NULL,
        target_type VARCHAR(40),
        target_id INTEGER,
        details JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch((e) => console.log("admin_audit_log create skip:", e.message));
    await client.query(`CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at ON admin_audit_log(created_at DESC)`).catch(() => {});

    // One row per "Ignore" click on the Sidebar's due-follow-up popup —
    // a deliberate audit trail (why an employee skipped it), separate from
    // the lead's own general notes history so the owner-facing Ignored
    // Follow-ups view can list/filter/sort these on their own without
    // wading through every other note ever added to a lead.
    await client.query(`
      CREATE TABLE IF NOT EXISTS follow_up_ignores (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
        ignored_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        follow_up_date_at_time TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch((e) => console.log("follow_up_ignores create skip:", e.message));
    await client.query(`CREATE INDEX IF NOT EXISTS idx_follow_up_ignores_user_id ON follow_up_ignores(user_id)`).catch(() => {});
    await client.query(`CREATE INDEX IF NOT EXISTS idx_follow_up_ignores_lead_id ON follow_up_ignores(lead_id)`).catch(() => {});

    // Tenant-level equivalent of admin_audit_log — every time an owner
    // changes an employee's role_label or permissions, one row here with
    // the full before/after so there's a real history to look back on
    // (surfaced as a "History" view on the Employees page), not just the
    // current state.
    await client.query(`
      CREATE TABLE IF NOT EXISTS employee_permission_audit (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        employee_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        old_role_label VARCHAR(50),
        new_role_label VARCHAR(50),
        old_permissions JSONB,
        new_permissions JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch((e) => console.log("employee_permission_audit create skip:", e.message));
    await client.query(`CREATE INDEX IF NOT EXISTS idx_employee_permission_audit_user_id ON employee_permission_audit(user_id)`).catch(() => {});
    await client.query(`CREATE INDEX IF NOT EXISTS idx_employee_permission_audit_employee_id ON employee_permission_audit(employee_id)`).catch(() => {});

    // One-time rename: 'trial'->'trialing', 'cancelled'->'canceled' so the
    // whole app (backend + frontend) reads one consistent 5-state
    // vocabulary (trialing/active/past_due/canceled/expired). 'active' and
    // 'expired' keep their existing spelling — only these two change.
    await client.query(`
      UPDATE subscriptions SET status='trialing' WHERE status='trial';
      UPDATE subscriptions SET status='canceled' WHERE status='cancelled';
    `).catch((e) => console.log("status rename skip:", e.message));

    // ── STEP 6: Seed superadmin ──────────────────────────────
    // SUPERADMIN_EMAIL/SUPERADMIN_PASSWORD only matter for this one-time
    // seed (or if the row was deleted and needs recreating). Once the row
    // exists, `PUT /superadmin/account` and `PUT /superadmin/account/password`
    // (routes/superadmin.js) update the DB row directly and never touch
    // these env vars — they become irrelevant after first login, same as
    // any seeded admin account. Don't expect changing the env var to change
    // an existing admin's live credentials.
    const bcrypt = require("bcryptjs");
    const saEmail = process.env.SUPERADMIN_EMAIL || "superadmin@zalgo.com";
    const saPass = process.env.SUPERADMIN_PASSWORD || "superadmin123";
    // WARNING for anyone with DB access: `superadminAuth` (middleware/auth.js)
    // is a bare `role === 'superadmin'` check — ANY row with that role gets
    // full, unchecked access to every admin action, with no permission
    // model distinguishing one admin from another. Manually inserting a
    // second superadmin row (or changing another user's role to it) grants
    // that account full access immediately. Do NOT create a second
    // superadmin account without first building a real permission model
    // (parallel to the tenant employee Read/Write/Delete system) — this was
    // explicitly scoped out of the initial Super Admin panel build because
    // only one admin account exists today.
    const exists = await client.query("SELECT id FROM users WHERE email=$1", [
      saEmail,
    ]);
    if (exists.rows.length === 0) {
      const hashed = await bcrypt.hash(saPass, 10);
      await client.query(
        `INSERT INTO users (name, email, password, role, onboarded)
         VALUES ('Super Admin', $1, $2, 'superadmin', true)`,
        [saEmail, hashed],
      );
      console.log(`✅ Superadmin created: ${saEmail} / ${saPass}`);
    } else {
      // Ensure existing superadmin has correct role
      await client.query(
        `UPDATE users SET role='superadmin', onboarded=true WHERE email=$1`,
        [saEmail],
      );
    }

    // ── STEP 6: Mark all existing users as onboarded ─────────
    // Set defaults for existing users who had no role column
    await client
      .query(
        `
      UPDATE users SET role='user', onboarded=true
      WHERE role IS NULL OR role = ''
    `,
      )
      .catch(() => {});

    // Non-blocking sanity check — see the warning above STEP 6's superadmin
    // seed for why more than one matters: every row with this role gets
    // full unchecked access today, so a second one appearing (deliberately
    // or by accident) should be loud, not silent.
    const saCount = await client.query("SELECT COUNT(*) FROM users WHERE role='superadmin'").catch(() => null);
    if (saCount && parseInt(saCount.rows[0].count) > 1) {
      console.warn(`⚠️  WARNING: ${saCount.rows[0].count} superadmin accounts exist — every one has full unchecked access (no permission model built). Verify this is intentional.`);
    }

    console.log("✅ Database initialized successfully");
  } finally {
    client.release();
  }
};

module.exports = { pool, initDB };
