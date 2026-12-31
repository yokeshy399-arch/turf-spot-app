const { query } = require('../db');
const { bad } = require('../util');
const india = require('../data/india');

const SPORTS = ['Football', 'Cricket', 'Badminton', 'Basketball', 'Volleyball', 'Tennis', 'Pickleball', 'Box Cricket', 'Multi-sport'];
const AMENITIES = ['Parking', 'Changing Room', 'Washroom', 'Floodlights', 'Drinking Water', 'Cafe', 'First Aid', 'Equipment Rental', 'Seating'];
const OWN_IMAGE = /^\/api\/images\/[a-f0-9]{32}$/;

/**
 * Validates turf input from an owner or an admin.
 * @param ownerId  the user who owns the turf (images must have been uploaded by the owner or by the acting user)
 * @param actorId  the user making the request
 * @param opts.requireLocation  new turfs must have coordinates so they show up in "near me"
 */
async function parseTurf(b, { ownerId, actorId, requireLocation = false }) {
  const s = (k, max = 200) => String(b[k] ?? '').trim().slice(0, max);
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const t = {
    name: s('name', 100), city: s('city', 60), state: s('state', 60), area: s('area', 80), pincode: s('pincode', 10),
    address: s('address', 250), dimensions: s('dimensions', 60), flooring: s('flooring', 60), phone: s('phone', 20),
    sports: Array.isArray(b.sports) ? b.sports.filter((x) => SPORTS.includes(x)) : [],
    amenities: Array.isArray(b.amenities) ? b.amenities.filter((x) => AMENITIES.includes(x)) : [],
    images: Array.isArray(b.images) ? [...new Set(b.images.map(String))].slice(0, 8) : [],
    price: parseInt(b.price), openHour: parseInt(b.openHour), closeHour: parseInt(b.closeHour),
    indoor: !!b.indoor, requiresApproval: !!b.requiresApproval, lat: num(b.lat), lng: num(b.lng),
  };
  if (t.name.length < 3) throw bad('Turf name is required');
  if (!india[t.state]) throw bad('Select a state');
  if (!/^[\p{L}0-9 .,'()&/-]{2,60}$/u.test(t.city)) throw bad('Select or enter the district');
  const blocked = await query('SELECT 1 FROM cities WHERE name=$1 AND state=$2 AND NOT active', [t.city, t.state]);
  if (blocked.rowCount) throw bad('Turfs are not being accepted in that district yet');
  if (t.address.length < 5) throw bad('Enter the full address');
  if (!/^\d{6}$/.test(t.pincode)) throw bad('Enter a valid 6-digit PIN code');
  if (!t.sports.length) throw bad('Select at least one sport');
  if (!(t.price >= 100 && t.price <= 100000)) throw bad('Hourly price must be between 100 and 100000');
  if (!(t.openHour >= 0 && t.openHour <= 23 && t.closeHour > t.openHour && t.closeHour <= 24)) throw bad('Invalid operating hours');
  if (Number.isNaN(t.lat) || Number.isNaN(t.lng) || (t.lat == null) !== (t.lng == null)) throw bad('Invalid coordinates');
  if (t.lat != null && !(t.lat >= 6 && t.lat <= 38 && t.lng >= 68 && t.lng <= 98)) throw bad('Latitude/longitude must be within India');
  if (requireLocation && t.lat == null) throw bad('Please set the turf location (use "Use my current location" or enter coordinates) so nearby players can find it');

  // Photos: only HTTPS links or images uploaded through our own upload endpoint by this owner/actor.
  for (const u of t.images) {
    if (OWN_IMAGE.test(u)) {
      const ok = await query('SELECT 1 FROM images WHERE id=$1 AND uploader_id = ANY($2::int[])', [u.split('/').pop(), [ownerId, actorId]]);
      if (!ok.rowCount) throw bad('One of the photos is invalid. Please upload it again.');
    } else if (!/^https:\/\/[^\s]{4,500}$/.test(u)) {
      throw bad('Photos must be uploaded from your phone.');
    }
  }
  return t;
}

/** Makes the turf's district appear in the city picker (call when a turf goes live). */
const ensureCity = (c, city, state) => c.query('INSERT INTO cities(name,state) VALUES ($1,$2) ON CONFLICT (name,state) DO NOTHING', [city, state]);

const cols = (t) => [t.name, t.city, t.state, t.area, t.pincode, t.address, t.lat, t.lng, t.sports, t.amenities, t.images,
  t.price, t.openHour, t.closeHour, t.indoor, t.dimensions, t.flooring, t.phone, t.requiresApproval];

module.exports = { parseTurf, cols, ensureCity, SPORTS, AMENITIES };
