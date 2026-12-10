import { google } from '@google-cloud/text-to-speech/build/protos/protos';
import { CreateUserAudioDescriptionDto, CreateUserDto, NewUserDto } from '../dtos/users.dto';
import { HttpException } from '../exceptions/HttpException';
import { getYouTubeVideoStatus, isEmpty, nowUtc } from '../utils/util';
import { CURRENT_DATABASE, CURRENT_YDX_HOST, GPU_URL, AI_USER_ID, AI_PIPELINE_CONCURRENCY, AI_SERVICE_URL } from '../config';
import GpuUtilsService from './gpu_utils.service';
import { PostGres_Users, UsersAttributes } from '../models/postgres/init-models';
import {
  MongoAICaptionRequestModel,
  MongoAudioClipsModel,
  MongoAudio_Descriptions_Model,
  MongoHistoryModel,
  MongoUsersModel,
  MongoVideosModel,
} from '../models/mongodb/init-models.mongo';
import { IUser } from '../models/mongodb/User.mongo';
import { logger } from '../utils/logger';
import { getVideoDataByYoutubeId, isVideoAvailable } from '../utils/videos.util';
import axios from 'axios';
import mongoose, { PipelineStage } from 'mongoose';
import AudioClipsService from './audioClips.service';
import { ObjectId } from 'mongodb';
import sendEmail from '../utils/emailService';
import { IAudioDescription } from '../models/mongodb/AudioDescriptions.mongo';
import { VideoNotFoundError, AIProcessingError } from '../utils/customErrors';
import moment from 'moment';
import { PipelineFailureDto } from '../dtos/pipelineFailure.dto';
import { AdaptADRequestDto } from '../dtos/adaptADRequest.dto';
import cacheService from '../utils/cacheService';
import { AI_DRAFT_PENDING_TTS, completeIfAiDraftPublished, deletePendingAiDraft } from '../utils/aiDraft.utils';

// Returned when a user requests a video whose AI draft is only waiting for TTS: the user
// was added to the request and will be emailed when it is ready. The frontend only
// checks that a body is present, then shows its usual "you will receive an email" toast.
const AI_DRAFT_IN_PROGRESS_RESPONSE = {
  message: 'An AI description for this video is being finished. You will receive an email when it is ready.',
  status: 'processing',
};

class UserService {
  private videoProcessingQueue: Array<{
    youtubeId: string;
    userId: string;
    aiUserId: string;
    ydx_app_host: string;
  }> = [];
  private isProcessingQueue = false; // legacy: used only by processNextInQueue (non-Lana)
  private isDispatching = false; // new: used by processNextInQueueLana
  public audioClipsService = new AudioClipsService();

  public async findAllUser(): Promise<IUser[] | UsersAttributes[]> {
    if (CURRENT_DATABASE == 'mongodb') {
      const users = await MongoUsersModel.find();
      return users;
    } else {
      const users = await PostGres_Users.findAll();
      return users;
    }
  }

  public async findUserByEmail(userEmail: string): Promise<IUser | UsersAttributes> {
    if (isEmpty(userEmail)) throw new HttpException(400, 'UserId is empty');

    if (CURRENT_DATABASE == 'mongodb') {
      const findUser = await MongoUsersModel.findOne({ email: userEmail });
      if (!findUser) throw new HttpException(409, "User doesn't exist");
      return findUser;
    } else {
      const findUser = await PostGres_Users.findOne({ where: { user_email: userEmail } });
      if (!findUser) throw new HttpException(409, "User doesn't exist");
      return findUser;
    }
  }

  public async findUserById(userId: string): Promise<IUser | UsersAttributes> {
    if (isEmpty(userId)) throw new HttpException(400, 'UserId is empty');

    if (CURRENT_DATABASE == 'mongodb') {
      const findUser = await MongoUsersModel.findById(userId);
      if (!findUser) throw new HttpException(404, "User doesn't exist");
      return findUser;
    } else {
      const findUser = await PostGres_Users.findByPk(userId);
      if (!findUser) throw new HttpException(404, "User doesn't exist");
      return findUser;
    }
  }

  public async updateOptIn(userId: string, choices: boolean[]): Promise<IUser> {
    if (isEmpty(userId)) throw new HttpException(400, 'UserId is empty');
    if (!Array.isArray(choices)) throw new HttpException(400, 'choices must be an array');

    // opt_in is the overall flag (true if any option selected); the two boolean
    // fields persist each checkbox individually. choices[0] = wishlist published,
    // choices[1] = automated AI feedback.
    const optedIn = choices.some(Boolean);

    const updatedUser = await MongoUsersModel.findByIdAndUpdate(
      userId,
      {
        $set: {
          opt_in: optedIn,
          opt_in_wishlist_published: !!choices[0],
          opt_in_ai_feedback: !!choices[1],
          policy_review: true,
          updated_at: nowUtc(),
        },
      },
      { new: true },
    );
    if (!updatedUser) throw new HttpException(404, "User doesn't exist");
    return updatedUser;
  }

  public async createUser(userData: CreateUserDto): Promise<IUser | UsersAttributes> {
    if (isEmpty(userData)) throw new HttpException(400, 'userData is empty');

    if (CURRENT_DATABASE == 'mongodb') {
      const findUser = await MongoUsersModel.findOne({ email: userData.email });
      if (findUser) throw new HttpException(409, `This email ${userData.email} already exists`);
      const createUserData = await MongoUsersModel.create({
        user_type: userData.isAI ? 'AI' : 'Volunteer',
        admin_level: 0,
        email: userData.email,
        name: userData.name,
      });
      return createUserData;
    } else {
      const findUser = await PostGres_Users.findOne({ where: { user_email: userData.email } });
      if (findUser) throw new HttpException(409, `This email ${userData.email} already exists`);
      const createUserData = await PostGres_Users.create({
        is_ai: false,
        name: userData.name,
        user_email: userData.email,
      } as any);
      return createUserData;
    }
  }

  public async generateAudioDescGpu(newUserAudioDescription: CreateUserAudioDescriptionDto, user_id: string) {
    const { youtubeVideoId, aiUserId } = newUserAudioDescription;

    if (!youtubeVideoId) throw new HttpException(400, 'youtubeVideoId is empty');
    if (!aiUserId) throw new HttpException(400, 'aiUserId is empty');

    const videoIdStatus = await getYouTubeVideoStatus(youtubeVideoId);
    const userIdObject = await MongoUsersModel.findById(user_id);
    if (!userIdObject) {
      throw new Error(`user id not found: ${userIdObject}`);
    }

    // Check if user already has an audio description for this video
    const checkIfAudioDescriptionExists = await MongoAudio_Descriptions_Model.findOne({
      video: videoIdStatus._id,
      user: userIdObject._id,
    });

    if (checkIfAudioDescriptionExists) {
      return {
        audioDescriptionId: checkIfAudioDescriptionExists._id,
      };
    }

    // CHANGED: No longer search for AI descriptions or copy clips
    // Create a new empty audio description for the user

    const createNewAudioDescription = new MongoAudio_Descriptions_Model({
      admin_review: false,
      audio_clips: [],
      created_at: nowUtc(),
      language: 'en',
      legacy_notes: '',
      updated_at: nowUtc(),
      video: videoIdStatus._id,
      user: userIdObject._id,
    } as any);

    await createNewAudioDescription.save();
    if (!createNewAudioDescription) throw new HttpException(409, "Audio Description couldn't be created");

    // Add Audio Description to Video's audio_descriptions array
    await MongoVideosModel.findByIdAndUpdate(videoIdStatus._id, {
      $push: {
        audio_descriptions: {
          $each: [{ _id: createNewAudioDescription._id }],
        },
      },
    }).catch(err => {
      logger.error(err);
      throw new HttpException(409, "Video couldn't be updated.");
    });

    await cacheService.invalidateByPrefix(`ai_requests_${user_id}`);
    logger.info(`Invalidated cache for user ${user_id} after generating audio description`);

    return {
      audioDescriptionId: createNewAudioDescription._id,
      fromAI: false,
    };
  }

