import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import multer from 'multer';

const AVATAR_UPLOAD_DIR = path.resolve(process.cwd(), 'public', 'uploads', 'avatars');
const AVATAR_URL_PREFIX = '/uploads/avatars/';

const MIME_TO_EXT = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
};

/**
 * Verify image signature bytes so spoofed MIME headers cannot write non-image payloads.
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @returns {boolean}
 */
function hasValidImageMagicBytes(buffer, mimetype) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
    switch (mimetype) {
        case 'image/jpeg':
        case 'image/jpg':
            return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        case 'image/png':
            return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
        case 'image/gif':
            return buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
                buffer.subarray(0, 6).toString('ascii') === 'GIF89a';
        case 'image/webp':
            return buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
                buffer.subarray(8, 12).toString('ascii') === 'WEBP';
        default:
            return false;
    }
}

const storage = multer.memoryStorage();

export const uploadAvatar = multer({
    storage,
    limits: {
        fileSize: 2 * 1024 * 1024, // 2MB max file size
    },
    fileFilter: (req, file, cb) => {
        if (Object.hasOwn(MIME_TO_EXT, file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Invalid file type. Only JPEG, PNG, WEBP, and GIF images are permitted.'), false);
        }
    },
});

/**
 * Store a validated profile avatar locally under public/uploads/avatars.
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @returns {Promise<{ secure_url: string }>}
 */
export const saveLocalAvatar = async (buffer, mimetype) => {
    const ext = MIME_TO_EXT[mimetype];
    if (!ext || !hasValidImageMagicBytes(buffer, mimetype)) {
        throw new Error('Invalid or corrupted image file.');
    }

    await fs.mkdir(AVATAR_UPLOAD_DIR, { recursive: true });
    const filename = `${crypto.randomUUID()}.${ext}`;
    const destPath = path.join(AVATAR_UPLOAD_DIR, filename);
    await fs.writeFile(destPath, buffer);

    return { secure_url: `${AVATAR_URL_PREFIX}${filename}` };
};

/**
 * Delete a previously stored local avatar file if its path matches safe UUID format.
 * Remote URLs (e.g. Google OAuth profile photos) are safely ignored.
 * @param {string} avatarUrl
 */
export const deleteLocalAvatar = async (avatarUrl) => {
    if (typeof avatarUrl !== 'string' || !avatarUrl.startsWith(AVATAR_URL_PREFIX)) return;
    const filename = path.basename(avatarUrl);
    if (!/^[a-f0-9-]+\.(jpg|png|webp|gif)$/i.test(filename)) return;

    const targetPath = path.resolve(AVATAR_UPLOAD_DIR, filename);
    if (!targetPath.startsWith(AVATAR_UPLOAD_DIR + path.sep)) return;

    try {
        await fs.unlink(targetPath);
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            console.warn('Failed to remove old local avatar:', err.message);
        }
    }
};
