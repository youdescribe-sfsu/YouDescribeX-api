import { execFile } from 'child_process';
import fs from 'fs';
import { NextFunction, Request, Response } from 'express';
import { HttpException } from '../exceptions/HttpException';
import { logger } from '../utils/logger';

/**
 * Browsers record voice clips as WebM/Opus, but multer saves them under an .mp3 name. Chrome plays them anyway;
 * iOS (the mobile app, Safari) cannot. Re-encode the upload to a real mp3 at the same path before the clip is saved,
 * at the same loudness as the TTS clips.
 */
export function convertRecordingToMp3(req: Request, _res: Response, next: NextFunction): void {
  const file = req.file;
  if (!file) return next();

  const tmp = `${file.path}.converting.mp3`;
  // The upload is untrusted: only let ffmpeg open local files and audio containers, so a playlist (HLS, concat)
  // disguised as a recording cannot make it fetch URLs or read other files on the server.
  const inputLimits = ['-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,ogg,mov,mp4,m4a,mp3,wav'];
  // Home recordings come in much quieter than the TTS voices (about -18 LUFS), and the iOS app cannot boost playback
  // above 100%, so bring every recording to the TTS loudness. TP caps the peaks so the boost cannot clip.
  const loudness = ['-af', 'loudnorm=I=-18:TP=-1.5:LRA=11', '-ar', '44100'];
  const args = ['-v', 'error', '-y', ...inputLimits, '-i', file.path, '-vn', '-ac', '1', ...loudness, '-c:a', 'libmp3lame', '-q:a', '4', tmp];
  execFile('ffmpeg', args, err => {
    if (err) {
      logger.error(`Could not convert recording ${file.path} to mp3: ${err.message}`);
      fs.rmSync(tmp, { force: true });
      fs.rmSync(file.path, { force: true });
      return next(new HttpException(400, 'The recording could not be processed. Please record it again.'));
    }
    try {
      fs.renameSync(tmp, file.path);
      file.size = fs.statSync(file.path).size;
      file.mimetype = 'audio/mpeg';
      next();
    } catch (e) {
      next(e);
    }
  });
}
