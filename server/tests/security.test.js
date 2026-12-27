const fs = require('fs');
const path = require('path');
const request = require('supertest');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../services/mailer', () => ({
  isConfigured: jest.fn(() => true),
  sendPasswordReset: jest.fn(async () => {}),
}));
const mailer = require('../services/mailer');

const app = require('../server');
const Institution = require('../models/Institution');
const User = require('../models/User');
const Proposal = require('../models/Proposal');
const FundedProject = require('../models/FundedProject');
const Content = require('../models/Content');
const { seedKU } = require('./helpers/seed');

const PW = 'pass1234';
const UPLOADS = path.join(__dirname, '..', 'uploads');
const PDF = Buffer.from('%PDF-1.4\n%test\n');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

let mongoServer, ku, du, users, tokens, hash;
let filesAtStart;

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const makeUser = (inst, email, role) =>
  User.create({ name: email, email, role, institutionId: inst._id, password: hash });
const login = (slug, email, password = PW) =>
  request(app).post('/api/auth/login').send({ email, password, institution: slug });
const flush = () => new Promise((r) => setTimeout(r, 100));
const uploadsNow = () => new Set(fs.readdirSync(UPLOADS));

beforeAll(async () => {
  filesAtStart = uploadsNow();
  hash = await bcrypt.hash(PW, 4);
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await User.init();
  ku = await seedKU();
  du = await Institution.create({ name: 'Dhaka University RIC', shortName: 'DU', slug: 'du', status: 'Active' });
}, 60000);

beforeEach(async () => {
  mailer.sendPasswordReset.mockClear();
  await Promise.all([User, Proposal, FundedProject, Content].map((M) => M.deleteMany({})));
  users = {
    officer: await makeUser(ku, 'officer@ku.test', 'officer'),
    officer2: await makeUser(ku, 'officer2@ku.test', 'officer'),
    super: await makeUser(ku, 'super@ku.test', 'superadmin'),
    researcher: await makeUser(ku, 'res@ku.test', 'researcher'),
    other: await makeUser(ku, 'other@ku.test', 'researcher'),
    reviewer: await makeUser(ku, 'rev@ku.test', 'reviewer'),
    duOfficer: await makeUser(du, 'officer@du.test', 'officer'),
  };
  tokens = {};
  for (const [k, u] of Object.entries(users)) {
    tokens[k] = (await login(k === 'duOfficer' ? 'du' : 'ku', u.email)).body.token;
  }
});

afterAll(async () => {
  // Remove only the files these tests created
  for (const f of uploadsNow()) if (!filesAtStart.has(f)) fs.unlinkSync(path.join(UPLOADS, f));
  await mongoose.disconnect();
  await mongoServer.stop();
});

describe('Password reset', () => {
  const forgot = (email, slug = 'ku') =>
    request(app).post('/api/auth/forgot-password').set('x-institution', slug).send({ email });
  const reset = (token, newPassword) =>
    request(app).post('/api/auth/reset-password').send({ token, newPassword });
  const mailedToken = () => new URL(mailer.sendPasswordReset.mock.calls[0][1]).searchParams.get('token');

  test('never returns the token, and answers the same for unknown emails', async () => {
    const known = await forgot('res@ku.test');
    const unknown = await forgot('nobody@ku.test');
    expect(known.statusCode).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(known.body.resetToken).toBeUndefined();
    await flush(); // the email goes out after the response
  });

  test('the mailed link works once, and logs out old sessions', async () => {
    await forgot('RES@ku.test');
    await flush();
    expect(mailer.sendPasswordReset).toHaveBeenCalledTimes(1);
    expect(mailer.sendPasswordReset.mock.calls[0][0]).toBe('res@ku.test');
    const token = mailedToken();

    const stored = await User.findById(users.researcher._id).select('+resetTokenHash').lean();
    expect(JSON.stringify(stored)).not.toContain(token);

    expect((await reset(token, 'short')).statusCode).toBe(400);
    expect((await reset(token, 'brandnew123')).statusCode).toBe(200);
    expect((await reset(token, 'again12345')).statusCode).toBe(400);
    expect((await login('ku', 'res@ku.test', 'brandnew123')).statusCode).toBe(200);
    expect((await request(app).get('/api/auth/me').set(bearer(tokens.researcher))).statusCode).toBe(401);
  });

  test('works for a user of another institution', async () => {
    await forgot('officer@du.test', 'du');
    await flush();
    expect((await reset(mailedToken(), 'brandnew123')).statusCode).toBe(200);
    expect((await login('du', 'officer@du.test', 'brandnew123')).statusCode).toBe(200);
  });

  test('an expired link is refused', async () => {
    await forgot('res@ku.test');
    await flush();
    await User.updateOne({ _id: users.researcher._id }, { resetTokenExpires: new Date(Date.now() - 1000) });
    expect((await reset(mailedToken(), 'brandnew123')).statusCode).toBe(400);
  });

  test('query objects instead of text are refused', async () => {
    const f = await request(app).post('/api/auth/forgot-password').send({ email: { $ne: null } });
    const l = await request(app).post('/api/auth/login').send({ email: { $ne: null }, password: PW });
    const r = await reset({ $ne: null }, 'brandnew123');
    expect([f.statusCode, l.statusCode, r.statusCode]).toEqual([400, 400, 400]);
  });
});