  public async createNewUserAudioDescription(newUserAudioDescription: CreateUserAudioDescriptionDto, expressUser: Express.User) {
    const { youtubeVideoId } = newUserAudioDescription;
    if (isEmpty(expressUser)) throw new HttpException(403, 'User not logged in');
    if (isEmpty(youtubeVideoId)) throw new HttpException(400, 'youtubeVideoId is empty');

    const youtubeVideoData = await isVideoAvailable(youtubeVideoId);
    if (!youtubeVideoData) {
      throw new HttpException(400, 'No youtubeVideoData provided');
    }

    const user = expressUser as IUser;

    if (CURRENT_DATABASE == 'mongodb') {
      const videoIdStatus = await getYouTubeVideoStatus(youtubeVideoId);
      if (!videoIdStatus) {
        // No video found which means no audio descriptions have been made for the specified youtube video
        try {
          const getVideoDataResponse = await getVideoDataByYoutubeId(youtubeVideoId);

          const newVideo = new MongoVideosModel({
            audio_descriptions: [],
            category: getVideoDataResponse.category,
            category_id: getVideoDataResponse.category_id,
            youtube_id: youtubeVideoId,
            title: getVideoDataResponse.title,
            duration: getVideoDataResponse.duration,
            description: getVideoDataResponse.description,
            tags: [],
            custom_tags: [],
            views: 0,
            youtube_status: 'ready',
            updated_at: nowUtc(),
          });
          const newSavedVideo = await newVideo.save();
          if (!newSavedVideo) throw new HttpException(409, "Video couldn't be created");

          const createNewAudioDescription = new MongoAudio_Descriptions_Model({
            admin_review: false,
            audio_clips: [],
            created_at: nowUtc(),
            language: 'en',
            legacy_notes: '',
            updated_at: nowUtc(),
            video: newSavedVideo._id,
            user: user._id,
          });
          createNewAudioDescription.save();
          if (!createNewAudioDescription) throw new HttpException(409, "Audio Description couldn't be created");

          logger.info('Successfully created new Audio Description for new Video');
          return {
            audioDescriptionId: createNewAudioDescription._id,
            fromAI: false,
          };
        } catch (error) {
          logger.error(error);
          throw new HttpException(409, 'Something went wrong creating audio description.');
        }
      }

      // Check if the user already has an audio description for this video
      const checkIfAudioDescriptionExists = await MongoAudio_Descriptions_Model.findOne({
        video: videoIdStatus._id,
        user: user._id,
      });

      if (checkIfAudioDescriptionExists) {
        return {
          audioDescriptionId: checkIfAudioDescriptionExists._id,
        };
      }

      // CHANGED: No longer search for AI descriptions or copy clips
      // Simply create a new empty audio description for the user

      const createNewAudioDescription = new MongoAudio_Descriptions_Model({
        admin_review: false,
        audio_clips: [],
        created_at: nowUtc(),
        language: 'en',
        legacy_notes: '',
        updated_at: nowUtc(),
        video: videoIdStatus._id,
        user: user._id,
      });

      await createNewAudioDescription.save();
      if (!createNewAudioDescription) throw new HttpException(409, "Audio Description couldn't be created");

      // Add Audio Description to Video's audio_descriptions array
      await MongoVideosModel.findByIdAndUpdate(videoIdStatus._id, {
        $push: {
          audio_descriptions: {
            $each: [{ _id: createNewAudioDescription._id }],
          },
        },
      }).catch(err => {
        logger.error(err);
        throw new HttpException(409, "Video couldn't be updated.");
      });

      logger.info('Successfully created new empty Audio Description for user');
      return {
        audioDescriptionId: createNewAudioDescription._id,
        fromAI: false,
      };
    } else {
      // PostgreSQL implementation...
      logger.error('PostgreSQL Version for CreateNewUserAudioDescription() Not Implemented');
      throw new HttpException(500, `Not Implemented Error`);
    }
  }

  public async createNewUser(newUserData: NewUserDto) {
    if (!newUserData) {
      throw new HttpException(400, 'No data provided');
    }
    const { email, name, given_name, picture, locale, apple_user_id, google_user_id, token, opt_in, admin_level, user_type } = newUserData;
    try {
      if (CURRENT_DATABASE === 'mongodb') {
        if (google_user_id) {
          const user = await MongoUsersModel.findOne({
            google_user_id: google_user_id,
          });

          if (user) {
            const updateduser = await MongoUsersModel.findOneAndUpdate(
              { google_user_id: google_user_id },
              {
                $set: {
                  last_login: moment().utc().format('YYYYMMDDHHmmss'),
                  updated_at: moment().utc().format('YYYYMMDDHHmmss'),
                  token: token,
                },
              },
              { new: true },
            );
            return updateduser;
          } else {
            const newUser = await MongoUsersModel.create({
              email,
              name,
              given_name,
              picture,
              locale,
              google_user_id,
              apple_user_id: '',
              token,
              opt_in,
              admin_level,
              user_type,
              last_login: moment().utc().format('YYYYMMDDHHmmss'),
            });

            return newUser;
          }
        } else if (apple_user_id) {
          console.log('apple_user_id :: ', apple_user_id);
          const user = await MongoUsersModel.findOne({
            apple_user_id: apple_user_id,
          });

          if (user) {
            const updateduser = await MongoUsersModel.findOneAndUpdate(
              { apple_user_id: apple_user_id },
              {
                $set: {
                  last_login: moment().utc().format('YYYYMMDDHHmmss'),
                  updated_at: moment().utc().format('YYYYMMDDHHmmss'),
                  token: token,
                },
              },
              { new: true },
            );
            return updateduser;
          } else {
            const newUser = await MongoUsersModel.create({
              email,
              name,
              given_name,
              picture,
              locale,
              apple_user_id,
              google_user_id: '',
              token,
              opt_in,
              admin_level,
              user_type,
              last_login: moment().utc().format('YYYYMMDDHHmmss'),
            });

            return newUser;
          }
        }
      } else {
        const newUser = await PostGres_Users.create({
          is_ai: false,
          name: name,
          user_email: email,
        } as any);

        return newUser;
      }
    } catch (error: any) {
      throw new HttpException(409, error);
    }
  }

  public async handlePipelineFailure(failureData: PipelineFailureDto): Promise<void> {
    const { youtube_id, ai_user_id, error_message, ydx_app_host } = failureData;

    console.log(`Handling pipeline failure for YouTube ID: ${youtube_id}, AI User ID: ${ai_user_id}`);

    // Notify user about the failure
    console.log('Starting user notification process...');
    await this.notifyUserAboutFailure(youtube_id, ai_user_id, ydx_app_host);

    // Log the failure
    console.error(`Pipeline failed for video ${youtube_id}: ${error_message}`);

    const captionRequest = await MongoAICaptionRequestModel.findOne({ youtube_id, ai_user_id });
    if (captionRequest && captionRequest.caption_requests) {
      for (const userId of captionRequest.caption_requests) {
        await cacheService.invalidateByPrefix(`ai_requests_${userId}`);
        logger.info(`Invalidated cache for user ${userId} after pipeline failure`);
      }
    }

    console.log('Pipeline failure handling completed.');
  }

  private async cleanupMongoDbEntry(youtube_id: string, ai_user_id: string) {
    console.log(`Starting cleanup for YouTube ID: ${youtube_id}, AI User ID: ${ai_user_id}`);

    try {
      // Remove entry from MongoAICaptionRequestModel
      console.log('Removing entry from MongoAICaptionRequestModel...');
      const deleteResult = await MongoAICaptionRequestModel.deleteOne({ youtube_id, ai_user_id });
      console.log(`Deleted ${deleteResult.deletedCount} entries from MongoAICaptionRequestModel`);

      // Remove associated audio description
      const video = await MongoVideosModel.findOne({ youtube_id });
      if (video) {
        console.log(`Found video for YouTube ID: ${youtube_id}`);

        const aiUser = await MongoUsersModel.findById(ai_user_id);
        if (aiUser) {
          console.log(`Found AI user for ID: ${ai_user_id}`);

          const audioDescription = await MongoAudio_Descriptions_Model.findOne({
            video: video._id,
            user: aiUser._id,
          });

          if (audioDescription) {
            console.log(`Found audio description for video ${youtube_id}`);

            // Remove audio clips associated with this audio description
            console.log('Removing associated audio clips...');
            const deleteClipsResult = await MongoAudioClipsModel.deleteMany({ audio_description: audioDescription._id });
            console.log(`Deleted ${deleteClipsResult.deletedCount} audio clips`);

            // Remove the audio description itself
            console.log('Removing audio description...');
            const deleteDescResult = await MongoAudio_Descriptions_Model.deleteOne({ _id: audioDescription._id });
            console.log(`Deleted ${deleteDescResult.deletedCount} audio descriptions`);

            // Remove the audio description reference from the video
            console.log('Updating video document...');
            const updateResult = await MongoVideosModel.updateOne({ _id: video._id }, { $pull: { audio_descriptions: audioDescription._id } });
            console.log(`Updated ${updateResult.modifiedCount} video documents`);
          } else {
            console.log('No audio description found for this video and AI user');
          }
        } else {
          console.log(`AI user not found for ID: ${ai_user_id}`);
        }
      } else {
        console.log(`Video not found for YouTube ID: ${youtube_id}`);
      }

      console.log('MongoDB cleanup completed successfully');
    } catch (error: any) {
      console.error(`Error cleaning up MongoDB entries: ${error.message}`);
      console.error(error.stack);
    }
  }

