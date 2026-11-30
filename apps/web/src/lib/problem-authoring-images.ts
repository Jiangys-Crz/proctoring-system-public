import sharp from 'sharp';
import { z } from 'zod';
import type { ProblemFile } from './native-problem-package';
import { NativeProblemError } from './native-problems';
import { PROBLEM_IMAGE_LIMITS, type ProblemAuthoringImage } from './problem-authoring';
import { createRequestAdmission } from './request-admission';

const imageName = /^image-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp)$/;
const maxEncodedImage = 4 * Math.ceil(PROBLEM_IMAGE_LIMITS.perImage / 3);
const maxPixels = 16_000_000;

export const AuthoringImagesSchema = z.array(z.object({
  name: z.string().regex(imageName, '题面图片名称无效'),
  data: z.string().min(4).max(maxEncodedImage),
})).max(PROBLEM_IMAGE_LIMITS.count).optional();

// Allow the existing draft size plus the base64-encoded image budget.
export const AUTHORING_REQUEST_MAX_BYTES = 16 * 1024 * 1024;
const shared = globalThis as typeof globalThis & { problemCreateAdmission?: ReturnType<typeof createRequestAdmission> };
export const acquireProblemAuthoring = shared.problemCreateAdmission ??= createRequestAdmission(2, 4, 3000);

export async function authoringImageFiles(images: ProblemAuthoringImage[] = []): Promise<ProblemFile[]> {
  const names = new Set<string>();
  let inputBytes = 0;
  let outputBytes = 0;
  const files: ProblemFile[] = [];
  for (const { name, data } of images) {
    const extension = imageName.exec(name)?.[1];
    if (!extension || names.has(name)) throw new NativeProblemError('题面图片名称无效或重复');
    names.add(name);
    const input = Buffer.from(data, 'base64');
    if (!input.length || input.toString('base64') !== data) throw new NativeProblemError('题面图片内容无效');
    inputBytes += input.length;
    if (input.length > PROBLEM_IMAGE_LIMITS.perImage || inputBytes > PROBLEM_IMAGE_LIMITS.total) {
      throw new NativeProblemError('题面图片每张不能超过 3 MiB，单次保存合计不能超过 6 MiB', 413);
    }

    let content: Buffer;
    try {
      const format = extension === 'png' ? 'png' : extension === 'webp' ? 'webp' : 'jpeg';
      const decoder = sharp(input, { limitInputPixels: maxPixels, failOn: 'warning' });
      const { format: detectedFormat, width, height, pages } = await decoder.metadata();
      if (detectedFormat !== format || !width || !height || width > 8192 || height > 8192 || width * height > maxPixels || (pages || 1) !== 1) {
        throw new Error('Invalid image');
      }
      content = await decoder.rotate().toFormat(format).toBuffer();
    } catch {
      throw new NativeProblemError('题面图片无法解码、格式不匹配或尺寸过大，请使用静态 PNG、JPEG 或 WebP');
    }
    outputBytes += content.length;
    if (content.length > PROBLEM_IMAGE_LIMITS.perImage || outputBytes > PROBLEM_IMAGE_LIMITS.total) {
      throw new NativeProblemError('处理后的题面图片超过保存上限，请缩小图片后再试', 413);
    }
    files.push({ name, content, scope: 'public' });
  }
  return files;
}
