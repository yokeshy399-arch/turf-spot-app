require('../config');
const { pool } = require('../db');
const PROD = process.env.NODE_ENV === 'production';

const CITIES = [
  ['Bengaluru', 'Karnataka'], ['Mumbai', 'Maharashtra'], ['Delhi', 'Delhi'], ['Gurugram', 'Haryana'],
  ['Hyderabad', 'Telangana'], ['Chennai', 'Tamil Nadu'], ['Pune', 'Maharashtra'], ['Kolkata', 'West Bengal'],
  ['Ahmedabad', 'Gujarat'], ['Jaipur', 'Rajasthan'], ['Chandigarh', 'Chandigarh'],
];
const FULL = ['Parking', 'Changing Room', 'Washroom', 'Floodlights', 'Drinking Water', 'Cafe', 'First Aid', 'Seating'];
const STD = ['Parking', 'Washroom', 'Drinking Water', 'Floodlights'];

// name, city, state, area, pin, address, sports, amenities, price, rating, reviews, lat, lng, indoor, featured
const TURFS = [
  ['Strikers Arena', 'Bengaluru', 'Karnataka', 'Koramangala', '560034', '80 Feet Rd, 4th Block, Koramangala', ['Football', 'Box Cricket'], FULL, 1200, 4.7, 312, 12.93, 77.62, false, true],
  ['Whitefield Sports Hub', 'Bengaluru', 'Karnataka', 'Whitefield', '560066', 'ITPL Main Rd, Whitefield', ['Cricket', 'Football', 'Multi-sport'], FULL, 1500, 4.5, 198, 12.97, 77.75, false, true],
  ['Smash Court Indoor', 'Bengaluru', 'Karnataka', 'HSR Layout', '560102', 'Sector 2, HSR Layout', ['Badminton', 'Pickleball'], STD, 600, 4.6, 421, 12.91, 77.64, true, false],
  ['Bandra Box Cricket', 'Mumbai', 'Maharashtra', 'Bandra West', '400050', 'Hill Rd, Bandra West', ['Box Cricket', 'Football'], STD, 1800, 4.4, 256, 19.06, 72.83, false, true],
  ['Andheri Pro Turf', 'Mumbai', 'Maharashtra', 'Andheri East', '400069', 'Chakala, Andheri East', ['Football', 'Cricket'], FULL, 2200, 4.8, 540, 19.12, 72.87, false, false],
  ['Capital Kickoff', 'Delhi', 'Delhi', 'Saket', '110017', 'Press Enclave Rd, Saket', ['Football', 'Basketball', 'Multi-sport'], FULL, 1600, 4.3, 167, 28.52, 77.21, false, true],
  ['Hitech Turf Zone', 'Hyderabad', 'Telangana', 'HITEC City', '500081', 'Madhapur, HITEC City', ['Cricket', 'Football', 'Box Cricket'], FULL, 1400, 4.6, 289, 17.45, 78.38, false, true],
  ['Koregaon Kicks', 'Pune', 'Maharashtra', 'Koregaon Park', '411001', 'Lane 5, Koregaon Park', ['Football', 'Cricket', 'Multi-sport'], FULL, 1300, 4.7, 233, 18.54, 73.89, false, false],
];

async function user(name, email, role, business = '') {
  const e = await pool.query('SELECT id FROM users WHERE lower(email)=$1', [email.toLowerCase()]);
  if (e.rows[0]) return e.rows[0].id;
  const r = await pool.query("INSERT INTO users(name,email,role,business_name,owner_status) VALUES ($1,$2,$3,$4,'approved') RETURNING id", [name, email, role, business]);
  return r.rows[0].id;
}

(async () => {
  for (const [n, st] of CITIES) {
    await pool.query('INSERT INTO cities(name,state) VALUES ($1,$2) ON CONFLICT DO NOTHING', [n, st]);
  }
  // The admin signs in with Google using this email (it is linked on first login).
  await user('Admin', process.env.ADMIN_EMAIL, 'admin');
  if (PROD) {
    console.log('Seeded cities + admin. (Demo turfs are never created in production.)');
    return pool.end();
  }
  // Demo data for development only. This owner cannot sign in (the .invalid domain is reserved and never real).
  const owner = await user('Demo Owner', 'demo-owner@turfspot.invalid', 'owner', 'Demo Sports Pvt Ltd');
  const { rows } = await pool.query('SELECT COUNT(*)::int c FROM turfs');
  if (rows[0].c === 0) {
    for (const t of TURFS) {
      await pool.query(
        `INSERT INTO turfs(owner_id,name,city,state,area,pincode,address,sports,amenities,price_per_hour,rating,review_count,lat,lng,indoor,featured,status,open_hour,close_hour)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'approved',$17,$18)`,
        [owner, t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], t[9], t[10], t[11], t[12], t[13], t[14], 6, t[13] ? 23 : 24]);
    }
  }
  console.log('Seeded. Admin email:', process.env.ADMIN_EMAIL, '(sign in with Google, choose "Register")');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
