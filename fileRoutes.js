import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import authMiddleware from '../middleware/authMiddleware.js';
import User from '../models/User.js';
import File from '../models/File.js';
import { generateSeedBlock, recoverFromSeed } from '../algorithms/seedBlock.js';
import { splitIntoShards, generateParityShard, encodeRS, recoverRS } from '../algorithms/parity.js';

const router = express.Router();

// Ensure base upload directories exist
const TMP_DIR = path.join('uploads', 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
});

/**
 * =========================
 * UPLOAD FILE
 * POST /api/files/upload
 * =========================
 */
router.post(
  '/upload',
  authMiddleware,
  upload.single('file'),
  async (req, res) => {
    let tempFilePath;

    try {
      if (!req.user || !req.user._id) {
        return res.status(401).json({ message: 'Unauthorized' });
      }

      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }

      tempFilePath = req.file.path;

      // Read uploaded file
      const buffer = fs.readFileSync(tempFilePath);

      // Algorithms
      const seed = generateSeedBlock(buffer);

      // Storage paths
      const baseDir = path.join('uploads', Date.now().toString());
      const shardDir = path.join(baseDir, 'shards');

      fs.mkdirSync(shardDir, { recursive: true });

      // save primary and seed
      fs.writeFileSync(path.join(baseDir, 'primary'), buffer);
      fs.writeFileSync(path.join(baseDir, 'seed'), seed);

      // Try Reed-Solomon encoding (Node-only WASM). If it fails, fall back to simple XOR parity.
      let dataShards = 4;
      let parityShards = 1;
      let shardSize = null;
      let fileSize = buffer.length;

      try {
        const rs = await encodeRS(buffer, 4, 2);
        const total = rs.shards.length;
        dataShards = rs.dataShards;
        parityShards = rs.parityShards;
        shardSize = rs.shardSize;

        // write shards as shard_0.bin .. shard_{n-1}.bin
        rs.shards.forEach((s, i) => {
          fs.writeFileSync(path.join(shardDir, `shard_${i}.bin`), s);
        });
      } catch (e) {
        // Fallback: keep existing simple shard + parity naming for compatibility
        console.warn('RS encode failed, falling back to XOR parity:', e && e.message ? e.message : e);
        const shards = splitIntoShards(buffer);
        const parity = generateParityShard(shards);

        shardSize = shards[0].length;
        parityShards = 1;
        dataShards = shards.length;

        shards.forEach((s, i) => {
          fs.writeFileSync(path.join(shardDir, `shard_${i}`), s);
        });
        fs.writeFileSync(path.join(shardDir, 'parity'), parity);
      }

      // Save metadata to MongoDB
      const savedFile = await File.create({
        userId: req.user._id,
        filename: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        mimeType: req.file.mimetype,
        status: 'ACTIVE',
        primaryPath: path.join(baseDir, 'primary'),
        seedPath: path.join(baseDir, 'seed'),
        shardPath: shardDir,
        dataShards,
        parityShards,
        shardSize,
        fileSize,
      });
      console.log('FILE UPLOADED:', savedFile._id);

      // DB verification: fetch the saved doc and print counts & connection info
      try {
        const found = await File.findById(savedFile._id);
        console.log('DB VERIFY: found saved file:', !!found, found ? found._id : null);
        const count = await File.countDocuments({ userId: req.user._id });
        console.log(`DB VERIFY: files for user ${req.user._id}: ${count}`);
        console.log('MONGO INFO:', {
          host: mongoose.connection.host,
          port: mongoose.connection.port,
          name: mongoose.connection.name,
          readyState: mongoose.connection.readyState,
        });
      } catch (dbErr) {
        console.error('DB VERIFY ERROR:', dbErr.stack || dbErr);
      }

      return res.status(201).json(savedFile);
    } catch (error) {
      console.error('UPLOAD ERROR:', error.stack || error);
      return res.status(500).json({ message: error.message || 'File upload failed' });
    } finally {
      // Always cleanup temp file
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    }
  }
);

/**
 * =========================
 * GET FILES
 * GET /api/files?status=ACTIVE|TRASH
 * =========================
 */
router.get('/', authMiddleware, async (req, res) => {
  try {
    const query = { userId: req.user._id };

    if (req.query.status && ['ACTIVE', 'TRASH'].includes(req.query.status)) {
      query.status = req.query.status;
    }

    const files = await File.find(query).sort({ createdAt: -1 });
    res.json(files);
  } catch (error) {
    console.error('GET FILES ERROR:', error.stack || error);
    res.status(500).json({ message: error.message || 'Failed to fetch files' });
  }
});

/**
 * =========================
 * MOVE TO TRASH
 * =========================
 */
router.post('/:id/trash', authMiddleware, async (req, res) => {
  try {
    const file = await File.findOne({
      _id: req.params.id,
      userId: req.user._id,
    });

    if (!file) {
      return res.status(404).json({ message: 'File not found' });
    }

    file.status = 'TRASH';
    file.deletedAt = new Date();
    await file.save();

    res.json(file);
  } catch (error) {
    console.error('TRASH ERROR:', error.stack || error);
    res.status(500).json({ message: error.message || 'Failed to move file to trash' });
  }
});

/**
 * =========================
 * RESTORE FILE
 * =========================
 */
