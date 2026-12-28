const Institution = require('../models/Institution');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const router = express.Router();
const User = require('../models/User');
const crypto = require('crypto');
const authMiddleware = require('../middleware/authMiddleware');
const mailer = require('../services/mailer');
const { makeUpload, IMAGES } = require('../middleware/upload');
const { loginLimits, forgotLimits, resetLimits } = require('../middleware/rateLimits');
const avatarUpload = makeUpload({ prefix: 'avatar', types: IMAGES });

const MIN_PASSWORD = 6;
const isText = (...values) => values.every((v) => typeof v === 'string' && v !== '');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

router.post('/register', async (req, res) => {
  try {
    const { name, email, password, department, designation, institution } = req.body;
    const inst = await Institution.findOne({ slug: (institution || req.headers['x-institution'] || 'ku').toLowerCase(), status: 'Active' });
    if (!inst) return res.status(400).json({ message: 'Institution not found' });

    if (!isText(name, email, password)) {
      return res.status(400).json({ message: 'Name, email and password are required' });
    }
    if (password.length < MIN_PASSWORD) {
      return res.status(400).json({ message: `Password must be at least ${MIN_PASSWORD} characters` });
    }

    const existingUser = await User.findOne({ email, institutionId: inst._id });
    if (existingUser) {
      return res.status(400).json({ message: 'User with this email already exists' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      institutionId: inst._id,
      department,
      designation,
    });

    res.status(201).json({
      message: 'Registration successful',
      user: { id: user._id, name: user.name, email: user.email, role: user.role },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error during registration' });
  }
});

router.post('/login', loginLimits, async (req, res) => {
  try {
    const { email, password, institution } = req.body;
    const inst = await Institution.findOne({ slug: (institution || req.headers['x-institution'] || 'ku').toLowerCase(), status: 'Active' });
    if (!inst) return res.status(400).json({ message: 'Institution not found' });

    if (!isText(email, password)) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const user = await User.findOne({ email, institutionId: inst._id }).select('+tokenVersion');
    if (!user) {
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    if (user.active === false) {
      return res.status(403).json({ message: 'This account is disabled. Please contact your RIC officer.' });
    }

    const token = jwt.sign(
      { id: user._id, role: user.role, institutionId: user.institutionId, v: user.tokenVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      message: 'Login successful',
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error during login' });
  }
});


// Creates a one-time reset link and emails it. Runs after the response is sent, so
// neither the answer nor its timing shows whether the email has an account.
async function sendResetLink(email, institutionId) {
  const user = await User.findOne({ email, institutionId });
  if (!user || user.active === false) return;

  const token = crypto.randomBytes(32).toString('hex');
  await User.updateOne(
    { _id: user._id },
    { resetTokenHash: sha256(token), resetTokenExpires: new Date(Date.now() + 15 * 60 * 1000) }
  );

  const inst = await Institution.findById(institutionId).select('slug');
  const link = new URL('/reset-password', process.env.APP_URL || 'http://localhost:3000');
  link.searchParams.set('token', token);
  link.searchParams.set('ric', inst.slug);

  if (mailer.isConfigured()) {
    await mailer.sendPasswordReset(user.email, link.href);
  } else if (process.env.NODE_ENV !== 'production') {
    console.log(`Email is not set up. Password reset link for ${user.email}: ${link.href}`);
  }
}

// POST forgot password - emails a reset link
router.post('/forgot-password', forgotLimits, (req, res) => {
  const { email } = req.body;
  if (!isText(email)) {
    return res.status(400).json({ message: 'Email is required' });
  }

  res.json({
    message: mailer.isConfigured()
      ? 'If that email is registered, a reset link has been sent to it. The link works for 15 minutes.'
      : 'Reset emails are not available yet. Please ask your RIC officer to reset your password.',
  });
  sendResetLink(email, req.institutionId).catch((err) => console.error('Password reset error:', err.message));
});

// POST reset password using the token
router.post('/reset-password', resetLimits, async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!isText(token, newPassword)) {
      return res.status(400).json({ message: 'Token and new password are required' });
    }
    if (newPassword.length < MIN_PASSWORD) {
      return res.status(400).json({ message: `Password must be at least ${MIN_PASSWORD} characters` });
    }

    const password = await bcrypt.hash(newPassword, 10);
    const user = await User.findOneAndUpdate(
      {
        resetTokenHash: sha256(token),
        resetTokenExpires: { $gt: new Date() },
        institutionId: { $exists: true }, // the link itself identifies the account, in any institution
      },
      {
        $set: { password },
        $unset: { resetTokenHash: 1, resetTokenExpires: 1 },
        $inc: { tokenVersion: 1 },
      }
    );
    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired reset token' });
    }

    res.json({ message: 'Password reset successful. You can now log in.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error resetting password' });
  }
});

// GET logged-in user's own profile
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json({ user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error fetching profile' });
  }
});

router.patch('/me', authMiddleware, async (req, res) => {
  try {
    const allowed = [
      'name', 'department', 'designation', 'bio',
      'phone', 'researchInterests', 'expertise', 'profileLink',
    ];
    const updates = {};
    allowed.forEach((k) => {
      if (req.body[k] !== undefined) updates[k] = req.body[k];
    });

    const user = await User.findByIdAndUpdate(req.user.id, updates, {
      new: true,
    }).select('-password');

    res.json({ message: 'Profile updated', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error updating profile' });
  }
});

router.post('/me/avatar', authMiddleware, avatarUpload.single('avatar'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No image uploaded' });
    }
    const user = await User.findByIdAndUpdate(
      req.user.id,
      { avatar: req.file.filename },
      { new: true }
    ).select('-password');
    res.json({ message: 'Avatar updated', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error uploading avatar' });
  }
});
module.exports = router;


