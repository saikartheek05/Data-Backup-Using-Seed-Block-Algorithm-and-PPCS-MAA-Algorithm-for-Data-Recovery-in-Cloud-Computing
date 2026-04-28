import fs from 'fs';
import path from 'path';
import ReedSolomonErasure from '@subspace/reed-solomon-erasure.wasm';

// Backwards-compatible simple XOR-based helpers (kept for demos)
export const splitIntoShards = (buffer, dataShards = 4) => {
  const shardSize = Math.ceil(buffer.length / dataShards);
  const shards = [];

  for (let i = 0; i < dataShards; i++) {
    const start = i * shardSize;
    const shard = Buffer.alloc(shardSize);
    buffer.copy(shard, 0, start, start + shardSize);
    shards.push(shard);
  }
  return shards;
};

export const generateParityShard = (shards) => {
  const size = shards[0].length;
  const parity = Buffer.alloc(size);

  for (let i = 0; i < size; i++) {
    let v = 0;
    for (let s of shards) v ^= s[i];
    parity[i] = v;
  }
  return parity;
};

// ==============================
// Reed-Solomon (WASM)
// ==============================
let _rsInstance = null;

async function getRS() {
  if (_rsInstance) return _rsInstance;
  try {
    _rsInstance = await ReedSolomonErasure.create();
    return _rsInstance;
  } catch (error) {
    console.error('RS LOAD ERROR:', error.stack || error);
    throw error;
  }
}

/**
 * Encode a buffer into data + parity shards
 * Returns: { shards: Buffer[], shardSize, dataShards, parityShards, fileSize }
 */
export async function encodeRS(fileBuffer, dataShards = 4, parityShards = 2) {
  const rs = await getRS();
  const shardSize = Math.ceil(fileBuffer.length / dataShards);
  const paddedSize = shardSize * dataShards;
  const padded = Buffer.alloc(paddedSize);
  fileBuffer.copy(padded);

  // Create array for all shards (data + parity)
  const shards = [];
  const total = dataShards + parityShards;
  
  // Initialize with data shards
  for (let i = 0; i < dataShards; i++) {
    shards.push(Buffer.from(padded.slice(i * shardSize, (i + 1) * shardSize)));
  }
  
  // Initialize empty parity shards
  for (let i = 0; i < parityShards; i++) {
    shards.push(Buffer.alloc(shardSize));
  }

  // Use RS to encode (this will fill parity shards)
  rs.encode(shards, dataShards, parityShards);

  return {
    shards,
    shardSize,
    dataShards,
    parityShards,
    fileSize: fileBuffer.length,
  };
}

/**
 * Recover file from shard files on disk.
 * Reads shard_{i}.bin or shard_{i} (compat) from shardsDir.
 * Returns a Buffer trimmed to fileSize.
 */
export async function recoverRS(shardsDir, shardSize, fileSize, dataShards = 4, parityShards = 2) {
  const rs = await getRS();
  const total = dataShards + parityShards;
  const shards = new Array(total).fill(null);
  const present = new Array(total).fill(false);

  for (let i = 0; i < total; i++) {
    const candidates = [
      path.join(shardsDir, `shard_${i}.bin`),
      path.join(shardsDir, `shard_${i}`),
    ];

    for (const p of candidates) {
      if (fs.existsSync(p)) {
        shards[i] = Buffer.from(fs.readFileSync(p));
        present[i] = true;
        break;
      }
    }
  }

  // Reconstruct using WASM
  rs.reconstruct(shards, dataShards, parityShards, present);

  // Reassemble file from data shards
  const result = Buffer.alloc(fileSize);
  let pos = 0;
  for (let i = 0; i < dataShards && pos < fileSize; i++) {
    if (shards[i]) {
      const toCopy = Math.min(shardSize, fileSize - pos);
      shards[i].copy(result, pos, 0, toCopy);
      pos += toCopy;
    }
  }

  return result;
}

