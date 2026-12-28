const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const tenantCtx = require('./tenantCtx');

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
const MAX_MB = 10;

const startsWith = (hex) => (b) => b.subarray(0, hex.length / 2).toString('hex') === hex;
const isOle = startsWith('d0cf11e0a1b11ae1'); // old Office files
const isZip = startsWith('504b0304'); // new Office files
const isJpeg = startsWith('ffd8ff');

// Allowed extensions, each with a check of the file's first bytes, so that a
// renamed file (page.html -> page.pdf) is refused.
const IMAGES = {
  '.png': startsWith('89504e470d0a1a0a'),
  '.jpg': isJpeg,
  '.jpeg': isJpeg,
  '.jfif': isJpeg,
  '.gif': startsWith('47494638'),
  '.webp': (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
const DOCUMENTS = {
  '.pdf': (b) => b.toString('latin1').includes('%PDF-'),
  '.doc': (b) => isOle(b) || b.toString('latin1', 0, 5) === '{\\rtf',
  '.docx': isZip,
};
const REPORTS = { ...DOCUMENTS, '.xls': isOle, '.xlsx': isZip, ...IMAGES };

const extOf = (name) => path.extname(name).toLowerCase();

async function readStart(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// prefix: 'avatar', 'thumb' and 'gal' files are public; anything else is private
// (see PUBLIC_FILE below and routes/files.js).
function makeUpload({ prefix, types }) {
  const typeMessage = `Only these file types are allowed: ${Object.keys(types).join(', ')}`;
  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (req, file, cb) =>
        cb(null, `${Date.now()}-${prefix}-${crypto.randomBytes(12).toString('hex')}${extOf(file.originalname)}`),
    }),
    limits: { fileSize: MAX_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (Object.hasOwn(types, extOf(file.originalname))) return cb(null, true);
      cb(Object.assign(new Error(typeMessage), { badType: true }));
    },
  });

  const wrap = (parse) => [
    (req, res, next) =>
      parse(req, res, (err) => {
        if (!err) return next();
        if (err.badType) return res.status(400).json({ message: err.message });
        if (err instanceof multer.MulterError) {
          const message = err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${MAX_MB} MB or smaller` : 'Invalid file upload';
          return res.status(400).json({ message });
        }
        next(err);
      }),
    async (req, res, next) => {
      try {
        const files = req.files || (req.file ? [req.file] : []);
        for (const f of files) {
          if (!types[extOf(f.originalname)](await readStart(f.path))) {
            await Promise.all(files.map((x) => fs.promises.unlink(x.path).catch(() => {})));
            return res.status(400).json({ message: `"${f.originalname}" is not a valid ${extOf(f.originalname)} file` });
          }
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    tenantCtx,
  ];

  return {
    single: (field) => wrap(upload.single(field)),
    array: (field, max) => wrap(upload.array(field, max)),
  };
}

// Only raster images saved as profile photos, thumbnails or gallery photos are public.
const PUBLIC_FILE = /^\d+-(avatar|thumb|gal)-[^/\\]*\.(png|jpe?g|jfif|gif|webp|avif|bmp)$/i;

module.exports = { makeUpload, IMAGES, DOCUMENTS, REPORTS, UPLOAD_DIR, PUBLIC_FILE };
