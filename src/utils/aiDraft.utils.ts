import fs from 'fs';
import { isValidObjectId } from 'mongoose';
import { AUDIO_DIRECTORY } from '../config';
import { MongoAICaptionRequestModel, MongoAudioClipsModel, MongoAudio_Descriptions_Model, MongoVideosModel } from '../models/mongodb/init-models.mongo';
import GpuUtilsService from '../services/gpu_utils.service';
import cacheService from './cacheService';
import { logger } from './logger';

/**
 * Status of an AI-generated draft whose text is saved (pipeline Call 1) but whose
 * TTS audio has not been generated yet (pipeline Call 2). Drafts in this status are
 * hidden from every public read path and are switched to 'draft' only after TTS
 * succeeds. Always use this constant, never the raw string.
 */
export const AI_DRAFT_PENDING_TTS = 'draft_pending_tts';

/**
 * True if the description exists and is an AI draft still waiting for TTS.
 * Used by read and copy paths that take a description id, so a hidden draft
 * behaves as if it did not exist.
 */
export const isPendingAiDraft = async (adId: string): Promise<boolean> => {
  if (!isValidObjectId(adId)) return false;
  return (await MongoAudio_Descriptions_Model.exists({ _id: adId, status: AI_DRAFT_PENDING_TTS })) !== null;
};

/**
 * Delete an AI draft that is still pending TTS, together with everything that hangs
 * off it: its id in Videos.audio_descriptions, its clips and its audio folder.
 * Dialog timestamps are kept because they belong to the video, not the draft.
 *
 * The claim and the delete are one atomic step (findOneAndDelete filtered on the
 * pending status), so concurrent callers delete a draft at most once, and a draft
 * that has already been switched to 'draft' is never touched.
 *
 * Clean-up after the claim is best effort: the draft itself is already gone, so it
 * can no longer be shown; leftovers are logged instead of thrown.
 *
 * @returns true if this call deleted the draft, false if there was nothing to delete.
 */
export const deletePendingAiDraft = async (adId: string, reason: string): Promise<boolean> => {
  if (!isValidObjectId(adId)) {
    logger.warn(`[aiDraft] deletePendingAiDraft: invalid id ${adId}`);
    return false;
  }

  const deleted = await MongoAudio_Descriptions_Model.findOneAndDelete({ _id: adId, status: AI_DRAFT_PENDING_TTS });
  if (!deleted) return false;

  let youtubeId: string | undefined;
  let clipsDeleted = 0;

  try {
    const video = await MongoVideosModel.findByIdAndUpdate(deleted.video, { $pull: { audio_descriptions: deleted._id } });
    youtubeId = video?.youtube_id;
  } catch (err: any) {
    logger.error(`[aiDraft] Failed to unlink draft ${adId} from video ${deleted.video}: ${err.message}`);
  }

  try {
    const result = await MongoAudioClipsModel.deleteMany({ audio_description: deleted._id });
    clipsDeleted = result.deletedCount ?? 0;
  } catch (err: any) {
    logger.error(`[aiDraft] Failed to delete clips of draft ${adId}: ${err.message}`);
  }

  if (youtubeId) {
    const folder = `${AUDIO_DIRECTORY}/audio/${youtubeId}/${adId}`;
    try {
      await fs.promises.rm(folder, { recursive: true, force: true });
    } catch (err: any) {
      logger.error(`[aiDraft] Failed to delete audio folder ${folder}: ${err.message}`);
    }
  } else {
    logger.warn(`[aiDraft] No video found for draft ${adId}; audio folder (if any) was not removed`);
  }

  logger.warn(`[aiDraft] Deleted pending AI draft ${adId} (youtube_id=${youtubeId ?? 'unknown'}, clips=${clipsDeleted}). Reason: ${reason}`);
  return true;
};

/**
 * Why the TTS run for this draft counts as failed, or null if it succeeded.
 * processAllClipsInDB throws if any clip fails to synthesize, but per-clip failures
 * while saving the results (e.g. reading the mp3 duration) only come back as messages
 * with a 200. So success is judged from what is actually stored: every clip of the
 * draft must have its audio file recorded.
 */
