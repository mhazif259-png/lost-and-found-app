'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('net');
const path = require('path');
const sharp = require('sharp');
const config = require('./config');
const db = require('./db');

const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);

async function ensureStorage() {
  await fsp.mkdir(config.storageDir, { recursive: true });
}

function dhash(buffer) {
  // 9x8 grayscale: compare each pixel with its right neighbour = 64 bits.
  return sharp(buffer)
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer()
    .then((raw) => {
      const bytes = Buffer.alloc(8);
      let bit = 0;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const left = raw[y * 9 + x];
          const right = raw[y * 9 + x + 1];
          if (left > right) bytes[bit >> 3] |= 1 << (7 - (bit & 7));
          bit++;
        }
      }
      return bytes.toString('hex');
    });
}

async function scanWithClamAv(buffer) {
  if (!config.clamav.host) return { scanned: false };
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: config.clamav.host, port: config.clamav.port });
    let response = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Malware scan timed out'));
    }, 15000);

    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        const chunk = buffer.subarray(offset, offset + chunkSize);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(chunk.length, 0);
        socket.write(size);
        socket.write(chunk);
      }
      socket.write(Buffer.from([0, 0, 0, 0]));
    });
    socket.on('data', (d) => { response += d.toString(); });
    socket.on('end', () => {
      clearTimeout(timer);
      if (/\bFOUND\b/.test(response)) return reject(new Error('This file failed the malware scan'));
      resolve({ scanned: true, response });
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error('Malware scan is unavailable: ' + err.message));
    });
  });
}

async function normalizeImage(inputBuffer) {
  const maxBytes = config.maxUploadMb * 1024 * 1024;
  if (!inputBuffer?.length) throw new Error('The image file is empty');
  if (inputBuffer.length > maxBytes) throw new Error(`Image must be smaller than ${config.maxUploadMb} MB`);

  await scanWithClamAv(inputBuffer);

  let pipeline = sharp(inputBuffer, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate();
  const meta = await pipeline.metadata();
  if (!ALLOWED_FORMATS.has(meta.format)) {
    throw new Error('Only JPEG, PNG or WebP photos are allowed');
  }

  const output = await pipeline
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, chromaSubsampling: '4:2:0' })
    .toBuffer();

  const finalMeta = await sharp(output).metadata();
  return {
    buffer: output,
    mime: 'image/jpeg',
    width: finalMeta.width,
    height: finalMeta.height,
    sha256: crypto.createHash('sha256').update(output).digest('hex'),
    phash: await dhash(output)
  };
}

function decodeDataUrl(dataUrl) {
  const value = String(dataUrl || '');
  const match = value.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw new Error('Photo must be a JPEG, PNG or WebP data URL');
  const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (buffer.length > config.maxUploadMb * 1024 * 1024) {
    throw new Error(`Image must be smaller than ${config.maxUploadMb} MB`);
  }
  return buffer;
}

async function saveImageBuffer({ buffer, itemId, uploaderId, originalName = null, isPrivate = false }) {
  await ensureStorage();
  const image = await normalizeImage(buffer);
  const key = `${crypto.randomUUID()}.jpg`;
  const fullPath = path.join(config.storageDir, key);
  await fsp.writeFile(fullPath, image.buffer, { flag: 'wx' });

  const result = await db.query(
    `INSERT INTO item_images
       (item_id, uploader_id, storage_key, original_name, mime, bytes, width, height, sha256, phash, is_private)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, width, height, phash, created_at`,
    [itemId, uploaderId, key, originalName, image.mime, image.buffer.length, image.width, image.height, image.sha256, image.phash, isPrivate]
  );

  return { ...result.rows[0], storageKey: key };
}

async function saveDataUrlImage({ dataUrl, itemId, uploaderId, isPrivate = false }) {
  return saveImageBuffer({
    buffer: decodeDataUrl(dataUrl),
    itemId,
    uploaderId,
    originalName: 'photo.jpg',
    isPrivate
  });
}

async function getImageRow(id) {
  const r = await db.query('SELECT * FROM item_images WHERE id = $1', [id]);
  return r.rows[0] || null;
}

function absolutePath(storageKey) {
  const safe = path.basename(String(storageKey || ''));
  if (!/^[0-9a-f-]{36}\.jpg$/i.test(safe)) return null;
  return path.join(config.storageDir, safe);
}

async function deleteImageRow(row) {
  if (!row) return;
  const file = absolutePath(row.storage_key);
  if (file) await fsp.unlink(file).catch(() => {});
  await db.query('DELETE FROM item_images WHERE id = $1', [row.id]);
}

async function deleteImagesForItem(itemId) {
  const rows = await db.query('SELECT * FROM item_images WHERE item_id = $1', [itemId]);
  for (const row of rows.rows) {
    const file = absolutePath(row.storage_key);
    if (file) await fsp.unlink(file).catch(() => {});
  }
  await db.query('DELETE FROM item_images WHERE item_id = $1', [itemId]);
}

/* ---------------- handover photo proof storage ---------------- */

async function saveProofImageBuffer({ buffer, handoverId, claimId, uploaderId, originalName = null }) {
  await ensureStorage();
  const image = await normalizeImage(buffer);
  const key = `${crypto.randomUUID()}.jpg`;
  const fullPath = path.join(config.storageDir, key);
  await fsp.writeFile(fullPath, image.buffer, { flag: 'wx' });

  const result = await db.query(
    `INSERT INTO handover_photo_proofs
       (handover_id, claim_id, uploader_id, storage_key, original_name, mime, bytes, width, height, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, submitted_at, width, height`,
    [handoverId, claimId, uploaderId, key, originalName, image.mime, image.buffer.length, image.width, image.height, image.sha256]
  );

  await db.query(
    `UPDATE handovers SET photo_proof_submitted_at = now() WHERE id = $1`,
    [handoverId]
  );

  return { ...result.rows[0], storageKey: key };
}

async function getProofRow(id) {
  const r = await db.query('SELECT * FROM handover_photo_proofs WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function getProofByHandover(handoverId) {
  const r = await db.query(
    'SELECT * FROM handover_photo_proofs WHERE handover_id = $1 ORDER BY submitted_at DESC LIMIT 1',
    [handoverId]
  );
  return r.rows[0] || null;
}

module.exports = {
  ensureStorage,
  normalizeImage,
  decodeDataUrl,
  saveImageBuffer,
  saveDataUrlImage,
  saveProofImageBuffer,
  getImageRow,
  getProofRow,
  getProofByHandover,
  absolutePath,
  deleteImageRow,
  deleteImagesForItem,
  dhash
};