  private async notifyUserAboutFailure(youtube_id: string, ai_user_id: string, ydx_app_host: string) {
    console.log(`Starting user notification process for YouTube ID: ${youtube_id}`);

    try {
      const captionRequest = await MongoAICaptionRequestModel.findOne({ youtube_id, ai_user_id });
      if (captionRequest) {
        console.log(`Found caption request for YouTube ID: ${youtube_id}`);

        const video = await MongoVideosModel.findOne({ youtube_id });
        const videoTitle = video ? video.title : 'Unknown Video';
        console.log(`Video title: ${videoTitle}`);

        for (const userId of captionRequest.caption_requests) {
          const user = await MongoUsersModel.findById(userId);
          if (user && user.email) {
            console.log(`Sending notification email to user: ${user.email}`);

            await sendEmail(user.email, `Video Processing Error - We're Working on It!`, this.getErrorNotificationEmailBody(user.name, videoTitle, youtube_id));

            console.log(`Notification email sent to user: ${user.email}`);
          } else {
            console.log(`User not found or email not available for user ID: ${userId}`);
          }
        }
        // Clean up MongoDB entry
        console.log('Starting MongoDB cleanup...');
        await this.cleanupMongoDbEntry(youtube_id, ai_user_id);
      } else {
        console.log(`No caption request found for YouTube ID: ${youtube_id}`);
      }

      console.log('User notification process completed');
    } catch (error: any) {
      console.error(`Error notifying users about failure: ${error.message}`);
      console.error(error.stack);
    }
  }

  private getErrorNotificationEmailBody(userName: string, videoTitle: string, youtube_id: string) {
    return `
      Dear ${userName},
      
      We encountered an unexpected issue while processing your requested video "${videoTitle}" (YouTube ID: ${youtube_id}).
      
      Rest assured, our team has been automatically notified and is actively working to resolve this issue. We appreciate your patience and understanding.
      
      Once the issue is resolved, we'll restart the processing of your video and notify you when it's ready.
      
      Thank you for being a valued member of the YouDescribe community.
      
      Best regards,
      The YouDescribe Team
  `;
  }

  public async checkAIServiceAvailability() {
    return {
      available: true,
      reason: 'Queuing system available',
      queueSize: this.videoProcessingQueue.length,
    };
    // try {
    //   if (!GPU_URL) {
    //     return { available: false, reason: 'GPU service not configured' };
    //   }
    //
    //   const response = await axios.get(`${GPU_URL}/health_check`, { timeout: 5000 });
    //   return {
    //     available: response.status === 200,
    //     reason: response.status === 200 ? 'Service available' : 'Service unavailable',
    //   };
    // } catch (error) {
    //   logger.error('AI service health check failed:', error);
    //   return { available: false, reason: 'Service unavailable' };
    // }
  }

  public async requestAiDescriptionsWithGpu(userData: IUser, youtube_id: string, ydx_app_host: string) {
    try {
      logger.info(`Starting AI description request for video ${youtube_id}`, { userId: userData._id });

      // Ensure the video document exists in the videos collection
      const videoDocument = await getYouTubeVideoStatus(youtube_id);
      if (!videoDocument) {
        throw new VideoNotFoundError(`Could not create or find video document for YouTube ID: ${youtube_id}`);
      }

      // Get YouTube metadata for display/email purposes
      const youtubeVideoData = await getVideoDataByYoutubeId(youtube_id);
      if (!youtubeVideoData) {
        throw new VideoNotFoundError(`No data found for YouTube ID: ${youtube_id}`);
      }

      logger.info(`Video data retrieved for ${youtube_id}`, { videoTitle: youtubeVideoData.title });

      await cacheService.invalidateByPrefix(`ai_requests_${userData._id}`);
      logger.info(`Invalidated cache for user ${userData._id} after requesting AI description`);

      // An AI draft for this video may be waiting for TTS: join its request instead.
      if (await this.joinPendingAiDraft(userData, youtube_id)) {
        return AI_DRAFT_IN_PROGRESS_RESPONSE;
      }

      // Check if we already have an AI description for this video
      const aiAudioDescriptions = await this.checkIfVideoHasAudioDescription(youtube_id, AI_USER_ID, userData._id);
      if (aiAudioDescriptions) {
        // Handle existing description case
        logger.info(`Existing AI description found for ${youtube_id}`);
        return await this.handleExistingAudioDescription(userData, youtube_id, ydx_app_host, youtubeVideoData, aiAudioDescriptions);
      }

      // Queue the video for processing instead of sending directly
      return await this.queueVideoForProcessing(userData, youtube_id, ydx_app_host, youtubeVideoData);
    } catch (error: any) {
      logger.error(`Error in requestAiDescriptionsWithGpu: ${error.message}`, {
        userId: userData._id,
        youtubeId: youtube_id,
        error: error,
      });

      if (error instanceof VideoNotFoundError) {
        throw new HttpException(404, error.message);
      } else if (error instanceof AIProcessingError) {
        throw new HttpException(503, 'AI processing service is currently unavailable');
      } else if (error instanceof HttpException) {
        throw error;
      } else {
        throw new HttpException(500, 'An unexpected error occurred');
      }
    }
  }

  public async requestAiDescriptionsWithLana(userData: IUser, youtube_id: string) {
    const userId = userData._id;
    try {
      logger.info(`Starting AI description request for video ${youtube_id}`, { userId });

      // Validate the YouTube video exists
      const youtubeVideoData = await getVideoDataByYoutubeId(youtube_id);
      if (!youtubeVideoData) {
        throw new VideoNotFoundError(`No data found for YouTube ID: ${youtube_id}`);
      }

      logger.info(`Video data retrieved for ${youtube_id}`, { videoTitle: youtubeVideoData.title });

      await cacheService.invalidateByPrefix(`ai_requests_${userData._id}`);
      logger.info(`Invalidated cache for user ${userData._id} after requesting AI description`);

      // An AI draft for this video may be waiting for TTS: join its request instead.
      if (await this.joinPendingAiDraft(userData, youtube_id)) {
        return AI_DRAFT_IN_PROGRESS_RESPONSE;
      }

      // Check if we already have an AI description for this video
      const aiAudioDescriptions = await this.checkIfVideoHasAudioDescription(youtube_id, AI_USER_ID, userId);
      if (aiAudioDescriptions) {
        // Handle existing description case
        logger.info(`Existing AI description found for ${youtube_id}`);
        return await this.handleExistingAudioDescription(userData, youtube_id, null!, youtubeVideoData, aiAudioDescriptions);
      }

      // Queue the video for processing instead of calling API directly
      return await this.queueVideoForProcessing(userData, youtube_id, null!, youtubeVideoData);
    } catch (error: any) {
      logger.error(`Error in requestAiDescriptionsWithLana: ${error.message}`, {
        userId: userId,
        youtubeId: youtube_id,
        error: error,
      });

      if (error instanceof VideoNotFoundError) {
        throw new HttpException(404, error.message);
      } else if (error instanceof AIProcessingError) {
        throw new HttpException(503, 'AI processing service is currently unavailable');
      } else if (error instanceof HttpException) {
        throw error;
      } else {
        logger.error(`Unexpected error: ${error.message}`);
        throw new HttpException(500, 'An unexpected error occurred');
      }
    }
  }

