// Policy text. Company details come from environment variables so you never edit code to change them.
// IMPORTANT: this is a solid starting template, not legal advice. Have a lawyer review it before launch.
const e = process.env;
const co = () => ({
  name: e.COMPANY_NAME || 'TurfSpot India',
  email: e.SUPPORT_EMAIL || 'support@example.com',
  phone: e.SUPPORT_PHONE || '',
  address: e.COMPANY_ADDRESS || '',
  officer: e.GRIEVANCE_OFFICER || 'Grievance Officer',
  city: e.JURISDICTION_CITY || 'Bengaluru',
});
const UPDATED = e.LEGAL_UPDATED || '1 January 2027';

function docs() {
  const c = co();
  const contact = [`Email: ${c.email}`, c.phone && `Phone: ${c.phone}`, c.address && `Address: ${c.address}`].filter(Boolean);
  return {
    privacy: {
      title: 'Privacy Policy',
      sections: [
        { h: 'Who we are', p: [`${c.name} ("we", "us") runs the TurfSpot app, which lets players book sports turfs and lets turf owners list them. This policy explains what data we collect, why, and the choices you have. It applies to the app and our servers.`] },
        { h: 'What we collect', ul: [
          'Account details from Google Sign-In: your name, email address and profile photo. We never receive your Google password.',
          'Mobile number: required for turf owners, optional for players.',
          'Business name and turf details you enter as an owner: address, price, timings, amenities, photos and map location.',
          'Booking details: turf, date, time, amount, payment status and refunds.',
          'Payment references (order, payment and refund IDs). Payments are processed by Razorpay; we never see or store your card, UPI PIN or bank login.',
          'Location: only when you tap "Use my location" or open "Near you". Your position is sent to our server to find nearby turfs and is not stored. Owners may save a turf\'s map location as part of the turf listing.',
          'Photos you upload for a turf listing.',
          'Device notification token, so we can send booking updates and reminders (Firebase Cloud Messaging).',
          'Technical logs (such as IP address and request errors) used for security and fixing problems.',
        ] },
        { h: 'Why we use it', ul: [
          'To create your account, sign you in and keep it secure.',
          'To show turfs near you, take bookings, process payments and refunds, and tell you about your bookings.',
          'To let owners manage listings and see their bookings and earnings; customers\' name and, if provided, mobile number are shown to the owner of the turf they book.',
          'To prevent fraud and abuse, resolve disputes and meet legal and tax obligations.',
        ] },
        { h: 'Who we share it with', ul: [
          'The turf owner you book with (your name and contact number for that booking).',
          'Razorpay (payments), Google (sign-in) and Firebase/Google (push notifications) and our hosting and database providers, only as needed to run the service.',
          'Authorities, when required by law.',
          'We do not sell your personal data and we do not show third-party ads.',
        ] },
        { h: 'How long we keep it', p: ['Account data is kept while your account is active. When you delete your account we remove your name, email, phone, photo, sign-in link, device tokens and uploaded photos. Booking and payment records are kept without your personal details for as long as the law requires for accounting and tax (generally up to 8 years).'] },
        { h: 'Your choices and rights', ul: [
          'Access and correct your name and mobile number in Profile.',
          'Delete your account in the app: Profile > Delete account. You can also write to us (see below).',
          'Turn off location or notifications at any time in your phone settings.',
          'You may ask us what data we hold about you or raise a complaint with our Grievance Officer.',
        ] },
        { h: 'Security', p: ['Sign-in uses Google; sessions use short-lived tokens that are stored in your phone\'s secure storage. Data travels over HTTPS. No system is perfectly secure, but we work to protect your data and fix issues quickly.'] },
        { h: 'Children', p: ['The app is not meant for children under 13. If you believe a child has given us personal data, contact us and we will delete it.'] },
        { h: 'Changes', p: ['We may update this policy. We will change the date below and, for important changes, tell you in the app.'] },
        { h: 'Contact and Grievance Officer', p: [`${c.officer}, ${c.name}`], ul: contact },
      ],
    },
    terms: {
      title: 'Terms of Service',
      sections: [
        { h: 'Agreement', p: [`By creating an account or using TurfSpot you agree to these terms. If you do not agree, please do not use the app. The service is provided by ${c.name}.`] },
        { h: 'Our role', p: ['TurfSpot is a platform that connects players with turf owners. The turf, its condition and the sport experience are provided by the owner. We are not the owner or operator of listed turfs.'] },
        { h: 'Accounts', ul: [
          'You sign in with Google and must give accurate information. You are responsible for activity on your account.',
          'Turf owner accounts must be approved by us before use. We may refuse or remove any account that gives false information or breaks these terms.',
          'You must be 18 or older to make payments, or use the app with a parent or guardian.',
        ] },
        { h: 'Bookings and payments', ul: [
          'The price, platform fee and total are shown before you pay. Online payments are processed by Razorpay.',
          'A booking is confirmed once payment succeeds (or, for turfs that approve bookings manually, once the owner accepts). Slots are held for a few minutes while you pay.',
          '"Pay at turf" bookings are paid directly at the venue and are not refundable through the app.',
          'If a slot cannot be given to you after you paid (for example it was taken at the same moment), you get a full refund.',
        ] },
        { h: 'Cancellations and refunds', p: ['See the Cancellation & Refund Policy. In short: full refund if you cancel 24 hours or more before the start, 50% between 4 and 24 hours, none under 4 hours. If an owner declines or cancels your booking, you get a full refund. Refunds go to your original payment method and usually take 5 to 7 working days.'] },
        { h: 'Turf owners', ul: [
          'You confirm you have the right to list and rent out the turf, and that the details, photos and prices are accurate.',
          'You must honour confirmed bookings. Repeated cancellations or poor service may lead to suspension.',
          'We charge a commission on bookings as shown in the app. You are responsible for your own taxes and licences.',
        ] },
        { h: 'Acceptable use', ul: [
          'No fake bookings, misuse of promotions, scraping, reverse engineering, or attempts to break the service or other users\' accounts.',
          'No unlawful, offensive or misleading content in listings or photos. Upload only photos you own or have permission to use.',
        ] },
        { h: 'Safety', p: ['Sport involves risk. You play at your own risk and should follow the venue\'s rules. We are not responsible for injuries or loss of belongings at a venue.'] },
        { h: 'Liability', p: ['To the extent allowed by law, we are not liable for indirect losses, and our total liability for any booking is limited to the amount you paid for that booking. Nothing here limits rights you have under consumer protection law.'] },
        { h: 'Ending your account', p: ['You can delete your account in the app at any time. We may suspend or end accounts that break these terms.'] },
        { h: 'Governing law', p: [`These terms are governed by the laws of India. Courts in ${c.city} have jurisdiction, subject to any consumer rights you have to bring a claim elsewhere.`] },
        { h: 'Contact', ul: contact },
      ],
    },
    refund: {
      title: 'Cancellation & Refund Policy',
      sections: [
        { h: 'Cancelled by you (online payment)', ul: [
          '24 hours or more before the start time: 100% refund.',
          'Between 4 and 24 hours before the start time: 50% refund.',
          'Less than 4 hours before the start time: no refund.',
          'Bookings that have already started cannot be cancelled.',
        ] },
        { h: 'Declined or cancelled by the turf', p: ['If the owner declines your booking request, or a slot cannot be provided after payment, you get a 100% refund automatically.'] },
        { h: 'Pay at turf', p: ['These bookings are paid at the venue. Nothing is charged online, so no refund applies. You can still cancel them in the app so the slot is released.'] },
        { h: 'How refunds are paid', p: ['Refunds are sent to your original payment method through Razorpay and usually reach you in 5 to 7 working days. The app shows the refund status in My Bookings.'] },
        { h: 'Problems with a refund', p: [`Write to us and include your booking code.`], ul: contact },
      ],
    },
    'delete-account': {
      title: 'Delete your account',
      sections: [
        { h: 'In the app (fastest)', ul: ['Open TurfSpot and sign in.', 'Go to Profile.', 'Tap "Delete account" and confirm with Google.'] },
        { h: 'What gets deleted', ul: [
          'Your name, email, mobile number, profile photo and Google sign-in link.',
          'Your notification tokens and, for owners, the photos you uploaded. Your turfs are taken off the app.',
          'You are signed out on every device.',
        ] },
        { h: 'What we keep', p: ['Booking and payment records are kept, without your personal details, because accounting and tax law requires it (generally up to 8 years).'] },
        { h: 'Before you delete', p: ['You cannot delete while you (or customers of your turf) have upcoming bookings. Cancel them first. Refund rules still apply.'] },
        { h: 'Cannot open the app?', p: ['Email us from the address on your account with the subject "Delete my account". We will verify it is you and delete your data within 30 days.'], ul: contact },
      ],
    },
  };
}

module.exports = { docs, company: co, UPDATED };
