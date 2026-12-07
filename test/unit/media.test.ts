import { describe, expect, it } from 'vitest';
import {
  MEDIA_RE,
  contentKey,
  downloadedPrefixes,
  fileNameFor,
  isUpload,
  type MediaTile,
  mediaUrl,
  newTiles,
  tileUrl,
} from '../../src/flow/media.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('media addresses', () => {
  const token = 'AB-nOUYQkX1GUtM_4G1zyBcPqPzUAPttiWAHf3ZmTigl2YUoGKmPEov85c7kkwpcuhVh';

  it('extracts the tile address whatever option suffix it carries', () => {
    for (const src of [
      `https://flow.google.com/asb/${token}`,
      `https://flow.google.com/asb/${token}=s512-rw`,
      `https://flow.google.com/asb/${token}=mm,22,15`,
    ]) {
      expect(MEDIA_RE.exec(src)?.[1]).toBe(token);
    }
  });

  it('ignores unrelated URLs', () => {
    expect(MEDIA_RE.exec('https://flow.google.com/project/abc')).toBeNull();
    expect(MEDIA_RE.exec('blob:https://flow.google.com/1234')).toBeNull();
  });

  it('asks a tile address for the original of its kind', () => {
    const url = `https://flow.google.com/asb/${token}`;
    expect(tileUrl({ index: 0, kind: 'video', title: 't', url })).toBe(`${url}=mm,22,15`);
    expect(tileUrl({ index: 1, kind: 'image', title: 't', url })).toBe(`${url}=s0`);
  });

  it('tells an uploaded reference from a generation by its title', () => {
    const url = 'https://flow.google.com/asb/x';
    expect(isUpload({ index: 0, kind: 'image', title: 'P01.png', url })).toBe(true);
    expect(isUpload({ index: 0, kind: 'image', title: 'photo.JPEG ', url })).toBe(true);
    expect(isUpload({ index: 0, kind: 'image', title: 'Woman looking at smartphone', url })).toBe(false);
  });

  it('addresses a media uuid through the redirect endpoint', () => {
    const uuid = '3d2c4b1a-9f8e-4d7c-b6a5-0f1e2d3c4b5a';
    expect(mediaUrl(uuid)).toBe(`https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=${uuid}`);
  });

  it('identifies media by the bytes, so the same clip keeps its name', () => {
    const key = contentKey(Buffer.from('clip'));
    expect(key).toMatch(/^[a-f0-9]{8}$/);
    expect(contentKey(Buffer.from('clip'))).toBe(key);
    expect(contentKey(Buffer.from('other'))).not.toBe(key);
    expect(fileNameFor(key, 'job1')).toBe(`flow_${key}_job1`);
  });

  it('reads already-downloaded ids from an output dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-media-'));
    fs.writeFileSync(path.join(dir, 'flow_3d2c4b1a_job1.mp4'), '');
    fs.writeFileSync(path.join(dir, 'other.mp4'), '');
    expect([...downloadedPrefixes(dir)]).toEqual(['3d2c4b1a']);
    expect(downloadedPrefixes(path.join(dir, 'missing')).size).toBe(0);
  });
});

describe('newTiles', () => {
  const tile = (i: number, uuid?: string): MediaTile => ({
    index: i,
    kind: uuid ? 'image' : 'video',
    title: `t${i}`,
    url: `https://flow.google.com/asb/token${i}xxxxxxxxxxxxxxxxxxxx`,
    ...(uuid ? { uuid } : {}),
  });

  it('finds a fresh image by id even when the capped grid keeps the same count', () => {
    const before = Array.from({ length: 72 }, (_, i) => tile(i, `id-${i}`));
    const after = [tile(0, 'id-new'), ...before.slice(0, 71)];
    expect(newTiles(after, { baseline_tiles: 72 }).length).toBe(0);
    expect(newTiles(after, { baseline_tiles: 72, baseline_ids: before.map((t) => t.uuid ?? '') })).toEqual([after[0]]);
  });

  it('ignores older tiles that render at the end of the grid after the baseline', () => {
    const before = [tile(0, 'id-a'), tile(1, 'id-b')];
    const after = [tile(0, 'id-new'), ...before, tile(3, 'id-old-1'), tile(4, 'id-old-2')];
    expect(newTiles(after, { baseline_tiles: 2, baseline_ids: ['id-a', 'id-b'] })).toEqual([after[0]]);
  });

  it('falls back to the count for video tiles, which carry no id', () => {
    const after = [tile(0), tile(1), tile(2)];
    expect(newTiles(after, { baseline_tiles: 2 })).toEqual([after[0]]);
    expect(newTiles(after, { baseline_tiles: 3 })).toEqual([]);
  });
});
