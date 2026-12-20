import pool from '../config/db.js';
import ConcurrentStockEngine from '../modules/E4-Concurrent-Stock/stockEngine.js';

async function runConcurrencyTest() {
  console.log('Starting concurrency test: 10 units in stock, 2 simultaneous orders of 8 units.');

  const client = await pool.connect();
  let testVendorId;
  let testProductId;
  let shopkeeperId;
  let req1Id;
  let req2Id;

  try {
    // Make sure required user roles exist before creating test records
    const uRes = await client.query(`SELECT id FROM users WHERE role = 'Vendor' LIMIT 1`);
    const skRes = await client.query(`SELECT id FROM users WHERE role = 'Shopkeeper' LIMIT 1`);
    const custRes = await client.query(`SELECT id FROM users WHERE role = 'Customer' LIMIT 1`);

    if (!uRes.rows.length || !skRes.rows.length || !custRes.rows.length) {
      throw new Error('Missing test users: ensure at least one Vendor, Shopkeeper, and Customer exist.');
    }

    testVendorId = uRes.rows[0].id;
    shopkeeperId = skRes.rows[0].id;
    const customerId = custRes.rows[0].id;

    // Create a temporary product for this test
    const pRes = await client.query(
      `INSERT INTO products (name, category, unit, description)
       VALUES ('Concurrency Test Rice Bag', 'Test Goods', 'Bags', 'Temporary item for race condition test')
       RETURNING id`
    );
    testProductId = pRes.rows[0].id;

    // Set initial stock to 10
    await client.query(
      `INSERT INTO vendor_stock (vendor_id, product_id, available_stock, unit_price, lead_time_days)
       VALUES ($1, $2, 10, 100.00, 1)
       ON CONFLICT (vendor_id, product_id)
       DO UPDATE SET available_stock = 10, unit_price = 100.00`,
      [testVendorId, testProductId]
    );

    // Use a timestamp so request codes stay unique across runs
    const runTag = Date.now();
    const r1 = await client.query(
      `INSERT INTO purchase_requests (request_code, customer_id, product_id, quantity, unit, status)
       VALUES ($1, $2, $3, 8, 'Bags', 'Approved') RETURNING id`,
      [`TEST-REQ-A-${runTag}`, customerId, testProductId]
    );
    req1Id = r1.rows[0].id;

    const r2 = await client.query(
      `INSERT INTO purchase_requests (request_code, customer_id, product_id, quantity, unit, status)
       VALUES ($1, $2, $3, 8, 'Bags', 'Approved') RETURNING id`,
      [`TEST-REQ-B-${runTag}`, customerId, testProductId]
    );
    req2Id = r2.rows[0].id;

    console.log(`Product ID: ${testProductId}, Vendor ID: ${testVendorId}, Initial Stock: 10`);
    console.log('Launching 2 simultaneous orders of 8 bags using Promise.allSettled...');

    // Fire both orders at the same time
    const results = await Promise.allSettled([
      ConcurrentStockEngine.reserveStockAndCreatePO({
        requestId: req1Id,
        shopkeeperId,
        vendorId: testVendorId,
        productId: testProductId,
        quantity: 8
      }),
      ConcurrentStockEngine.reserveStockAndCreatePO({
        requestId: req2Id,
        shopkeeperId,
        vendorId: testVendorId,
        productId: testProductId,
        quantity: 8
      })
    ]);

    const successes = results.filter(r => r.status === 'fulfilled');
    const failures = results.filter(r => r.status === 'rejected');

    console.log(`Successful Orders: ${successes.length}`);
    console.log(`Rejected Orders:   ${failures.length}`);

    if (failures.length > 0) {
      console.log(`Rejection message: "${failures[0].reason?.message || failures[0].reason}"`);
    }

    const finalStockRes = await client.query(
      `SELECT available_stock FROM vendor_stock WHERE vendor_id = $1 AND product_id = $2`,
      [testVendorId, testProductId]
    );
    const finalStock = Number(finalStockRes.rows[0].available_stock);
    console.log(`Final Available Stock: ${finalStock} bags`);

    if (successes.length === 1 && failures.length === 1 && finalStock === 2) {
      console.log('[PASS] Row-level locking prevented overselling. 1 succeeded, 1 rejected, 2 left.');
    } else {
      console.error('[FAIL] Expected 1 success, 1 failure, and final stock of 2.');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('Unexpected error in test:', err);
    process.exitCode = 1;
  } finally {
    // Clean up temporary rows even if the test failed
    if (testProductId) {
      try {
        await client.query('DELETE FROM stock_reservations WHERE product_id = $1', [testProductId]);
        await client.query('DELETE FROM purchase_orders WHERE product_id = $1', [testProductId]);
        await client.query('DELETE FROM purchase_requests WHERE product_id = $1', [testProductId]);
        await client.query('DELETE FROM vendor_stock WHERE product_id = $1', [testProductId]);
        await client.query('DELETE FROM products WHERE id = $1', [testProductId]);
      } catch (cleanupErr) {
        console.error('Cleanup error:', cleanupErr.message);
      }
    }
    client.release();
    await pool.end();
  }
}

runConcurrencyTest();