  // Add this method after requestAiDescriptionsWithGpu
  private async queueVideoForProcessing(userData: IUser, youtube_id: string, ydx_app_host: string, youtubeVideoData: any): Promise<any> {
    try {
      logger.info(`Adding video ${youtube_id} to processing queue for user ${userData._id}`);

      const queueItem = {
        youtubeId: youtube_id,
        userId: userData._id.toString(),
        aiUserId: AI_USER_ID,
        ydx_app_host,
      };
      this.videoProcessingQueue.push(queueItem);

      try {
        await this.performImmediateOperations(userData, youtube_id, ydx_app_host, youtubeVideoData);
      } catch (preflightErr) {
        // Roll back: remove the item we just enqueued so the dispatcher doesn't pick up a ghost
        const idx = this.videoProcessingQueue.indexOf(queueItem);
        if (idx >= 0) this.videoProcessingQueue.splice(idx, 1);
        throw preflightErr;
      }

      this.processNextInQueueLana();

      return {
        message: 'Your request has been queued and will be processed in order',
        status: 'pending',
        queuePosition: this.videoProcessingQueue.length,
      };
    } catch (error: any) {
      logger.error(`Error queuing video ${youtube_id}: ${error.message}`, {
        userId: userData._id,
        error: error,
      });
      throw error;
    }
  }

  private computeVideosAhead(currentlyProcessing: number): number {
    const inQueueAhead = Math.max(0, this.videoProcessingQueue.length - 1);
    return inQueueAhead + currentlyProcessing;
  }

  // Add this method after queueVideoForProcessing
  private async performImmediateOperations(userData: IUser, youtube_id: string, ydx_app_host: string, youtubeVideoData: any): Promise<void> {
    try {
      await this.increaseRequestCount(youtube_id, userData._id.toString(), AI_USER_ID);

      const currentlyProcessing = await MongoAICaptionRequestModel.countDocuments({ status: 'processing' });
      const videosAhead = this.computeVideosAhead(currentlyProcessing);

      await sendEmail(
        userData.email,
        `🎬 AI Description for "${youtubeVideoData.title}" is in the Works!`,
        this.getNewAudioDescriptionEmailBody(userData.name, youtubeVideoData.title, videosAhead, currentlyProcessing),
      );

      logger.info(
        `Immediate operations completed for video ${youtube_id}, user ${userData._id} (videosAhead=${videosAhead}, processing=${currentlyProcessing})`,
      );
    } catch (error: any) {
      logger.error(`Error in immediate operations for ${youtube_id}: ${error.message}`);
      throw error;
    }
  }

  // 4h: an AI pipeline can legitimately run for hours on the CPU-only box, so a shorter
  // window false-fails live work. Liveness is confirmed via the AI /status endpoint;
  // this timeout is only the backstop for when the AI can't be reached.
  private static readonly STALE_PROCESSING_TIMEOUT_MS = 4 * 60 * 60 * 1000;

  // Failing out stale 'processing' records lives in the standalone cron sweeper
  // (utils/aiRequestSweeper.utils.ts), which is /status-aware. recoverStaleProcessing
  // was removed to avoid two mechanisms judging the same thing.

  private static readonly RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000; // only re-drive pending from the last 24h

  /**
   * Startup recovery: rebuild the in-memory processing queue from Mongo so requests survive
   * a server restart (e.g. after a PR deploy). Called once, after Mongo connects.
   *
   * The AI pipeline runs as a SEPARATE process on its own instance and survives an api
   * restart, so a 'processing' record at startup is NOT necessarily dead — a live pipeline
   * may still be working on it and will call back to complete it. We therefore recover:
   *   - STALE 'processing' (stuck past STALE_PROCESSING_TIMEOUT_MS — the pipeline that owned
   *     it genuinely died) -> reclaim to 'pending' and re-drive. Fresh 'processing' is left
   *     ALONE so we don't double-dispatch a job the AI box is still running.
   *   - 'pending' -> only those created within the last 24h (drops abandoned / legacy junk)
   */
  public async recoverPendingQueue(): Promise<void> {
    try {
      // A restart right after an AI draft was published, but before its request was
      // completed, leaves the request 'processing'. Finish those first (any age): they
      // must be neither re-sent to the pipeline nor failed out later.
      const inFlight = await MongoAICaptionRequestModel.find({ status: 'processing' }, { youtube_id: 1 });
      for (const req of inFlight) {
        if (await completeIfAiDraftPublished(req.youtube_id)) {
          logger.info(`Queue recovery: ${req.youtube_id} had already finished; completed its request`);
        }
      }

      // Reclaim ONLY stale 'processing' (older than the stale threshold = its pipeline died);
      // flip just those to 'pending' so the dispatcher's countDocuments('processing') count is
      // accurate and they get re-driven. Fresh 'processing' is untouched — its live pipeline
      // on the AI box will still call back.
      const staleThreshold = new Date(Date.now() - UserService.STALE_PROCESSING_TIMEOUT_MS);
      const orphans = await MongoAICaptionRequestModel.find({ status: 'processing', updatedAt: { $lt: staleThreshold } });
      if (orphans.length) {
        await MongoAICaptionRequestModel.updateMany({ _id: { $in: orphans.map(o => o._id) } }, { $set: { status: 'pending' } });
        logger.info(`Queue recovery: reclaimed ${orphans.length} stale orphaned 'processing' request(s)`);
      }

      // Select: the reclaimed orphans + pending created within the recovery window.
      const cutoff = new Date(Date.now() - UserService.RECOVERY_WINDOW_MS);
      const toRecover = await MongoAICaptionRequestModel.find({
        status: 'pending',
        $or: [{ _id: { $in: orphans.map(o => o._id) } }, { createdAt: { $gte: cutoff } }],
      }).sort({ createdAt: 1 });

      let loaded = 0;
      for (const doc of toRecover) {
        const requesters = (doc.caption_requests ?? []) as unknown[];
        const userId = requesters.length ? String(requesters[requesters.length - 1]) : '';
        if (!userId) {
          logger.warn(`Queue recovery: ${doc.youtube_id} has no requesting user; skipping`);
          continue;
        }
        // Defensive: at startup the queue is empty, but guard against a double-enqueue anyway.
        if (this.videoProcessingQueue.some(q => q.youtubeId === doc.youtube_id && q.aiUserId === doc.ai_user_id)) continue;

        this.videoProcessingQueue.push({
          youtubeId: doc.youtube_id,
          userId,
          aiUserId: doc.ai_user_id,
          ydx_app_host: CURRENT_YDX_HOST, // unused by the dispatch path; safe default for recovered items
        });
        loaded++;
      }
      logger.info(`Queue recovery: loaded ${loaded} request(s) into the in-memory queue`);

      if (loaded > 0) this.processNextInQueueLana(); // self-limits to AI_PIPELINE_CONCURRENCY
    } catch (err: any) {
      logger.error(`Queue recovery failed: ${err.message}`);
    }
  }

