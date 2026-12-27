const nodemailer = require('nodemailer');

// Set SMTP_HOST, SMTP_USER and SMTP_PASS in .env to turn email on (see .env.example)
const isConfigured = () =>
  Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

let transport;
function getTransport() {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT) || 587;
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transport;
}

async function sendPasswordReset(to, link) {
  await getTransport().sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to,
    subject: 'Reset your password',
    text: `Someone asked to reset the password of your research portal account.\n\nOpen this link within 15 minutes to choose a new one:\n${link}\n\nIf this was not you, ignore this email. Your password stays the same.`,
  });
}

module.exports = { isConfigured, sendPasswordReset };