router.post('/:id/restore', authMiddleware, async (req, res) => {
  try {
    const file = await File.findOne({
      _id: req.params.id,
      userId: req.user._id,
    });

    if (!file) {
      return res.status(404).json({ message: 'File not found' });
    }

    // If primary copy exists, simply restore metadata
    if (file.primaryPath && fs.existsSync(file.primaryPath)) {
      file.status = 'ACTIVE';
      file.deletedAt = null;
      await file.save();
      return res.json(file);
    }

    // Try Seed Block recovery
    if (file.seedPath && fs.existsSync(file.seedPath)) {
      try {
        const seedBuf = fs.readFileSync(file.seedPath);
        const original = recoverFromSeed(seedBuf);
        fs.writeFileSync(file.primaryPath, original);

        file.status = 'ACTIVE';
        file.deletedAt = null;
        await file.save();
        return res.json(file);
      } catch (seedErr) {
        console.error('SEED RECOVERY ERROR:', seedErr.stack || seedErr);
        // fallthrough to RS
      }
    }

    // Try Reed-Solomon recovery
    if (file.shardPath && file.shardSize && file.fileSize) {
      try {
        const recovered = await recoverRS(file.shardPath, file.shardSize, file.fileSize, file.dataShards || 4, file.parityShards || 1);
        fs.writeFileSync(file.primaryPath, recovered);

        file.status = 'ACTIVE';
        file.deletedAt = null;
        await file.save();
        return res.json(file);
      } catch (rsErr) {
        console.error('RS RECOVERY ERROR:', rsErr.stack || rsErr);
        return res.status(500).json({ message: 'Recovery failed' });
      }
    }

    return res.status(500).json({ message: 'No recovery data available' });
  } catch (error) {
    console.error('RESTORE ERROR:', error.stack || error);
    res.status(500).json({ message: error.message || 'Failed to restore file' });
  }
});

/**
 * =========================
 * DELETE PERMANENTLY
 * =========================
 */
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    console.log('DELETE REQUEST:', { fileId: req.params.id, userId: req.user && req.user._id });

    const file = await File.findOneAndDelete({
      _id: req.params.id,
      userId: req.user._id,
    });

    if (!file) {
      console.warn('DELETE: file not found or not owned by user', { fileId: req.params.id, userId: req.user._id });
      return res.status(404).json({ message: 'File not found' });
    }

    // Attempt to remove file artifacts from disk (best-effort)
    try {
      if (file.primaryPath && fs.existsSync(file.primaryPath)) {
        fs.unlinkSync(file.primaryPath);
      }
      if (file.seedPath && fs.existsSync(file.seedPath)) {
        fs.unlinkSync(file.seedPath);
      }
      if (file.shardPath && fs.existsSync(file.shardPath)) {
        // remove shard dir recursively
        fs.rmSync(file.shardPath, { recursive: true, force: true });
      }
      // Also attempt to remove parent dir if empty
      const baseDir = path.dirname(file.primaryPath || '');
      if (baseDir && fs.existsSync(baseDir)) {
        try {
          const entries = fs.readdirSync(baseDir);
          if (entries.length === 0) fs.rmdirSync(baseDir);
        } catch (e) {
          // ignore
        }
      }
      console.log('DELETE: removed files from disk for', file._id);
    } catch (fsErr) {
      console.error('DELETE: failed to clean disk files', fsErr.stack || fsErr);
    }

    res.sendStatus(204);
  } catch (error) {
    console.error('DELETE ERROR:', error.stack || error);
    res.status(500).json({ message: error.message || 'Failed to delete file' });
  }
});


// -------------------------
// DOWNLOAD
// GET /api/files/:id/download?token=<jwt>
// -------------------------
router.get('/:id/download', async (req, res) => {
  try {
    const token = req.query.token || (req.headers.authorization && req.headers.authorization.split(' ')[1]);
    if (!token) return res.status(401).json({ message: 'Not authorized' });

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    const user = await User.findById(decoded.id).select('-password');
    if (!user) return res.status(401).json({ message: 'Not authorized' });

    const file = await File.findOne({ _id: req.params.id, userId: user._id });
    if (!file) return res.status(404).json({ message: 'File not found' });

    // Ensure primary exists or attempt recovery
    if (file.primaryPath && fs.existsSync(file.primaryPath)) {
      const stat = fs.statSync(file.primaryPath);
      res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `attachment; filename="${file.originalName || 'file'}"`);
      return fs.createReadStream(file.primaryPath).pipe(res);
    }

    // Try seed recovery
    if (file.seedPath && fs.existsSync(file.seedPath)) {
      try {
        const seedBuf = fs.readFileSync(file.seedPath);
        const original = recoverFromSeed(seedBuf);
        fs.writeFileSync(file.primaryPath, original);
        const stat = fs.statSync(file.primaryPath);
        res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Content-Disposition', `attachment; filename="${file.originalName || 'file'}"`);
        return fs.createReadStream(file.primaryPath).pipe(res);
      } catch (seedErr) {
        console.error('SEED RECOVERY ERROR (download):', seedErr.stack || seedErr);
      }
    }

    // Try RS recovery
    if (file.shardPath && file.shardSize && file.fileSize) {
      try {
        const recovered = await recoverRS(file.shardPath, file.shardSize, file.fileSize, file.dataShards || 4, file.parityShards || 1);
        fs.writeFileSync(file.primaryPath, recovered);
        const stat = fs.statSync(file.primaryPath);
        res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Content-Disposition', `attachment; filename="${file.originalName || 'file'}"`);
        return fs.createReadStream(file.primaryPath).pipe(res);
      } catch (rsErr) {
        console.error('RS RECOVERY ERROR (download):', rsErr.stack || rsErr);
        return res.status(500).json({ message: 'Recovery failed' });
      }
    }

    return res.status(404).json({ message: 'Primary file not found and no recovery data' });
  } catch (error) {
    console.error('DOWNLOAD ERROR:', error.stack || error);
    return res.status(500).json({ message: error.message || 'Download failed' });
  }
});

export default router;
