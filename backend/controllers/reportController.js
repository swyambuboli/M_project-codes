import pool from '../config/db.js';
import asyncHandler from '../utils/asyncHandler.js';

export const getSystemOverview = asyncHandler(async (req, res) => {
  const countRows = async (table, condition = '') => {
    const { rows } = await pool.query(`SELECT COUNT(*) FROM ${table} ${condition}`);
    return Number(rows[0].count);
  };

  const [totalRequests, pendingRequests, approvedRequests, completedRequests, totalGRNs, activeVendorsCount] =
    await Promise.all([
      countRows('purchase_requests'),
      countRows('purchase_requests', "WHERE status = 'Pending'"),
      countRows('purchase_requests', "WHERE status = 'Approved'"),
      countRows('purchase_requests', "WHERE status = 'Completed'"),
      countRows('goods_receipts'),
      countRows('users', "WHERE role = 'Vendor' AND is_active = TRUE")
    ]);

  const orderTotals = await pool.query(
    'SELECT COUNT(*), COALESCE(SUM(total_amount), 0) AS total_val FROM purchase_orders'
  );
  const paymentTotals = await pool.query(
    "SELECT COUNT(*), COALESCE(SUM(amount), 0) AS paid_val FROM payments WHERE status = 'Completed'"
  );

  const statusBreakdown = await pool.query(
    `SELECT status, COUNT(*) AS count 
     FROM purchase_requests 
     GROUP BY status`
  );

  const recentOrders = await pool.query(
    `SELECT po.id, po.po_number, po.total_amount, po.status, p.name AS product_name, v.full_name AS vendor_name, po.created_at
     FROM purchase_orders po
     JOIN products p ON po.product_id = p.id
     JOIN users v ON po.vendor_id = v.id
     ORDER BY po.created_at DESC LIMIT 6`
  );

  res.json({
    success: true,
    summary: {
      totalRequests,
      pendingRequests,
      approvedRequests,
      completedRequests,
      totalOrdersCount: Number(orderTotals.rows[0].count),
      totalOrdersValue: Number(orderTotals.rows[0].total_val),
      totalGRNs,
      totalPaymentsCount: Number(paymentTotals.rows[0].count),
      totalPaidValue: Number(paymentTotals.rows[0].paid_val),
      activeVendorsCount
    },
    statusDistribution: statusBreakdown.rows,
    recentOrders: recentOrders.rows
  });
});

export const getAuditLogs = asyncHandler(async (req, res) => {
  const { limit = 100 } = req.query;

  const auditLogsRows = await pool.query(
    `SELECT 
      al.*,
      u.email AS actor_email,
      u.full_name AS actor_name
     FROM audit_logs al
     LEFT JOIN users u ON al.actor_id = u.id
     ORDER BY al.created_at DESC 
     LIMIT $1`,
    [Number(limit)]
  );

  res.json({ success: true, auditLogs: auditLogsRows.rows });
});
