const express = require('express');
const router = express.Router();
const Proposal = require('../models/Proposal');
const FundedProject = require('../models/FundedProject');
const authMiddleware = require('../middleware/authMiddleware');
const { UPLOAD_DIR } = require('../middleware/upload');

// GET a proposal attachment or funding report. Allowed for its researcher, the
// assigned reviewer (attachments only) and the officers of the same institution.
router.get('/:filename', authMiddleware, async (req, res) => {
  const notFound = () => res.status(404).json({ message: 'File not found' });
  try {
    const { filename } = req.params;
    if (/[/\\\0]/.test(filename)) return notFound();

    const { id, role } = req.user;
    const isOfficer = role === 'officer';

    const proposal = await Proposal.findOne({
      'attachments.filename': filename,
      ...(isOfficer ? {} : { $or: [{ researcher: id }, { reviewer: id }] }),
    });
    let downloadName = proposal?.attachments.find((a) => a.filename === filename)?.originalName;

    if (!proposal) {
      const project = await FundedProject.findOne({
        'installments.reportFile': filename,
        ...(isOfficer ? {} : { researcher: id }),
      });
      if (!project) return notFound();
      downloadName = filename;
    }

    res.set('X-Content-Type-Options', 'nosniff');
    res.download(filename, downloadName || filename, { root: UPLOAD_DIR }, (err) => {
      if (err && !res.headersSent) notFound();
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error fetching file' });
  }
});

module.exports = router;