describe('Accounts', () => {
  test('a disabled user cannot log in and loses the current session', async () => {
    const setActive = (active) => request(app)
      .patch(`/api/reviews/users/${users.researcher._id}/status`).set(bearer(tokens.officer)).send({ active });
    expect((await setActive(false)).statusCode).toBe(200);
    expect((await login('ku', 'res@ku.test')).statusCode).toBe(403);
    expect((await login('ku', 'res@ku.test', 'wrong')).statusCode).toBe(400);
    expect((await request(app).get('/api/auth/me').set(bearer(tokens.researcher))).statusCode).toBe(401);
    await setActive(true);
    expect((await login('ku', 'res@ku.test')).statusCode).toBe(200);
  });

  test('repeated wrong passwords are blocked for that account only', async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await login('ku', 'lockme@ku.test', 'wrong')).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 400)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await login('ku', 'res@ku.test')).statusCode).toBe(200);
  });

  test('accounts saved without an active field still work', async () => {
    await User.collection.updateOne({ _id: users.researcher._id }, { $unset: { active: '' } });
    expect((await login('ku', 'res@ku.test')).statusCode).toBe(200);
    expect((await request(app).get('/api/auth/me').set(bearer(tokens.researcher))).statusCode).toBe(200);
  });

  test('an officer cannot change or see the Super Admin', async () => {
    const id = users.super._id;
    const patch = (url, body) => request(app).patch(url).set(bearer(tokens.officer)).send(body);
    const codes = [
      (await patch(`/api/reviews/users/${id}/reset-password`, { newPassword: 'hacked123' })).statusCode,
      (await patch(`/api/reviews/users/${id}/role`, { role: 'researcher' })).statusCode,
      (await patch(`/api/officer/users/${id}/role`, { role: 'researcher' })).statusCode,
      (await patch(`/api/reviews/users/${id}/status`, { active: false })).statusCode,
    ];
    expect(codes).toEqual([404, 404, 404, 404]);
    expect((await login('ku', 'super@ku.test')).body.user.role).toBe('superadmin');
    for (const url of ['/api/reviews/users', '/api/officer/users']) {
      expect(JSON.stringify((await request(app).get(url).set(bearer(tokens.officer))).body)).not.toContain('super@ku.test');
    }
  });

  test('an officer cannot reset a user of another institution', async () => {
    const res = await request(app)
      .patch(`/api/reviews/users/${users.duOfficer._id}/reset-password`).set(bearer(tokens.officer)).send({ newPassword: 'hacked123' });
    expect(res.statusCode).toBe(404);
  });

  test('an officer can still reset a normal user, and cannot disable themself', async () => {
    const ok = await request(app)
      .patch(`/api/reviews/users/${users.researcher._id}/reset-password`).set(bearer(tokens.officer)).send({ newPassword: 'fresh12345' });
    expect(ok.statusCode).toBe(200);
    expect((await login('ku', 'res@ku.test', 'fresh12345')).statusCode).toBe(200);
    const self = await request(app)
      .patch(`/api/reviews/users/${users.officer._id}/status`).set(bearer(tokens.officer)).send({ active: false });
    expect(self.statusCode).toBe(400);
  });

  test('user lists never contain password or reset data', async () => {
    await User.collection.updateOne({ _id: users.reviewer._id }, { $set: { resetTokenHash: 'SECRETHASH', resetTokenExpires: new Date() } });
    for (const [url, t] of [['/api/reviews/users', 'officer'], ['/api/officer/users', 'officer'], ['/api/reviews/reviewers', 'officer'], ['/api/auth/me', 'reviewer']]) {
      const body = JSON.stringify((await request(app).get(url).set(bearer(tokens[t]))).body);
      expect(body).toContain('rev@ku.test');
      expect(body).not.toContain('SECRETHASH');
      expect(body).not.toContain(hash);
    }
  });

  test('a removed officer role takes effect on the current session', async () => {
    await request(app).patch(`/api/reviews/users/${users.officer2._id}/role`).set(bearer(tokens.officer)).send({ role: 'researcher' });
    expect((await request(app).get('/api/reviews/users').set(bearer(tokens.officer2))).statusCode).toBe(403);
  });
});