  //******** LANA CHANGE *********/
  private async processNextInQueueLana(): Promise<void> {
    // Re-entry guard: only one dispatch loop active at a time.
    if (this.isDispatching) return;
    if (this.videoProcessingQueue.length === 0) return;

    this.isDispatching = true;
    try {
      // Stale 'processing' cleanup is handled by the /status-aware cron sweeper
      // (utils/aiRequestSweeper.utils.ts), not inline here.

      // Read in-flight count. Mongo is the source of truth — survives api restarts.
      let inFlight = await MongoAICaptionRequestModel.countDocuments({ status: 'processing' });

      // 3. Dispatch as many items as slots allow.
      while (this.videoProcessingQueue.length > 0 && inFlight < AI_PIPELINE_CONCURRENCY) {
        const nextItem = this.videoProcessingQueue[0];

        // Skip items whose video has already been completed (e.g. by a parallel path).
        const currentVideoStatus = await MongoAICaptionRequestModel.findOne({
          youtube_id: nextItem.youtubeId,
          ai_user_id: nextItem.aiUserId,
        });
        if (currentVideoStatus?.status === 'completed') {
          logger.info(`Video ${nextItem.youtubeId} already completed. Skipping.`);
          this.videoProcessingQueue.shift();
          continue;
        }

        const user = await MongoUsersModel.findById(nextItem.userId);
        if (!user) {
          logger.warn(`User ${nextItem.userId} not found for queued video ${nextItem.youtubeId}; dropping.`);
          this.videoProcessingQueue.shift();
          continue;
        }

        logger.info(`Dispatching ${nextItem.youtubeId} to AI service (inFlight=${inFlight}/${AI_PIPELINE_CONCURRENCY})`);

        await MongoAICaptionRequestModel.updateOne(
          { youtube_id: nextItem.youtubeId, ai_user_id: nextItem.aiUserId },
          { $set: { status: 'processing' } },
          { upsert: true },
        );

        try {
          await this.sendToApiService(user, nextItem.youtubeId, nextItem.aiUserId);
          this.videoProcessingQueue.shift();
          inFlight++;
        } catch (dispatchErr: any) {
          const status = dispatchErr.response?.status;
          if (status === 503) {
            // AI side is at capacity — known race window between Mongo flipping to 'completed'
            // and the AI service releasing its asyncio.Semaphore slot. Leave the item queued;
            // the setTimeout(5s) retry will pick it up once the slot truly frees.
            logger.warn(`AI service at capacity for ${nextItem.youtubeId}; will retry on next tick.`);
            // Roll back the optimistic 'processing' flip so the next tick's countDocuments isn't inflated
            try {
              await MongoAICaptionRequestModel.updateOne({ youtube_id: nextItem.youtubeId, ai_user_id: nextItem.aiUserId }, { $set: { status: 'pending' } });
            } catch (rollbackErr: any) {
              logger.error(`Failed to roll back status for ${nextItem.youtubeId}: ${rollbackErr.message}`);
            }
            break;
          }

          logger.warn(`Dispatch failed for ${nextItem.youtubeId}: ${dispatchErr.message}. Dropping request.`);
          try {
            await MongoAICaptionRequestModel.updateOne({ youtube_id: nextItem.youtubeId, ai_user_id: nextItem.aiUserId }, { $set: { status: 'failed' } });
            const gpuUtils = new GpuUtilsService();
            await gpuUtils.notifyAiDescriptionFailure(nextItem.youtubeId, 'An error occurred while dispatching your request.');
          } catch (cleanupErr: any) {
            logger.error(`Cleanup after dispatch failure for ${nextItem.youtubeId} also failed: ${cleanupErr.message}`);
          } finally {
            this.videoProcessingQueue.shift();
          }
          break;
        }
      }
    } catch (error: any) {
      logger.error(`Error in queue dispatcher: ${error.message}`);
    } finally {
      this.isDispatching = false;
    }

    // Re-schedule a tick if there's more work and we're capacity-bound.
    if (this.videoProcessingQueue.length > 0) {
      setTimeout(() => this.processNextInQueueLana(), 5000);
    }
  }

  private async sendToApiService(user: IUser, youtube_id: string, aiUserId: string): Promise<void> {
    try {
      // Call to your server API
      const aiServiceUrl = process.env.AI_SERVICE_URL || 'http://localhost:8000';
      const response = await axios.post(`${aiServiceUrl}/api/generate-ai-description`, {
        youtube_id: youtube_id,
        user_id: user._id,
        ai_user_id: aiUserId,
      });

      logger.info(`API service response for ${youtube_id}: ${JSON.stringify(response.data)}`);
    } catch (error: any) {
      logger.error(`Error sending to API service: ${error.message}`);
      throw error;
    }
  }

  // Add this method after performImmediateOperations
  private async processNextInQueue() {
    if (this.videoProcessingQueue.length === 0) {
      this.isProcessingQueue = false;
      logger.info('Queue processing completed - no more items in queue');
      return;
    }

    this.isProcessingQueue = true;
    const nextItem = this.videoProcessingQueue[0]; // Peek without removing yet

    try {
      logger.info(`Processing queue item for video ${nextItem.youtubeId}`);

      // Check if GPU service is actually reachable before sending
      let gpuServiceAvailable = false;
      try {
        if (GPU_URL) {
          const response = await axios.get(`${GPU_URL}/health_check`, { timeout: 5000 });
          gpuServiceAvailable = response.status === 200;
        }
      } catch (error: any) {
        logger.error(`GPU service health check failed: ${error.message}`);
        gpuServiceAvailable = false;
      }

      if (gpuServiceAvailable) {
        // Remove from queue now that we're about to process it
        this.videoProcessingQueue.shift();

        // Fetch necessary data
        const user = await MongoUsersModel.findById(nextItem.userId);
        const youtubeVideoData = await getVideoDataByYoutubeId(nextItem.youtubeId);

        if (!user || !youtubeVideoData) {
          throw new Error('User or video data not found');
        }

        // Send to GPU service for processing
        await this.sendToGpuService(user, nextItem.youtubeId, nextItem.ydx_app_host, nextItem.aiUserId);

        logger.info(`Successfully sent video ${nextItem.youtubeId} to GPU service`);
      } else {
        logger.warn(`GPU service unavailable, will retry processing ${nextItem.youtubeId} later`);
        // Wait before retrying
        await new Promise(resolve => setTimeout(resolve, 30000)); // 30 second wait
      }
    } catch (error: any) {
      // Remove failed item from queue to prevent blocking
      this.videoProcessingQueue.shift();

      logger.error(`Error processing queue item for ${nextItem.youtubeId}: ${error.message}`);
      try {
        // Attempt to notify user of failure
        const user = await MongoUsersModel.findById(nextItem.userId);
        if (user) {
          const youtubeVideoData = await getVideoDataByYoutubeId(nextItem.youtubeId);
          const videoTitle = youtubeVideoData?.title || 'Unknown Video';
          await this.sendErrorNotificationEmail(user, nextItem.youtubeId, videoTitle);
        }
      } catch (notifyError: any) {
        logger.error(`Failed to send error notification: ${notifyError.message}`);
      }
    }

    // Process next item regardless of success/failure of this one
    // Small timeout to prevent immediate retries
    setTimeout(() => this.processNextInQueue(), 1000);
  }

  // Add this method after processNextInQueue
  private async sendToGpuService(user: IUser, youtube_id: string, ydx_app_host: string, aiUserId: string): Promise<void> {
    try {
      // Direct call to the GPU service API
      const response = await axios.post(`${GPU_URL}/generate_ai_caption`, {
        youtube_id: youtube_id,
        user_id: user._id,
        ydx_app_host,
        ydx_server: CURRENT_YDX_HOST,
        AI_USER_ID: aiUserId,
      });

      logger.info(`GPU service response for ${youtube_id}: ${JSON.stringify(response.data)}`);
    } catch (error: any) {
      logger.error(`Error sending to GPU service: ${error.message}`);
      throw error;
    }
  }

  private async handleExistingAudioDescription(userData: IUser, youtube_id: string, ydx_app_host: string, youtubeVideoData: any, aiAudioDescriptions: any) {
    const counterIncrement = await this.increaseRequestCount(youtube_id, userData._id, AI_USER_ID);
    if (!counterIncrement) {
      throw new AIProcessingError('Error incrementing counter');
    }
    await this.audioClipsService.processAllClipsInDB(aiAudioDescriptions.toString());

    logger.info(`Sending email to ${userData.email}`);

    const YDX_APP_URL = `${ydx_app_host}/editor/${youtube_id}/${aiAudioDescriptions}`;
    const replaced_url = YDX_APP_URL.replace(/\s/g, '');

    logger.info(`URL :: ${YDX_APP_URL}`);

    await sendEmail(
      userData.email,
      `🎉 Audio Description Ready !!! Your Audio Description for "${youtubeVideoData.title}" is Ready to Explore!`,
      this.getExistingAudioDescriptionEmailBody(userData.name, youtubeVideoData.title, replaced_url),
    );

    logger.info(`Email sent to ${userData.email}`);
    return {
      message: 'Audio Description already exists.',
    };
  }

  private async sendErrorNotificationEmail(userData: IUser, youtube_id: string, videoTitle: string) {
    const emailSubject = `Video Processing Error - We're Working on It!`;
    const emailBody = this.getErrorNotificationEmailBody(userData.name, videoTitle, youtube_id);

    await sendEmail(userData.email, emailSubject, emailBody);
    logger.info(`Error notification email sent to ${userData.email}`);
  }

  private getExistingAudioDescriptionEmailBody(userName: string, videoTitle: string, url: string) {
    return `
      Dear ${userName},
      
      Great news! Your requested audio description for "${videoTitle}" is now available and waiting for you to experience.
      
      We're excited for you to dive into this enhanced version of the video. Your audio description is ready to bring new dimensions to your viewing experience, offering rich details and nuanced narration.
      
      Ready to explore? Simply click or copy and paste the link below to start your journey:
      
      ${url}
      
      Thank you for being part of the YouDescribe community. Your engagement helps make online content more accessible for everyone.
      
      Enjoy your enhanced video experience!
      
      Best regards,
      The YouDescribe Team
        `;
  }

