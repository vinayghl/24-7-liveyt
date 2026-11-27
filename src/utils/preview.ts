import type { VideoAsset } from '../types/streaming';
import { apiUrl } from './backendUrl';

export function isWebNativeVideo(video: VideoAsset): boolean {
  const lowerName = video.originalName.toLowerCase();
  const isMkv =
    lowerName.endsWith('.mkv') || video.storedFilename.toLowerCase().endsWith('.mkv');
  if (isMkv) return false;

  const vCodec = (video.videoCodec || '').toLowerCase();
  if (vCodec !== 'h264' && vCodec !== 'avc1') {
    return false;
  }

  if (!video.hasAudio) return true;
  const aCodec = (video.audioCodec || '').toLowerCase();
  return aCodec === 'aac' || aCodec === 'mp3' || aCodec === 'mp4a';
}

export function getVideoPreviewUrl(video: VideoAsset, forceTranscode: boolean): string {
  if (forceTranscode || !isWebNativeVideo(video)) {
    return apiUrl(`/api/videos/${video.id}/preview`);
  }
  return apiUrl(`/api/videos/${video.id}/content`);
}
