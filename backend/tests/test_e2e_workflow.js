import pool from '../config/db.js';
import WorkflowEngine, { WORKFLOW_STATES } from '../modules/E1-Workflow/workflowEngine.js';
import VendorDecisionEngine from '../modules/E2-Vendor-Selection/vendorEngine.js';
import IntegrityAndReconciliationEngine from '../modules/E3-Data-Transaction/integrityEngine.js';
import ConcurrentStockEngine from '../modules/E4-Concurrent-Stock/stockEngine.js';

// Unique code per run (full timestamp + random suffix, so codes never collide across runs)
const uniqueCode = (prefix) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

// Quote a SQL identifier safely
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

// Finds the table that stores vendor stock per product (has vendor_id, product_id and a *stock* column),
// so the test can snapshot and restore stock without hard-coding the schema.
async function findVendorStockTable(client) {
  const res = await client.query(`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_name = c.table_name AND t.table_schema = c.table_schema
    WHERE c.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND c.column_name ILIKE '%stock%'
      AND c.table_name IN (
        SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'vendor_id'
        INTERSECT
        SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'product_id'
      )
    ORDER BY (c.column_name = 'available_stock') DESC
    LIMIT 1
  `);
  return res.rows[0] || null;
}

async function createApprovedRequest(client, customerId, productId, shopkeeperId, quantity, description) {
  const insReq = await client.query(
    `INSERT INTO purchase_requests (request_code, customer_id, product_id, quantity, unit, description, status)
     VALUES ($1, $2, $3, $4, 'Pcs', $5, 'Pending') RETURNING *`,
    [uniqueCode('E2E-REQ'), customerId, productId, quantity, description]
  );
  const req = insReq.rows[0];
  WorkflowEngine.validateTransition(req.status, WORKFLOW_STATES.APPROVED);
  await client.query(
    `UPDATE purchase_requests SET status = 'Approved', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [req.id]
  );
  await client.query(
    `INSERT INTO request_approvals (request_id, shopkeeper_id, decision, reason)
     VALUES ($1, $2, 'Approved', 'E2E Automated test approval')`,
    [req.id, shopkeeperId]
  );
  return req;
}

async function runE2EWorkflowTests() {
  console.log('================================================================');
  console.log('RUNNING MANDATORY END-TO-END WORKFLOW INTEGRATION TESTS');
  console.log('================================================================');

  const client = await pool.connect();

  // Stock snapshot so the test leaves vendor stock exactly as it found it
  let stockTable = null;
  let stockSnapshot = null; // { vendorId, productId, value }

  try {
    // Lookup demo users
    const usersRes = await client.query('SELECT id, email, role, full_name FROM users ORDER BY id');
    const uMap = {};
    usersRes.rows.forEach(u => { if (!uMap[u.role]) uMap[u.role] = u; });

    const customer = uMap['Customer'];
    const shopkeeper = uMap['Shopkeeper'];
    const warehouse = uMap['Warehouse'];
    const finance = uMap['Finance'];

    const missingRoles = ['Customer', 'Shopkeeper', 'Warehouse', 'Finance'].filter(r => !uMap[r]);
    if (missingRoles.length) {
      throw new Error(`Missing demo users for role(s): ${missingRoles.join(', ')}. Run the seed script first.`);
    }

    // Lookup Mechanical Keyboard product
    const prodRes = await client.query("SELECT id, name FROM products WHERE name ILIKE '%Keyboard%' LIMIT 1");
    const keyboard = prodRes.rows[0];
    if (!keyboard) {
      throw new Error('No Keyboard product found. Run the seed script first.');
    }

    stockTable = await findVendorStockTable(client);

    console.log(`\n--- Test 1: Customer to Shopkeeper Workflow ---`);
    // Customer creates request for 20 keyboards
    const reqCode = uniqueCode('E2E-REQ');
    const insReq = await client.query(
      `INSERT INTO purchase_requests (request_code, customer_id, product_id, quantity, unit, description, status)
       VALUES ($1, $2, $3, 20, 'Pcs', 'E2E Test Requisition for 20 Keyboards', 'Pending') RETURNING *`,
      [reqCode, customer.id, keyboard.id]
    );
    const request = insReq.rows[0];
    console.log(`1. Customer created request: ${request.request_code} (Status: ${request.status})`);

    // Shopkeeper approves
    WorkflowEngine.validateTransition(request.status, WORKFLOW_STATES.APPROVED);
    await client.query(
      `UPDATE purchase_requests SET status = 'Approved', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [request.id]
    );
    await client.query(
      `INSERT INTO request_approvals (request_id, shopkeeper_id, decision, reason)
       VALUES ($1, $2, 'Approved', 'E2E Automated test approval')`,
      [request.id, shopkeeper.id]
    );
    const approvedCheck = await client.query('SELECT status FROM purchase_requests WHERE id = $1', [request.id]);
    if (approvedCheck.rows[0].status !== 'Approved') {
      throw new Error(`Expected request status Approved, found ${approvedCheck.rows[0].status}`);
    }
    console.log(`2. Shopkeeper approved request -> Status updated to Approved.`);

    console.log(`\n--- Test 2 & 3: Single-Vendor Selection & Price Recommendation (20 Keyboards) ---`);
    const evalResult = await VendorDecisionEngine.evaluateVendors(keyboard.id, 20, client);
    console.log(`Total Vendors evaluated: ${evalResult.totalVendors}`);
    console.log(`Eligible Vendors (stock >= 20): ${evalResult.eligibleCount}`);

    // Print comparison table to console
    evalResult.vendors.forEach(v => {
      console.log(`   Vendor: ${v.vendor_name.padEnd(25)} | Stock: ${String(v.available_stock).padStart(2)} | Unit: ₹${Number(v.unit_price).toFixed(2)} | Eligible: ${v.is_eligible ? 'YES' : 'NO'} | Rec: ${v.is_recommended ? '* RECOMMENDED' : '-'}`);
    });

    // Eligibility must match stock rule
    evalResult.vendors.forEach(v => {
      const shouldBeEligible = Number(v.available_stock) >= 20;
      if (Boolean(v.is_eligible) !== shouldBeEligible) {
        throw new Error(`Eligibility wrong for ${v.vendor_name}: stock ${v.available_stock}, is_eligible=${v.is_eligible}`);
      }
    });

    const recommendedList = evalResult.vendors.filter(v => v.is_recommended);
    if (recommendedList.length === 0) {
      throw new Error('No recommended vendor identified! (If earlier runs used up vendor stock, re-run the seed script once.)');
    }
    if (recommendedList.length > 1) {
      throw new Error(`Expected exactly 1 recommended vendor, found ${recommendedList.length}`);
    }
    const recommended = recommendedList[0];

    // Verify the recommendation really is the lowest price among eligible vendors
    const eligible = evalResult.vendors.filter(v => v.is_eligible);
    const lowestPrice = Math.min(...eligible.map(v => Number(v.unit_price)));
    if (!recommended.is_eligible || Number(recommended.unit_price) !== lowestPrice) {
      throw new Error(`Recommended vendor ${recommended.vendor_name} (₹${recommended.unit_price}) is not the lowest-priced eligible vendor (₹${lowestPrice})`);
    }
    console.log(`Recommended Vendor: ${recommended.vendor_name} (Lowest price among eligible)`);

    // Snapshot this vendor's stock so it can be restored after the run
    if (stockTable) {
      const snap = await client.query(
        `SELECT ${quoteIdent(stockTable.column_name)} AS stock FROM ${quoteIdent(stockTable.table_name)}
         WHERE vendor_id = $1 AND product_id = $2`,
        [recommended.vendor_id, keyboard.id]
      );
      if (snap.rows[0]) {
        stockSnapshot = { vendorId: recommended.vendor_id, productId: keyboard.id, value: snap.rows[0].stock };
      }
    }

    console.log(`\n--- Test 4: Vendor Stock Lock & PO Confirmation (Engine 4) ---`);
    const stockBefore = Number(recommended.available_stock);
    const orderResult = await ConcurrentStockEngine.reserveStockAndCreatePO({
      requestId: request.id,
      shopkeeperId: shopkeeper.id,
      vendorId: recommended.vendor_id,
      productId: keyboard.id,
      quantity: 20
    });
    const po = orderResult.purchaseOrder;
    console.log(`Confirmed Purchase Order: ${po.po_number} (Total Amount: ₹${Number(po.total_amount).toFixed(2)})`);
    console.log(`Remaining stock for vendor: ${orderResult.remainingStock} units`);

    if (Number(orderResult.remainingStock) !== stockBefore - 20) {
      throw new Error(`Stock not deducted correctly: before ${stockBefore}, after ${orderResult.remainingStock}, expected ${stockBefore - 20}`);
    }
    const expectedTotal = Number(recommended.unit_price) * 20;
    if (Math.abs(Number(po.total_amount) - expectedTotal) > 0.01) {
      throw new Error(`PO total ₹${po.total_amount} does not equal 20 x ₹${recommended.unit_price}`);
    }

    console.log(`\n--- Test 5: Warehouse Goods Receipt Note (GRN) ---`);
    const grnCode = uniqueCode('E2E-GRN');
    const insGrn = await client.query(
      `INSERT INTO goods_receipts (grn_number, po_id, warehouse_id, ordered_quantity, received_quantity, damaged_quantity, missing_quantity, status, remarks)
       VALUES ($1, $2, $3, 20, 20, 0, 0, 'Full', 'All 20 keyboards inspected intact') RETURNING *`,
      [grnCode, po.id, warehouse.id]
    );
    const grn = insGrn.rows[0];
    await client.query(`UPDATE purchase_orders SET status = 'Received' WHERE id = $1`, [po.id]);
    await client.query(`UPDATE purchase_requests SET status = 'Received' WHERE id = $1`, [request.id]);
    console.log(`Logged GRN: ${grn.grn_number} (Received: ${grn.received_quantity}/20 units, Status: ${grn.status})`);

    console.log(`\n--- Test 6: Vendor Digital Invoice & Three-Way Reconciliation (Engine 3) ---`);
    // Vendor submits invoice
    const invCode = uniqueCode('E2E-INV');
    const insInv = await client.query(
      `INSERT INTO invoices (invoice_number, po_id, vendor_id, quantity, unit_price, total_amount, status)
       VALUES ($1, $2, $3, 20, $4, $5, 'Submitted') RETURNING *`,
      [invCode, po.id, recommended.vendor_id, po.unit_price, po.total_amount]
    );
    const inv = insInv.rows[0];
    console.log(`Submitted Invoice: ${inv.invoice_number} (Amount: ₹${Number(inv.total_amount).toFixed(2)})`);

    // Finance executes 3-way match
    const matchResult = await IntegrityAndReconciliationEngine.performThreeWayMatch(
      po.id, grn.id, inv.id, finance.id, client
    );
    console.log(`Reconciliation Result: ${matchResult.status} (Matched: ${matchResult.isMatched})`);
    if (!matchResult.isMatched) {
      throw new Error(`Reconciliation unexpectedly failed: ${matchResult.discrepancies.join(', ')}`);
    }

    console.log(`\n--- Test 7: Mismatch Testing & Payment Blocking Verification ---`);
    // Create mismatch invoice to test payment blocking (quantity AND price differ from PO)
    const mismatchPrice = Number(po.unit_price) + 100;
    const mismatchInvCode = uniqueCode('E2E-MISMATCH');
    const insMismatchInv = await client.query(
      `INSERT INTO invoices (invoice_number, po_id, vendor_id, quantity, unit_price, total_amount, status)
       VALUES ($1, $2, $3, 25, $4, $5, 'Submitted') RETURNING *`,
      [mismatchInvCode, po.id, recommended.vendor_id, mismatchPrice, mismatchPrice * 25]
    );
    const mismatchMatch = await IntegrityAndReconciliationEngine.performThreeWayMatch(
      po.id, grn.id, insMismatchInv.rows[0].id, finance.id, client
    );
    console.log(`Mismatch Test Status: ${mismatchMatch.status} (Matched: ${mismatchMatch.isMatched})`);
    console.log(`Expected Discrepancies detected: "${mismatchMatch.discrepancies.join(' | ')}"`);

    if (mismatchMatch.isMatched) {
      throw new Error('Mismatched invoice was wrongly reconciled as Matched!');
    }
    if (!mismatchMatch.discrepancies || mismatchMatch.discrepancies.length === 0) {
      throw new Error('Mismatch detected but no discrepancies were reported!');
    }

    // Verify payment is strictly blocked on mismatch
    let blockedCaught = false;
    try {
      await IntegrityAndReconciliationEngine.recordPaymentAndComplete({
        reconciliationId: mismatchMatch.reconciliation.id,
        paymentMethod: 'Test Transfer',
        referenceNumber: 'TEST-FAIL-REF',
        financeUserId: finance.id,
        client
      });
    } catch (err) {
      blockedCaught = true;
      console.log(`[PASS] Success: Engine 3 correctly BLOCKED payment on mismatch: "${err.message}"`);
    }

    if (!blockedCaught) {
      throw new Error('Payment was NOT blocked on mismatch!');
    }

    console.log(`\n--- Test 8: Final Payment Disbursal & Workflow Completion ---`);
    const payment = await IntegrityAndReconciliationEngine.recordPaymentAndComplete({
      reconciliationId: matchResult.reconciliation.id,
      paymentMethod: 'Corporate RTGS Settlement',
      referenceNumber: uniqueCode('RTGS-E2E-SETTLE'),
      financeUserId: finance.id,
      client
    });
    console.log(`Payment Disbursed: ${payment.payment_number} (₹${Number(payment.amount).toFixed(2)})`);

    if (Math.abs(Number(payment.amount) - Number(po.total_amount)) > 0.01) {
      throw new Error(`Payment amount ₹${payment.amount} does not match PO total ₹${po.total_amount}`);
    }

    // Verify final status in PostgreSQL
    const finalReq = await client.query('SELECT status FROM purchase_requests WHERE id = $1', [request.id]);
    console.log(`Final Purchase Request Status in DB: ${finalReq.rows[0].status}`);

    if (finalReq.rows[0].status !== 'Completed') {
      throw new Error('Request status did not transition to Completed!');
    }

    console.log(`\n--- Test 9: Concurrent Stock Reservation Race (Engine 4) ---`);
    if (!stockTable || !stockSnapshot) {
      console.log('[SKIP] Vendor stock table not found, cannot set up race safely.');
    } else {
      // Put stock back to its original level, then make two orders race for it.
      await client.query(
        `UPDATE ${quoteIdent(stockTable.table_name)} SET ${quoteIdent(stockTable.column_name)} = $1
         WHERE vendor_id = $2 AND product_id = $3`,
        [stockSnapshot.value, stockSnapshot.vendorId, stockSnapshot.productId]
      );
      const raceStock = Number(stockSnapshot.value);
      const raceQty = Math.floor(raceStock / 2) + 1; // two of these can never both fit

      const raceReqA = await createApprovedRequest(client, customer.id, keyboard.id, shopkeeper.id, raceQty, 'E2E Concurrency Test A');
      const raceReqB = await createApprovedRequest(client, customer.id, keyboard.id, shopkeeper.id, raceQty, 'E2E Concurrency Test B');

      const raceResults = await Promise.allSettled([raceReqA, raceReqB].map(r =>
        ConcurrentStockEngine.reserveStockAndCreatePO({
          requestId: r.id,
          shopkeeperId: shopkeeper.id,
          vendorId: recommended.vendor_id,
          productId: keyboard.id,
          quantity: raceQty
        })
      ));

      const succeeded = raceResults.filter(r => r.status === 'fulfilled').length;
      const rejected = raceResults.filter(r => r.status === 'rejected');
      console.log(`Two simultaneous orders of ${raceQty} units against stock of ${raceStock}: ${succeeded} succeeded, ${rejected.length} rejected`);
      if (rejected[0]) console.log(`   Rejection reason: "${rejected[0].reason?.message}"`);

      const afterRace = await client.query(
        `SELECT ${quoteIdent(stockTable.column_name)} AS stock FROM ${quoteIdent(stockTable.table_name)}
         WHERE vendor_id = $1 AND product_id = $2`,
        [recommended.vendor_id, keyboard.id]
      );
      const stockAfterRace = Number(afterRace.rows[0].stock);

      if (succeeded !== 1) {
        throw new Error(`Expected exactly 1 reservation to succeed, got ${succeeded} (possible overselling / lost update)`);
      }
      if (stockAfterRace < 0 || stockAfterRace !== raceStock - raceQty) {
        throw new Error(`Stock inconsistent after race: ${stockAfterRace}, expected ${raceStock - raceQty}`);
      }
      console.log(`[PASS] Engine 4 prevented overselling. Stock after race: ${stockAfterRace} units`);
    }

    console.log(`\n[PASS] ALL 8 MANDATORY INTEGRATION SCENARIOS PASSED WITH 100% SUCCESS!`);

  } catch (err) {
    console.error('[FAIL] E2E Integration test failed:', err);
    process.exitCode = 1; // lets the finally block restore stock and close the pool
  } finally {
    // Restore vendor stock so the suite can be run again and again
    if (stockTable && stockSnapshot) {
      try {
        await client.query(
          `UPDATE ${quoteIdent(stockTable.table_name)} SET ${quoteIdent(stockTable.column_name)} = $1
           WHERE vendor_id = $2 AND product_id = $3`,
          [stockSnapshot.value, stockSnapshot.vendorId, stockSnapshot.productId]
        );
        console.log(`(Cleanup) Vendor stock restored to ${stockSnapshot.value} units.`);
      } catch (cleanupErr) {
        console.error('(Cleanup) Could not restore vendor stock:', cleanupErr.message);
      }
    }
    client.release();
    await pool.end();
  }
}

runE2EWorkflowTests();