  private getNewAudioDescriptionEmailBody(userName: string, videoTitle: string, videosAhead: number, currentlyProcessing: number) {
    const queueLine =
      videosAhead === 0
        ? `Your video is next in line — processing will start shortly.`
        : `There are currently ${videosAhead} video(s) ahead of yours in the queue (${currentlyProcessing} being processed right now).`;

    return `
      Dear ${userName},

      We’ve received your request for an AI-generated audio description of "${videoTitle}". Our system is currently analyzing the video and generating the audio description.

      Processing time may vary depending on the video’s length and complexity.

      ${queueLine}

      We’ll notify you as soon as it’s ready. While you wait, consider exploring the recent requests on the YouDescribe wishlist-https://youdescribe.org/wishlist your descriptions help make more content accessible for everyone in the community.

      Thank you for your patience and for supporting accessible media through YouDescribe.
      
      Best regards,
      The YouDescribe Team
        `;
  }

  /**
   * Handles a request for a video whose AI draft has its text saved but is still
   * waiting for TTS. Checked before checkIfVideoHasAudioDescription, which would
   * otherwise copy that draft (with no audio yet) for the user.
   *
   * - Draft pending and its request still processing: add the user to the request so
   *   they get the "ready" email with everyone else. Returns true; the caller must not
   *   queue, copy, run TTS or send a link.
   * - Draft pending but no processing request: it was left behind by a crash. Delete it
   *   and return false, so the request is handled as if there were no draft.
   *
   * Drafts are matched on video + status, not on the AI user: the pipeline rewrites
   * aiUserId, and only AI drafts ever carry this status.
   */
  private async joinPendingAiDraft(userData: IUser, youtube_id: string): Promise<boolean> {
    const video = await MongoVideosModel.findOne({ youtube_id }, { _id: 1 });
    if (!video) return false;

    const pendingDrafts = await MongoAudio_Descriptions_Model.find({ video: video._id, status: AI_DRAFT_PENDING_TTS }, { _id: 1 });
    if (pendingDrafts.length === 0) return false;

    const liveRequest = await MongoAICaptionRequestModel.exists({ youtube_id, status: 'processing' });
    if (liveRequest) {
      const added = await this.increaseRequestCount(youtube_id, userData._id.toString(), AI_USER_ID);
      if (!added) throw new AIProcessingError('Error incrementing counter');
      logger.info(`AI draft for ${youtube_id} is waiting for TTS; added user ${userData._id} to its request`);
      return true;
    }

    for (const draft of pendingDrafts) {
      await deletePendingAiDraft(draft._id.toString(), `orphaned: no processing request for ${youtube_id}`);
    }
    return false;
  }

  private async checkIfVideoHasAudioDescription(youtubeVideoId: string, aiUserId: string, userId: string): Promise<boolean | mongoose.Types.ObjectId> {
    const userIdObject = await MongoUsersModel.findById(userId);

    if (!userIdObject) throw new HttpException(409, "User couldn't be found");

    const aiUserObjectId = new ObjectId(aiUserId);

    const videoIdStatus = await getYouTubeVideoStatus(youtubeVideoId);

    if (!videoIdStatus) throw new HttpException(409, "Video couldn't be found in checkIfVideoHasAudioDescription");

    const aiUser = await MongoUsersModel.findById(aiUserObjectId);

    if (!aiUser) throw new HttpException(409, "AI User couldn't be found");

    const aiAudioDescriptions = await MongoVideosModel.aggregate([
      {
        $match: {
          youtube_id: youtubeVideoId,
        },
      },
      {
        $unwind: {
          path: '$audio_descriptions',
          preserveNullAndEmptyArrays: false,
        },
      },
      {
        $lookup: {
          from: 'audio_descriptions',
          localField: 'audio_descriptions',
          foreignField: '_id',
          as: 'video_ad',
        },
      },
      {
        $unwind: {
          path: '$video_ad',
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'video_ad.user',
          foreignField: '_id',
          as: 'video_ad_user',
        },
      },
      {
        $unwind: {
          path: '$video_ad_user',
        },
      },
      {
        $match: {
          'video_ad_user.user_type': 'AI',
          'video_ad_user._id': aiUser._id,
          // Never copy an AI draft that has no audio yet (see joinPendingAiDraft).
          'video_ad.status': { $ne: AI_DRAFT_PENDING_TTS },
        },
      },
    ]);
    if (aiAudioDescriptions.length === 0) return false;
    const createNewAudioDescription = new MongoAudio_Descriptions_Model({
      admin_review: false,
      audio_clips: [],
      created_at: nowUtc(),
      language: 'en',
      legacy_notes: '',
      updated_at: nowUtc(),
      video: videoIdStatus._id,
      user: userIdObject._id,
    });

    logger.info(`createNewAudioDescription :: ${JSON.stringify(createNewAudioDescription)}`);
    const audioClipArray = [];

    for (let i = 0; i < aiAudioDescriptions[0].video_ad.audio_clips.length; i++) {
      const clipId = aiAudioDescriptions[0].video_ad.audio_clips[i];
      const clip = await MongoAudioClipsModel.findById(clipId);
      if (!clip) {
        throw new Error(`Original audio clip not found for ID: ${clipId}`);
      }
      const createNewAudioClip = new MongoAudioClipsModel({
        audio_description: createNewAudioDescription._id,
        created_at: nowUtc(),
        description_type: clip.description_type,
        description_text: clip.description_text,
        duration: clip.duration,
        end_time: clip.end_time,
        file_mime_type: clip.file_mime_type,
        file_name: clip.file_name,
        file_path: clip.file_path,
        file_size_bytes: clip.file_size_bytes,
        label: clip.label,
        playback_type: clip.playback_type,
        start_time: clip.start_time,
        transcript: [],
        updated_at: nowUtc(),
        user: userIdObject._id,
        video: videoIdStatus._id,
        is_recorded: false,
      });
      if (!createNewAudioClip) throw new HttpException(409, "Audio Clip couldn't be created");
      audioClipArray.push(createNewAudioClip);
    }

    const createNewAudioClips = await MongoAudioClipsModel.insertMany(audioClipArray);
    if (!createNewAudioClips) throw new HttpException(409, "Audio Clips couldn't be created");
    createNewAudioClips.forEach(async clip => createNewAudioDescription.audio_clips.push(clip));
    createNewAudioClips.forEach(async clip => clip.save());
    createNewAudioDescription.save();
    if (!createNewAudioDescription) throw new HttpException(409, "Audio Description couldn't be created");

    await MongoVideosModel.findByIdAndUpdate(videoIdStatus._id, {
      $push: {
        audio_descriptions: {
          $each: [{ _id: createNewAudioDescription._id }],
        },
      },
    }).catch(err => {
      logger.error(err);
      throw new HttpException(409, "Video couldn't be updated.");
    });

    logger.info('Successfully created new Audio Description for existing Video that has an AI Audio Description');
    return createNewAudioDescription._id;
  }

  public async increaseRequestCount(youtube_id: string, user_id: string, aiUserId: string) {
    try {
      const userIdObject = await MongoUsersModel.findById(user_id);
      if (!userIdObject) {
        throw new Error(`useId not found: ${userIdObject}`);
      }
      const userObjectId = userIdObject._id;

      const captionRequest = await MongoAICaptionRequestModel.findOne({ youtube_id, ai_user_id: aiUserId });

      if (!captionRequest) {
        const newCaptionRequest = new MongoAICaptionRequestModel({
          youtube_id,
          ai_user_id: aiUserId,
          status: 'pending',
          caption_requests: [userIdObject],
        });
        await newCaptionRequest.save();
      } else if (!captionRequest.caption_requests.includes(userObjectId)) {
        captionRequest.caption_requests.push(userObjectId);
        await captionRequest.save();
      }
      return true;
    } catch (error) {
      logger.error('Error:', error);
      return false;
    }
  }

  public async aiDescriptionStatus(user_id: string, youtube_id: string): Promise<{ status: string; requested: boolean; url?: string }> {
    try {
      const response = await this.aiDescriptionStatusUtil(user_id, youtube_id, AI_USER_ID);
      return response;
    } catch (error: any) {
      logger.error(`Error in aiDescriptionStatus: ${error.message}`);
      throw error;
    }
  }

