import mongoose, { Schema, Document } from 'mongoose';

export interface IAICaptionRequest extends Document {
  youtube_id: string;
  ai_user_id: string;
  status: 'pending' | 'completed';
  caption_requests: Schema.Types.ObjectId[];
  tts_started_at?: Date;
}

const AICaptionRequestSchema: Schema = new Schema(
  {
    youtube_id: {
      type: String,
      required: true,
    },
    ai_user_id: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      required: true,
    },
    caption_requests: [
      {
        type: Schema.Types.ObjectId,
        ref: 'users',
        required: true,
      },
    ],
    // Set when the AI draft's text is saved (pipeline Call 1) and TTS is about to run.
    // Writing it also refreshes updatedAt, which restarts the stale-request sweeper's clock.
    tts_started_at: {
      type: Date,
      required: false,
    },
  },
  { collection: 'AICaptionRequests', timestamps: true },
);

export default AICaptionRequestSchema;
