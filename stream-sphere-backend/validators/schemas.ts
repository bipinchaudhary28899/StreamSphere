import { z } from 'zod';

// ── Reusable primitives ───────────────────────────────────────────────────────

/** Matches a 24-char hex MongoDB ObjectId */
const mongoId = z
  .string({ error: 'ID is required' })
  .regex(/^[a-f\d]{24}$/i, 'Invalid ID format');

/** Non-empty trimmed string with a max length */
const nonEmptyString = (label: string, max = 255) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(1, `${label} cannot be empty`)
    .max(max, `${label} cannot exceed ${max} characters`);

// ── Auth ──────────────────────────────────────────────────────────────────────

/**
 * POST /api/google-login
 * Body: { token }
 */
export const googleLoginSchema = z.object({
  body: z.object({
    token: z.string({ error: 'Google credential token is required' })
            .min(1, 'Token cannot be empty'),
  }),
});

// ── Upload ────────────────────────────────────────────────────────────────────

/**
 * POST /api/upload-url
 * Body: { filename, filetype }
 */
export const uploadUrlSchema = z.object({
  body: z.object({
    filename: nonEmptyString('Filename', 255),
    filetype: z
      .string({ error: 'File type is required' })
      .regex(/^video\//i, 'Only video file types are allowed (e.g. video/mp4)'),
  }),
});

// ── Multipart upload ──────────────────────────────────────────────────────────

const s3Key = z
  .string({ error: 'key is required' })
  .min(1)
  .max(1024);

const uploadId = z
  .string({ error: 'uploadId is required' })
  .min(1)
  .max(512);

/**
 * POST /api/upload/multipart/start
 * Body: { filename, filetype }
 */
export const startMultipartSchema = z.object({
  body: z.object({
    filename: nonEmptyString('Filename', 255),
    filetype: z
      .string({ error: 'File type is required' })
      .regex(/^video\//i, 'Only video file types are allowed (e.g. video/mp4)'),
  }),
});

/**
 * POST /api/upload/multipart/part-urls
 * Body: { key, uploadId, partCount }
 */
export const partUrlsSchema = z.object({
  body: z.object({
    key:       s3Key,
    uploadId,
    partCount: z
      .number({ error: 'partCount must be a number' })
      .int()
      .min(1, 'partCount must be ≥ 1')
      .max(10_000, 'S3 supports a maximum of 10 000 parts'),
  }),
});

/**
 * POST /api/upload/multipart/complete
 * Body: { key, uploadId }
 */
export const completeMultipartSchema = z.object({
  body: z.object({ key: s3Key, uploadId }),
});

/**
 * POST /api/upload/multipart/abort
 * Body: { key, uploadId }
 */
export const abortMultipartSchema = z.object({
  body: z.object({ key: s3Key, uploadId }),
});

/**
 * POST /api/save-video
 * Body: { title, description?, S3_url, user_id, userName }
 */
export const saveVideoSchema = z.object({
  body: z.object({
    title:              nonEmptyString('Title', 200),
    description:        z.string().trim().max(2000, 'Description cannot exceed 2000 characters').optional(),
    S3_url:             z.string({ error: 'S3 URL is required' }).url('S3_url must be a valid URL'),
    user_id:            nonEmptyString('User ID', 100),
    userName:           nonEmptyString('User name', 100),
    user_profile_image: z.string().url().nullable().optional(),
    // Upload pipeline timing fields — captured by the frontend
    fileSizeBytes:      z.number().int().positive().optional(),
    durationSec:        z.number().nonnegative().optional(),
    s3UploadMs:         z.number().int().nonnegative().optional(),
  }),
});

// ── Video interactions ────────────────────────────────────────────────────────

/**
 * POST /api/videos/:videoId/like
 * POST /api/videos/:videoId/dislike
 * GET  /api/videos/:videoId/reaction
 * DELETE /api/videos/:videoId
 * Params: { videoId }
 */
export const videoIdParamSchema = z.object({
  params: z.object({
    videoId: mongoId,
  }),
});

// ── Comments ──────────────────────────────────────────────────────────────────

/**
 * POST /api/videos/:videoId/comments
 * Params: { videoId }
 * Body:   { video_id, content, parent_id? }
 */
export const createCommentSchema = z.object({
  params: z.object({
    videoId: mongoId,
  }),
  body: z.object({
    video_id: mongoId,
    content:  nonEmptyString('Comment content', 1000),
    parent_id: mongoId.optional().nullable(),
  }),
});

/**
 * PUT /api/comments/:commentId
 * Params: { commentId }
 * Body:   { content }
 */
export const updateCommentSchema = z.object({
  params: z.object({
    commentId: mongoId,
  }),
  body: z.object({
    content: nonEmptyString('Comment content', 1000),
  }),
});

/**
 * DELETE /api/comments/:commentId
 * Params: { commentId }
 */
export const commentIdParamSchema = z.object({
  params: z.object({
    commentId: mongoId,
  }),
});

// ── Watch history ─────────────────────────────────────────────────────────────

/**
 * POST /api/history/:videoId
 * Params: { videoId }
 */
export const watchHistorySchema = z.object({
  params: z.object({
    videoId: mongoId,
  }),
});

// ── Profile ───────────────────────────────────────────────────────────────────

const presetId = z
  .string({ error: 'presetId is required' })
  .regex(/^[a-z0-9-]{1,40}$/, 'Invalid preset');

/**
 * POST /api/profile/image-upload
 * Body: { kind, contentType, size } — the cropped image the client will PUT
 */
export const profileImageUploadSchema = z.object({
  body: z.object({
    kind: z.enum(['avatar', 'banner'], { error: 'kind must be avatar or banner' }),
    contentType: z.enum(['image/webp', 'image/jpeg'], { error: 'Only WebP or JPEG images are accepted' }),
    size: z.number({ error: 'size is required' }).int().positive().max(2 * 1024 * 1024, 'The image is too large'),
  }),
});

/**
 * PATCH /api/profile
 * Body: { avatar?, banner? } — at least one
 */
export const updateProfileSchema = z.object({
  body: z
    .object({
      avatar: z
        .discriminatedUnion('source', [
          z.object({ source: z.literal('upload'), key: s3Key }),
          z.object({ source: z.literal('preset'), presetId }),
          z.object({ source: z.literal('google') }),
          z.object({ source: z.literal('initials') }),
        ])
        .optional(),
      banner: z
        .discriminatedUnion('source', [
          z.object({ source: z.literal('upload'), key: s3Key }),
          z.object({ source: z.literal('preset'), presetId }),
          z.object({ source: z.literal('default') }),
        ])
        .optional(),
    })
    .refine(body => body.avatar || body.banner, { message: 'Nothing to update' }),
});

// ── Ask (RAG) ─────────────────────────────────────────────────────────────────

/**
 * POST /api/ask
 * Body: { question, videoId? } — videoId scopes the question to one video
 */
export const askSchema = z.object({
  body: z.object({
    question: nonEmptyString('Question', 500),
    videoId:  mongoId.optional(),
  }),
});
