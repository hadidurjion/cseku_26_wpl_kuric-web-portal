// Creates the Super Admin, or sets a new password if the account already exists.
// Run from the server folder:  node scripts/createSuperAdmin.js
// The password is typed in the terminal and is never saved in the code.
require('dotenv').config({ quiet: true });
require('../plugins/tenant');
const readline = require('readline');
const { Writable } = require('stream');
const m = require('mongoose');
const bcrypt = require('bcryptjs');
const Institution = require('../models/Institution');
const User = require('../models/User');

const email = (process.argv[2] || 'superadmin@kuric.app').toLowerCase();
const MIN = 10;

async function askPassword() {
  const hidden = new Writable({ write: (chunk, enc, cb) => cb() });
  const rl = readline.createInterface({ input: process.stdin, output: hidden, terminal: Boolean(process.stdin.isTTY) });
  rl.on('SIGINT', () => process.exit(1));
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (label) => {
    process.stdout.write(label);
    const { value } = await lines.next();
    process.stdout.write('\n');
    return value || '';
  };
  try {
    const first = await ask(`New password for ${email} (at least ${MIN} characters, typing stays hidden): `);
    if (first.length < MIN) throw new Error(`Password must be at least ${MIN} characters. Nothing was changed.`);
    if ((await ask('Type it again: ')) !== first) throw new Error('The two passwords do not match. Nothing was changed.');
    return first;
  } finally {
    rl.close();
  }
}

(async () => {
  const password = await bcrypt.hash(await askPassword(), 10);
  await m.connect(process.env.MONGO_URI);
  const ku = await Institution.findOne({ slug: 'ku' });
  if (!ku) throw new Error('Institution "ku" not found');

  const user = await User.findOne({ email, institutionId: ku._id });
  if (user && user.role !== 'superadmin') throw new Error(`${email} exists but is not a Super Admin. Nothing was changed.`);
  if (user) {
    await User.updateOne({ _id: user._id }, { $set: { password }, $inc: { tokenVersion: 1 } });
    console.log('Super Admin password changed. Old sessions are logged out.');
  } else {
    await User.create({ name: 'Super Admin', email, role: 'superadmin', institutionId: ku._id, password });
    console.log('Super Admin created:', email);
  }
})()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => m.disconnect());
