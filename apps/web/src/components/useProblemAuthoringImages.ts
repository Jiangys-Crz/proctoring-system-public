'use client';

import { useEffect, useRef, useState } from 'react';
import { PROBLEM_IMAGE_LIMITS, type ProblemAuthoringImage } from '@/lib/problem-authoring';

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
type DraftImage = { file: File; url: string };

function imageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function encodeImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取图片，请重新选择'));
    reader.onload = () => {
      const url = typeof reader.result === 'string' ? reader.result : '';
      const separator = url.indexOf(',');
      if (separator === -1) reject(new Error('无法编码图片，请重新选择'));
      else resolve(url.slice(separator + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function useProblemAuthoringImages() {
  const files = useRef(new Map<string, DraftImage>());
  const [previewUrls, setPreviewUrls] = useState<ReadonlyMap<string, string>>(() => new Map());

  useEffect(() => {
    const attached = files.current;
    return () => {
      for (const image of attached.values()) URL.revokeObjectURL(image.url);
      attached.clear();
    };
  }, []);

  async function uploadImage(file: File) {
    const extension = extensions[file.type as keyof typeof extensions];
    if (!extension) throw new Error('题面图片支持 PNG、JPEG 或 WebP');
    if (!file.size || file.size > PROBLEM_IMAGE_LIMITS.perImage) throw new Error('每张题面图片最多 3 MiB');
    const attached = files.current;
    const total = [...attached.values()].reduce((sum, image) => sum + image.file.size, 0);
    if (attached.size >= PROBLEM_IMAGE_LIMITS.count || total + file.size > PROBLEM_IMAGE_LIMITS.total) {
      throw new Error('一次最多添加 12 张图片，总计 6 MiB');
    }
    const name = `image-${imageId()}.${extension}`;
    const url = URL.createObjectURL(file);
    attached.set(name, { file, url });
    setPreviewUrls(current => new Map(current).set(name, url));
    return `file://${name}`;
  }

  function serialize(content: string): Promise<ProblemAuthoringImage[]> {
    const attached = [...files.current].filter(([name]) => content.includes(`file://${name}`));
    return Promise.all(attached.map(async ([name, { file }]) => ({ name, data: await encodeImage(file) })));
  }

  function clear() {
    for (const image of files.current.values()) URL.revokeObjectURL(image.url);
    files.current.clear();
    setPreviewUrls(new Map());
  }

  return { previewUrls, uploadImage, serialize, clear };
}
