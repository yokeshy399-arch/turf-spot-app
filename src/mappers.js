const config = require('./config');

const mapUser = (u) => ({ id: u.id, name: u.name, phone: u.phone || '', email: u.email, role: u.role, businessName: u.business_name, active: u.active, picture: u.picture || '', ownerStatus: u.owner_status || 'approved', rejectReason: u.owner_reject_reason || '' });

const mapTurf = (r) => ({
  id: r.id, ownerId: r.owner_id, name: r.name, city: r.city, state: r.state, area: r.area, pincode: r.pincode,
  address: r.address, lat: r.lat, lng: r.lng, sports: r.sports, amenities: r.amenities, images: r.images,
  price: r.price_per_hour, openHour: r.open_hour, closeHour: r.close_hour, indoor: r.indoor,
  dimensions: r.dimensions, flooring: r.flooring, phone: r.phone, requiresApproval: r.requires_approval,
  featured: r.featured, status: r.status, rejectReason: r.reject_reason,
  rating: Number(r.rating), reviews: r.review_count, createdAt: r.created_at,
  ownerName: r.owner_name, ownerPhone: r.owner_phone || '',
  onlinePayments: !config.routeEnabled() || !!r.online_payments,
  distanceKm: r.distance_km == null ? null : Math.round(Number(r.distance_km) * 10) / 10,
});

const mapBooking = (r) => ({
  id: r.id, code: r.code, turfId: r.turf_id, turfName: r.turf_name, city: r.city, sport: r.sport, date: r.date,
  startHour: r.start_hour, endHour: r.end_hour, subtotal: r.subtotal, platformFee: r.platform_fee,
  commission: r.commission, amount: r.amount, payment: r.payment_method, paymentStatus: r.payment_status,
  status: r.status, refund: r.refund, refundStatus: r.refund_status, createdAt: r.created_at,
  customerName: r.customer_name, customerPhone: r.customer_phone,
});

const BOOKING_SQL = `
  SELECT b.id,b.code,b.turf_id,t.name turf_name,t.city,b.sport,to_char(b.day,'YYYY-MM-DD') AS date,
         b.start_hour,b.end_hour,b.subtotal,b.platform_fee,b.commission,b.amount,b.payment_method,
         b.payment_status,b.status,b.refund,b.refund_status,b.created_at,u.name customer_name,u.phone customer_phone,t.owner_id
  FROM bookings b JOIN turfs t ON t.id=b.turf_id JOIN users u ON u.id=b.user_id`;

module.exports = { mapUser, mapTurf, mapBooking, BOOKING_SQL };
