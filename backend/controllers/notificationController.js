import pool from '../config/db.js';
import asyncHandler from '../utils/asyncHandler.js';

export const getNotifications = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const listResult = await pool.query(
    `SELECT * FROM notifications 
     WHERE recipient_id = $1 
     ORDER BY created_at DESC 
     LIMIT 50`,
    [userId]
  );

  const countResult = await pool.query(
    `SELECT COUNT(*) AS unread_count 
     FROM notifications 
     WHERE recipient_id = $1 AND is_read = FALSE`,
    [userId]
  );

  res.json({
    success: true,
    unreadCount: Number(countResult.rows[0].unread_count),
    notifications: listResult.rows
  });
});

export const markAsRead = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { id } = req.params;

  await pool.query(
    `UPDATE notifications SET is_read = TRUE WHERE id = $1 AND recipient_id = $2`,
    [id, userId]
  );

  res.json({ success: true, message: 'Notification marked as read.' });
});

export const markAllAsRead = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  await pool.query(
    `UPDATE notifications SET is_read = TRUE WHERE recipient_id = $1`,
    [userId]
  );

  res.json({ success: true, message: 'All notifications marked as read.' });
});