describe('Files', () => {
  const submit = (name, buf, type = 'application/pdf') =>
    request(app).post('/api/proposals').set(bearer(tokens.researcher))
      .field('title', 'T').field('abstract', 'A').field('objectives', 'O').field('isDraft', 'false')
      .attach('attachments', buf, { filename: name, contentType: type });
  const get = (name, t) => {
    const r = request(app).get(`/api/files/${encodeURIComponent(name)}`);
    return t ? r.set(bearer(t)) : r;
  };
  const pub = (name) => request(app).get(`/uploads/${encodeURIComponent(name)}`);
  const newProposal = (extra) => Proposal.create({
    title: 't', abstract: 'a', objectives: 'o', researcher: users.researcher._id, institutionId: ku._id, ...extra,
  });

  test('a proposal file opens only for its owner, its reviewer and officers of that institution', async () => {
    const res = await submit('My plan.pdf', PDF);
    expect(res.statusCode).toBe(201);
    const { attachments, _id } = res.body.proposal;
    expect(attachments[0].originalName).toBe('My plan.pdf');
    const f = attachments[0].filename;

    expect((await get(f)).statusCode).toBe(401);
    expect((await pub(f)).statusCode).toBe(404);
    expect((await get(f, tokens.other)).statusCode).toBe(404);
    expect((await get(f, tokens.reviewer)).statusCode).toBe(404);
    expect((await get(f, tokens.duOfficer)).statusCode).toBe(404);

    const own = await get(f, tokens.researcher);
    expect(own.statusCode).toBe(200);
    expect(own.headers['content-disposition']).toContain('My plan.pdf');
    expect((await get(f, tokens.officer)).statusCode).toBe(200);
    await Proposal.updateOne({ _id }, { reviewer: users.reviewer._id });
    expect((await get(f, tokens.reviewer)).statusCode).toBe(200);
  });

  test('files uploaded before this change still open, but only with permission', async () => {
    const old = '1700000000000-Lecture 1.pdf';
    fs.writeFileSync(path.join(UPLOADS, old), PDF);
    await newProposal({ attachments: [{ filename: old, originalName: 'Lecture 1.pdf' }] });
    expect((await get(old, tokens.researcher)).statusCode).toBe(200);
    expect((await get(old, tokens.other)).statusCode).toBe(404);
    expect((await pub(old)).statusCode).toBe(404);
  });

  test('path traversal is refused, even with a token', async () => {
    for (const p of ['../server.js', '..\\server.js', '../package.json', '../../client/package.json']) {
      expect((await get(p)).statusCode).toBe(401);
      expect((await get(p, tokens.officer)).statusCode).toBe(404);
    }
    // even if such a name were stored in the database
    await newProposal({ attachments: [{ filename: '../server.js', originalName: 'x' }] });
    expect((await get('../server.js', tokens.researcher)).statusCode).toBe(404);
  });

  test('wrong types, disguised files and oversized files are refused and not kept', async () => {
    const before = uploadsNow();
    expect((await submit('virus.exe', Buffer.from('MZ'), 'application/x-msdownload')).statusCode).toBe(400);
    expect((await submit('page.html', Buffer.from('<script>'), 'text/html')).statusCode).toBe(400);
    expect((await submit('fake.pdf', Buffer.from('<html>hi</html>'))).statusCode).toBe(400);
    const big = await submit('big.pdf', Buffer.concat([PDF, Buffer.alloc(11 * 1024 * 1024)]));
    expect(big.statusCode).toBe(400);
    expect(big.body.message).toMatch(/10 MB/);
    await flush();
    expect([...uploadsNow()].filter((f) => !before.has(f))).toEqual([]);
    expect(await Proposal.countDocuments()).toBe(0);
  });

  test('avatars and gallery images must be real images, and stay public', async () => {
    const avatar = (buf, filename, contentType) =>
      request(app).post('/api/auth/me/avatar').set(bearer(tokens.researcher)).attach('avatar', buf, { filename, contentType });
    expect((await avatar(Buffer.from('<svg onload="x"/>'), 'a.svg', 'image/svg+xml')).statusCode).toBe(400);
    expect((await avatar(Buffer.from('<html>'), 'a.png', 'image/png')).statusCode).toBe(400);
    const ok = await avatar(PNG, 'me photo.png', 'image/png');
    expect(ok.statusCode).toBe(200);
    const img = await pub(ok.body.user.avatar);
    expect(img.statusCode).toBe(200);
    expect(img.headers['x-content-type-options']).toBe('nosniff');

    const gal = await request(app).post('/api/gallery').set(bearer(tokens.officer)).attach('images', PNG, { filename: 'g.png', contentType: 'image/png' });
    expect(gal.statusCode).toBe(201);
    expect((await pub(gal.body.images[0].image)).statusCode).toBe(200);
  });

  test('image names already in the database stay public', async () => {
    const old = '1700000000001-avatar-WhatsApp Image 2026-07-22 at 11.00.29 PM.jpeg';
    fs.writeFileSync(path.join(UPLOADS, old), Buffer.from('ffd8ffe0', 'hex'));
    expect((await pub(old)).statusCode).toBe(200);
  });

  test('a funding report opens only for its owner and the officers', async () => {
    const p = await newProposal({ status: 'Accepted' });
    const fp = await FundedProject.create({
      proposal: p._id, researcher: users.researcher._id, fundingNumber: 'F1', totalAmount: 100, institutionId: ku._id,
      installments: [{ label: 'one', percent: 100 }],
    });
    const rep = await request(app).post(`/api/funding/${fp._id}/installments/${fp.installments[0]._id}/report`)
      .set(bearer(tokens.researcher)).field('reportText', 'done').attach('reportFile', PDF, { filename: 'r.pdf', contentType: 'application/pdf' });
    expect(rep.statusCode).toBe(200);
    const f = rep.body.project.installments[0].reportFile;
    expect((await get(f, tokens.researcher)).statusCode).toBe(200);
    expect((await get(f, tokens.officer)).statusCode).toBe(200);
    expect((await get(f, tokens.other)).statusCode).toBe(404);
    expect((await get(f, tokens.duOfficer)).statusCode).toBe(404);
  });
});

