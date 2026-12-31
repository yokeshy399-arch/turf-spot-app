const { query } = require('../db');
const { getClient } = require('../razorpay');

/**
 * Sends a pending refund to Razorpay. Safe to call repeatedly: the UPDATE ... RETURNING claims the row,
 * so two callers can never refund the same booking twice. On failure the booking is marked 'failed'
 * and an admin can retry from POST /api/admin/bookings/:id/retry-refund.
 */
async function issueRefund(bookingId) {
  const claimed = (await query(
    `UPDATE bookings SET refund_status='initiated'
     WHERE id=$1 AND refund_status IN ('pending','failed') AND refund>0 AND razorpay_payment_id IS NOT NULL
     RETURNING id,code,refund,amount,owner_share,route_account,route_reversed,razorpay_payment_id`, [bookingId])).rows[0];
  if (!claimed) return { skipped: true };
  try {
    const rzp = getClient();
    // Razorpay Route: if the owner's share was already split off, take back the same fraction of it that we refund to the customer.
    // (Full refund -> all of the owner's share; 50% refund -> half.) Tracked in route_reversed so a retry never reverses twice.
    if (claimed.route_account && claimed.route_reversed == null) {
      const reversal = Math.round((claimed.owner_share * claimed.refund) / claimed.amount);
      if (reversal > 0) {
        const items = (await rzp.payments.fetchTransfer(claimed.razorpay_payment_id)).items || [];
        const tr = items.find((t) => t.recipient === claimed.route_account);
        if (tr) await rzp.transfers.reverse(tr.id, { amount: reversal * 100 });
      }
      await query('UPDATE bookings SET route_reversed=$2 WHERE id=$1', [bookingId, reversal]);
    }
    const r = await rzp.payments.refund(claimed.razorpay_payment_id, {
      amount: claimed.refund * 100, speed: 'normal', receipt: claimed.code, notes: { booking: claimed.code },
    });
    await query('UPDATE bookings SET razorpay_refund_id=$2, refund_status=$3 WHERE id=$1',
      [bookingId, r.id, r.status === 'processed' ? 'processed' : 'initiated']);
    return { ok: true, refundId: r.id };
  } catch (e) {
    console.error('[refund] failed for booking', bookingId, e?.error?.description || e.message);
    await query("UPDATE bookings SET refund_status='failed' WHERE id=$1", [bookingId]);
    return { failed: true };
  }
}

module.exports = { issueRefund };