  private async aiDescriptionStatusUtil(
    user_id: string,
    youtube_id: string,
    ai_user_id: string,
  ): Promise<{ status: string; requested: boolean; url?: string; aiDescriptionId?: string; preview?: boolean }> {
    try {
      if (!user_id || !youtube_id) {
        throw new HttpException(400, 'Missing user_id or youtube_id');
      }

      const userIdObject = await MongoUsersModel.findById(user_id);
      const AIUSEROBJECT = await MongoUsersModel.findById(ai_user_id);

      if (!userIdObject) {
        throw new HttpException(400, 'User not found');
      }

      if (!AIUSEROBJECT) {
        throw new HttpException(400, 'AI User not found');
      }

      const aiAudioDescription = await this.checkIfAudioDescriptionExistsforUser(youtube_id, ai_user_id);
      const captionRequest = await MongoAICaptionRequestModel.findOne({
        youtube_id,
        ai_user_id: ai_user_id,
      });

      if (!captionRequest) {
        return {
          status: 'notavailable',
          requested: false,
        };
      }

      const requested = captionRequest.caption_requests.includes(userIdObject._id);
      const status = captionRequest.status;

      if (!aiAudioDescription && status == 'completed') {
        await MongoAICaptionRequestModel.findOneAndDelete({
          youtube_id,
          ai_user_id: ai_user_id,
        });
        return {
          status: 'notavailable',
          requested: false,
        };
      }

      if (aiAudioDescription && requested && status == 'completed') {
        return {
          url: `editor/${youtube_id}/${aiAudioDescription._id}`,
          aiDescriptionId: aiAudioDescription._id,
          status: 'completed',
          requested: true,
          preview: false,
        };
      } else if (aiAudioDescription && !requested && status == 'completed') {
        return {
          url: `preview/${youtube_id}/${aiAudioDescription._id}`,
          aiDescriptionId: aiAudioDescription._id,
          status: 'completed',
          requested: false,
          preview: true,
        };
      } else if (!aiAudioDescription && requested && status == 'pending') {
        return {
          status: 'pending',
          requested: true,
        };
      } else if (!aiAudioDescription && !requested && status == 'pending') {
        return {
          status: 'pending',
          requested: false,
        };
      }
      return {
        status: status,
        requested: requested,
      };
    } catch (error: any) {
      if (error instanceof Error) {
        logger.error(`Error in aiDescriptionStatusUTIL: ${error.message}`);
        if (error.stack) {
          const lineNumber = error.stack.split('\n')[1].match(/:(\d+):(\d+)/);
          if (lineNumber) {
            logger.error(`Error occurred at line ${lineNumber[1]}`);
          }
        }
      }
      logger.error(`Error in aiDescriptionStatusUTIL: ${error.message}`);
      throw error;
    }
  }

  private async checkIfAudioDescriptionExistsforUser(
    youtubeVideoId: string,
    userId: string,
  ): Promise<null | (IAudioDescription & { _id: mongoose.Types.ObjectId })> {
    const userIdObject = await MongoUsersModel.findById(userId);

    if (!userIdObject) throw new HttpException(409, "User couldn't be found");

    const videoIdStatus = await getYouTubeVideoStatus(youtubeVideoId);

    if (!videoIdStatus) {
      return null;
    }
    const checkIfAudioDescriptionExists = await MongoAudio_Descriptions_Model.findOne({
      video: videoIdStatus._id,
      user: userIdObject._id,
    });

    if (checkIfAudioDescriptionExists) return checkIfAudioDescriptionExists;
    else return null;
  }

  public async getUserAiDescriptionRequests(user_id: string, pageNumber: string, paginate: boolean) {
    if (!user_id) {
      throw new HttpException(400, 'No data provided');
    }

    try {
      const page = parseInt(pageNumber, 10) || 1;
      const perPage = paginate ? 4 : 20;

      // Generate a cache key based on method parameters
      const cacheKey = `ai_requests_${user_id}_${page}_${perPage}`;

      // Try to get from cache first
      const cachedResult = await cacheService.get(cacheKey);
      if (cachedResult) {
        logger.info(`Cache hit for AI description requests: ${cacheKey}`);
        return cachedResult;
      }

      logger.info(`Cache miss for AI description requests: ${cacheKey}`);
      const skipCount = Math.max((page - 1) * perPage, 0);

      const pipeline: PipelineStage[] = [
        // First stage: quick filter by user_id (indexed field)
        { $match: { caption_requests: new ObjectId(user_id) } },

        // Join with videos collection
        {
          $lookup: {
            from: 'videos',
            localField: 'youtube_id',
            foreignField: 'youtube_id',
            as: 'video',
          },
        },

        // Filter out records without video data
        { $match: { 'video.0': { $exists: true } } },

        // Unwind the video array
        { $unwind: '$video' },

        // Lookup AI audio descriptions
        {
          $lookup: {
            from: 'audio_descriptions',
            let: { videoId: '$video._id' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    // Skip an AI draft still waiting for TTS so its id is not exposed early.
                    $and: [{ $eq: ['$video', '$$videoId'] }, { $eq: ['$user', new ObjectId(AI_USER_ID)] }, { $ne: ['$status', AI_DRAFT_PENDING_TTS] }],
                  },
                },
              },
            ],
            as: 'actual_ai_description',
          },
        },

        // Group by ID to deduplicate
        {
          $group: {
            _id: '$_id',
            status: { $first: '$status' },
            audio_description_id: { $first: { $arrayElemAt: ['$actual_ai_description._id', 0] } },
            video: { $first: '$video' },
            youtube_id: { $first: '$youtube_id' },
            has_ai_description: { $first: { $gt: [{ $size: '$actual_ai_description' }, 0] } },
            requestCreatedAt: { $first: { $ifNull: ['$created_at', '$createdAt'] } },
            requestCompletedAt: { $first: '$completed_at' },
          },
        },

        // Project the fields we need
        {
          $project: {
            _id: 1,
            status: 1,
            audio_description_id: 1,
            video_id: '$video._id',
            youtube_video_id: '$video.youtube_id',
            video_name: '$video.title',
            video_length: '$video.duration',
            url: {
              $cond: {
                if: { $and: [{ $eq: ['$status', 'completed'] }, '$has_ai_description'] },
                then: {
                  $concat: ['editor/', '$youtube_id', '/', { $toString: '$audio_description_id' }],
                },
                else: null,
              },
            },
            createdAt: { $ifNull: ['$requestCompletedAt', '$requestCreatedAt'] },
            updatedAt: { $ifNull: ['$requestCompletedAt', '$requestCreatedAt'] },
          },
        },

        // Sort by most recent first
        { $sort: { createdAt: -1 } },

        // Use facet for pagination
        {
          $facet: {
            totalCount: [{ $count: 'count' }],
            paginatedResults: [{ $skip: skipCount }, { $limit: perPage }],
          },
        },