describe('Institution isolation of content', () => {
  const news = (extra) => ({ type: 'news', title: 'KU news', ...extra });

  test('create ignores institutionId and image names from the request', async () => {
    const res = await request(app).post('/api/content').set(bearer(tokens.officer)).send(news({ institutionId: String(du._id), image: '../server.js' }));
    expect(res.statusCode).toBe(201);
    expect(String(res.body.item.institutionId)).toBe(String(ku._id));
    expect(res.body.item.image).toBe('');
  });

  test('update cannot move content or edit another institution', async () => {
    const mine = (await request(app).post('/api/content').set(bearer(tokens.officer)).send(news())).body.item;
    for (const body of [{ title: 'x', institutionId: String(du._id) }, { title: 'x', $set: { institutionId: String(du._id) } }]) {
      await request(app).put(`/api/content/${mine._id}`).set(bearer(tokens.officer)).send(body);
      const now = await Content.findById(mine._id);
      expect(String(now.institutionId)).toBe(String(ku._id));
      expect(now.title).toBe('x');
    }
    const cross = await request(app).put(`/api/content/${mine._id}`).set(bearer(tokens.duOfficer)).send({ title: 'DU was here' });
    expect(cross.statusCode).toBe(404);
    expect((await request(app).delete(`/api/content/${mine._id}`).set(bearer(tokens.duOfficer))).statusCode).toBe(404);
  });
});
