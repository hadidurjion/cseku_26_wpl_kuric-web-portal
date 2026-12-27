const jwt = require('jsonwebtoken');
const User = require('../models/User');

async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'No token provided' });
  }

  let decoded;
  try {
    decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
  if (!decoded.institutionId) {
    return res.status(401).json({ message: 'Session outdated. Please log in again.' });
  }

  try {
    // Check the account on every request, so that disabling a user, changing a
    // role or resetting a password takes effect at once.
    const user = await User.findOne({ _id: decoded.id, institutionId: decoded.institutionId })
      .select('+tokenVersion')
      .lean();
    if (!user || user.active === false || (user.tokenVersion || 0) !== (decoded.v || 0)) {
      return res.status(401).json({ message: 'Your session has ended. Please log in again.' });
    }
    req.user = { id: String(user._id), role: user.role, institutionId: decoded.institutionId };
    req.institutionId = decoded.institutionId;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = authMiddleware;