        // Project final result
        {
          $project: {
            total: { $arrayElemAt: ['$totalCount.count', 0] },
            videos: '$paginatedResults',
          },
        },
      ];

      const result = await MongoAICaptionRequestModel.aggregate(pipeline).exec();

      const response = {
        total: result[0]?.total || 0,
        videos: result[0]?.videos || [],
      };

      // Cache the result (5 minutes TTL)
      await cacheService.set(cacheKey, response, 5 * 60 * 1000);

      return response;
    } catch (error) {
      logger.error('Error retrieving user AI description requests:', error);
      throw new HttpException(500, 'Internal server error');
    }
  }

  // Helper method to ensure indexes exist
  private async ensureIndexes() {
    try {
      // Check if indexes exist and create them if they don't
      const aiRequestsIndexes = await MongoAICaptionRequestModel.collection.indexInformation();
      if (!aiRequestsIndexes.caption_requests_1) {
        await MongoAICaptionRequestModel.collection.createIndex({ caption_requests: 1 });
        logger.info('Created index on caption_requests for AICaptionRequests');
      }

      if (!aiRequestsIndexes.youtube_id_1) {
        await MongoAICaptionRequestModel.collection.createIndex({ youtube_id: 1 });
        logger.info('Created index on youtube_id for AICaptionRequests');
      }

      const videosIndexes = await MongoVideosModel.collection.indexInformation();
      if (!videosIndexes.youtube_id_1) {
        await MongoVideosModel.collection.createIndex({ youtube_id: 1 });
        logger.info('Created index on youtube_id for Videos');
      }
    } catch (error) {
      logger.error('Error ensuring indexes:', error);
    }
  }

  // Add these methods to your UserService class

  public async saveVisitedVideosHistory(user_id: string, youtube_id: string, invalidate_cache: boolean) {
    try {
      if (!user_id || !youtube_id) {
        throw new HttpException(400, 'Missing required parameters');
      }

      const userHistory = await MongoHistoryModel.findOne({ user: user_id });

      if (userHistory) {
        // Remove any existing entry of this video
        const filteredVideos = userHistory.visited_videos.filter(video => video.youtube_id !== youtube_id);

        // Add new entry at the beginning with proper structure
        const updatedVideos = [
          {
            youtube_id: youtube_id,
            visited_at: new Date(),
          },
          ...filteredVideos,
        ];

        // Update the document with valid data
        await MongoHistoryModel.findOneAndUpdate(
          { user: user_id },
          {
            $set: { visited_videos: updatedVideos },
          },
          { new: true },
        );

        if (invalidate_cache) {
          await cacheService.invalidateByPrefix(`history_${user_id}`);
        }

        return { success: true, visited_videos: updatedVideos };
      } else {
        // Create new history document
        const newHistory = await MongoHistoryModel.create({
          user: user_id,
          visited_videos: [
            {
              youtube_id: youtube_id,
              visited_at: new Date(),
            },
          ],
        });

        return { success: true, visited_videos: newHistory.visited_videos };
      }
    } catch (error) {
      logger.error('Error saving video history:', error);
      throw error;
    }
  }

  public async getVisitedVideosHistory(user_id: string, pageNumber: string, paginate = true) {
    try {
      if (!user_id) {
        throw new HttpException(400, 'User ID is required');
      }

      const cacheKey = `history_${user_id}_${pageNumber}_${paginate}`;
      const cachedResult = await cacheService.get(cacheKey);
      if (cachedResult) {
        logger.info(`Cache hit for visited videos history: ${cacheKey}`);
        return cachedResult;
      }

      logger.info(`Cache miss for visited videos history: ${cacheKey}`);

      const page = parseInt(pageNumber, 10);
      const perPage = 4;
      const skipCount = Math.max((page - 1) * perPage, 0);

      // Find the user's history and get only the required page of videos
      const userHistory = await MongoHistoryModel.findOne({ user: user_id }).select('visited_videos').slice('visited_videos', [skipCount, perPage]).lean();

      if (!userHistory || !userHistory.visited_videos) {
        return { videos: [], total: 0 };
      }

      // Get total count separately
      const totalCount = await MongoHistoryModel.aggregate([
        { $match: { user: new mongoose.Types.ObjectId(user_id) } },
        { $project: { count: { $size: '$visited_videos' } } },
      ]);

      const total = totalCount[0]?.count || 0;

      // Process videos in parallel
      const enrichedVideos = await Promise.all(
        userHistory.visited_videos.map(async entry => {
          try {
            // First try to get from our DB
            let videoData = await MongoVideosModel.findOne({ youtube_id: entry.youtube_id })
              .select('_id youtube_id title duration created_at updated_at')
              .lean();

            // If not in our DB, get from YouTube and save to DB
            if (!videoData) {
              try {
                const ytVideoData = await getYouTubeVideoStatus(entry.youtube_id);
                if (!ytVideoData) {
                  throw new Error('Video not found on YouTube');
                }

                // Save to our database first
                const newVideo = new MongoVideosModel({
                  youtube_id: ytVideoData.youtube_id,
                  title: ytVideoData.title,
                  duration: ytVideoData.duration,
                  created_at: ytVideoData.created_at || Date.now(),
                  updated_at: ytVideoData.updated_at || Date.now(),
                });

                const savedVideo = await newVideo.save();
                videoData = savedVideo.toObject(); // Convert to plain object
              } catch (ytError) {
                logger.error(`Error fetching YouTube video ${entry.youtube_id}:`, ytError);
                // Remove invalid video from history
                await MongoHistoryModel.updateOne({ user: user_id }, { $pull: { visited_videos: { youtube_id: entry.youtube_id } } });
                return null;
              }
            }

            // Get audio description data
            const audioDescription = await MongoAudio_Descriptions_Model.findOne({ video: videoData._id, status: { $ne: AI_DRAFT_PENDING_TTS } })
              .select('_id status overall_rating_votes_average overall_rating_votes_counter overall_rating_votes_sum')
              .lean();

            return {
              video_id: videoData._id,
              youtube_video_id: videoData.youtube_id,
              video_name: videoData.title,
              video_length: videoData.duration,
              visited_at: entry.visited_at,
              createdAt: videoData.created_at,
              updatedAt: videoData.updated_at,
              audio_description_id: audioDescription?._id || null,
              status: audioDescription?.status || null,
              overall_rating_votes_average: audioDescription?.overall_rating_votes_average || null,
              overall_rating_votes_counter: audioDescription?.overall_rating_votes_counter || null,
              overall_rating_votes_sum: audioDescription?.overall_rating_votes_sum || null,
            };
          } catch (error) {
            logger.error(`Error processing video ${entry.youtube_id}:`, error);
            // Remove invalid video from history
            await MongoHistoryModel.updateOne({ user: user_id }, { $pull: { visited_videos: { youtube_id: entry.youtube_id } } });
            return null;
          }
        }),
      );

      // Filter out null entries (failed videos)
      const validVideos = enrichedVideos.filter((video): video is NonNullable<typeof video> => video !== null);

      await cacheService.set(
        cacheKey,
        {
          videos: validVideos,
          total: Math.max(0, total - (enrichedVideos.length - validVideos.length)),
        },
        5 * 60 * 1000,
      );

      return {
        videos: validVideos,
        total: Math.max(0, total - (enrichedVideos.length - validVideos.length)),
      };
    } catch (error) {
      logger.error('Error fetching video history:', error);
      throw error;
    }
  }

  /**
   * adaptAD: relay a "describe this moment" or spoken question to the AI
   * service (FastAPI, port 8000) and return its plain-text answer.
   */
  public async adaptADGenerateAnswer(adaptADRequest: AdaptADRequestDto): Promise<string> {
    try {
      if (!adaptADRequest || typeof adaptADRequest !== 'object') {
        throw new HttpException(400, 'Request body is required');
      }
      const { youtubeVideoId, question, timeStamp } = adaptADRequest;

      if (typeof youtubeVideoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(youtubeVideoId)) {
        throw new HttpException(400, 'youtubeVideoId must be a valid 11-character YouTube video ID');
      }

      if (timeStamp === undefined || timeStamp === null) {
        throw new HttpException(400, 'youtubeVideoId and timeStamp are required');
      }

      const currentTime = typeof timeStamp === 'number' ? timeStamp : typeof timeStamp === 'string' && timeStamp.trim() !== '' ? Number(timeStamp) : Number.NaN;
      if (!Number.isFinite(currentTime) || currentTime < 0) {
        throw new HttpException(400, 'timeStamp must be a finite, non-negative number');
      }
      if (question !== undefined && typeof question !== 'string') {
        throw new HttpException(400, 'question must be a string');
      }

      const requestBody = {
        video_id: youtubeVideoId,
        question,
        current_time: String(currentTime),
      };

      logger.info(`adaptAD request for ${youtubeVideoId} at ${requestBody.current_time}s`, { question });
      const response = await axios.post(`${AI_SERVICE_URL}/api/info-bot`, requestBody, { timeout: 60000 });

      if (response?.data?.status === 'success' && typeof response.data.response === 'string' && response.data.response.trim()) {
        logger.info(`adaptAD response for ${youtubeVideoId}: ${response.data.response}`);
        return response.data.response;
      }

      logger.warn(`adaptAD: AI service returned no answer for ${youtubeVideoId}`, { data: response?.data });
      throw new HttpException(502, 'AI service returned no description or answer');
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      if (axios.isAxiosError(error) && ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code || '')) {
        logger.error(`adaptAD: AI service request timed out for ${adaptADRequest.youtubeVideoId}`);
        throw new HttpException(504, 'AI service request timed out');
      }
      if (axios.isAxiosError(error)) {
        logger.error(`adaptAD: request to AI service failed: ${error.message}`);
        throw new HttpException(502, 'AI service request failed');
      }
      logger.error(`adaptAD: request to AI service failed: ${error.message}`);
      throw new HttpException(500, 'Request for AI answer failed');
    }
  }
}

export default UserService;