const getTtsFailureReason = async (adId: string, ttsError?: unknown): Promise<string | null> => {
  if (ttsError) return ttsError instanceof Error ? ttsError.message : String(ttsError);

  const total = await MongoAudioClipsModel.countDocuments({ audio_description: adId });
  if (total === 0) return 'the draft has no clips';

  const withoutAudio = await MongoAudioClipsModel.countDocuments({
    audio_description: adId,
    $or: [{ file_name: { $in: [null, ''] } }, { file_path: { $in: [null, ''] } }],
  });
  if (withoutAudio > 0) return `${withoutAudio} of ${total} clips have no audio`;

  return null;
};

/**
 * Called after TTS has run for a description (pipeline Call 2). Does nothing unless the
 * description is an AI draft pending TTS, so the other callers of processAllClipsInDB
 * (users' own descriptions) are unaffected.
 *
 * - Success: switch the draft to 'draft' (it becomes visible), mark the request completed
 *   and email the requesters. The switch is conditional on the pending status, so a
 *   repeated Call 2 sends no second email.
 * - Failure: delete the draft and everything hanging off it, then send the existing
 *   failure email, which also deletes the request so users can request again.
 *
 * Never throws: the caller's response to the pipeline must not depend on emails or
 * clean-up succeeding.
 *
 * @param ttsError the error processAllClipsInDB threw, if it threw.
 */
export const finishAiDraftAfterTts = async (adId: string, ttsError?: unknown): Promise<void> => {
  try {
    if (!(await isPendingAiDraft(adId))) return;

    const draft = await MongoAudio_Descriptions_Model.findById(adId, { video: 1 });
    const video = draft ? await MongoVideosModel.findById(draft.video, { youtube_id: 1 }) : null;
    const youtubeId = video?.youtube_id;

    const failureReason = await getTtsFailureReason(adId, ttsError);

    if (failureReason) {
      const deleted = await deletePendingAiDraft(adId, `TTS failed: ${failureReason}`);
      if (deleted && youtubeId) {
        await new GpuUtilsService().notifyAiDescriptionFailure(
          youtubeId,
          'We were unable to generate the audio for this description. Please try requesting it again.',
        );
      }
      return;
    }

    // Exactly-once: only the call that actually moves the draft out of pending goes on.
    const published = await MongoAudio_Descriptions_Model.updateOne({ _id: adId, status: AI_DRAFT_PENDING_TTS }, { $set: { status: 'draft' } });
    if (published.modifiedCount !== 1) return;
    logger.info(`[aiDraft] TTS finished for AI draft ${adId}; it is now visible`);

    if (!youtubeId) {
      logger.error(`[aiDraft] No video found for AI draft ${adId}; request not completed and no email sent`);
      return;
    }

    // Same filter Call 1 has always used: the pipeline rewrites aiUserId, so match on
    // youtube_id + the in-flight status.
    const completed = await completeRequestAndNotify({ youtube_id: youtubeId, status: 'processing' }, youtubeId, adId);
    if (!completed) logger.error(`[aiDraft] No processing request for ${youtubeId}; AI draft ${adId} is visible but no email was sent`);
  } catch (err: any) {
    logger.error(`[aiDraft] finishAiDraftAfterTts failed for ${adId}: ${err?.message ?? err}`);
  }
};

/**
 * Atomically move the matching request from 'processing' to 'completed', then clear the
 * requesters' cached History lists and send the "ready" email. Only the caller whose
 * update matched goes on, so the email is sent at most once.
 *
 * @returns true if this call completed the request.
 */
const completeRequestAndNotify = async (filter: Record<string, unknown>, youtubeId: string, adId: string): Promise<boolean> => {
  const request = await MongoAICaptionRequestModel.findOneAndUpdate({ ...filter, status: 'processing' }, { $set: { status: 'completed' } }, { new: true });
  if (!request) return false;
  logger.info(`Marked caption request ${youtubeId} as completed`);

  for (const userId of request.caption_requests ?? []) {
    await cacheService.invalidateByPrefix(`ai_requests_${userId}`);
  }

  const ydxAppHost = process.env.FRONTEND_URL || 'http://localhost:3000';
  await new GpuUtilsService().notifyAiDescriptions(youtubeId, adId, ydxAppHost, []);
  logger.info(`Notification trigger for ${youtubeId} initiated successfully.`);
  return true;
};
