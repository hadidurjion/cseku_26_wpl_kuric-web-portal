const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const common = {
  windowMs: 15 * 60 * 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please try again in 15 minutes.' },
};
const perAccount = (req) =>
  `${ipKeyGenerator(req.ip)}|${req.institutionId}|${String(req.body?.email || '').toLowerCase()}`;

// Only failed logins count, so a shared campus network is not blocked by normal use.
exports.loginLimits = [
  rateLimit({ ...common, limit: 100, skipSuccessfulRequests: true }),
  rateLimit({ ...common, limit: 10, skipSuccessfulRequests: true, keyGenerator: perAccount }),
];
exports.forgotLimits = [
  rateLimit({ ...common, limit: 50 }),
  rateLimit({ ...common, limit: 5, keyGenerator: perAccount }),
];
exports.resetLimits = [rateLimit({ ...common, limit: 50, skipSuccessfulRequests: true })];
