use std::io::Cursor;

use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, RgbaImage};

use super::video::{frame_timestamps, rgba_to_512, write_animated_at};

const MAX_DURATION_MS: u64 = 10_000;
const TARGET_FPS: u64 = 24;
const MAX_FRAMES: usize = 240;
// decode cap: headroom for stride sampling, bounds time/RAM on hostile gifs
const DECODE_CAP: usize = MAX_FRAMES * 4;

pub fn convert_gif(data: &[u8], output: &str, max_bytes: usize) -> Result<(), Box<dyn std::error::Error>> {
  let decoder = GifDecoder::new(Cursor::new(data))?;
  // Frame and its start time in ms.
  let mut frames: Vec<(RgbaImage, u32)> = Vec::new();
  let mut elapsed: u64 = 0;
  for item in decoder.into_frames().take(DECODE_CAP) {
    let frame = item?;
    let (n, d) = frame.delay().numer_denom_ms();
    // 0 delay = render ASAP in browsers; default to 100ms like they do
    let ms = if n == 0 { 100 } else { (n as u64 / d.max(1) as u64).clamp(10, 2000) };
    let remaining = MAX_DURATION_MS.saturating_sub(elapsed);
    if remaining == 0 {
      break;
    }
    let start = elapsed as u32;
    let delay = ms.min(remaining) as u32;
    frames.push((rgba_to_512(&frame.into_buffer()), start));
    elapsed += delay as u64;
    if elapsed >= MAX_DURATION_MS {
      break;
    }
  }
  if frames.is_empty() {
    return Err("no decodable frames".into());
  }

  let total = elapsed.min(MAX_DURATION_MS) as u32;
  let target = ((((total as u64 * TARGET_FPS) + 500) / 1000).min(MAX_FRAMES as u64).max(1)) as usize;
  if frames.len() <= target {
    // Already at or below 24 fps: keep the original timing.
    let starts: Vec<u32> = frames.iter().map(|(_, start)| *start).collect();
    let imgs: Vec<RgbaImage> = frames.into_iter().map(|(img, _)| img).collect();
    return write_animated_at(&imgs, &starts, total, output, max_bytes);
  }

  // Fast GIF: sample to the 24 fps grid and keep the original duration.
  let grid = frame_timestamps(total, target);
  let mut picked_idx = Vec::with_capacity(target);
  let mut picked_ts = Vec::with_capacity(target);
  let mut last_idx = usize::MAX;
  for ts in grid {
    let idx = frames
      .partition_point(|(_, start)| *start <= ts)
      .saturating_sub(1);
    if idx != last_idx {
      picked_idx.push(idx);
      picked_ts.push(ts);
      last_idx = idx;
    }
  }
  let mut slots: Vec<Option<RgbaImage>> = frames.into_iter().map(|(img, _)| Some(img)).collect();
  let imgs: Vec<RgbaImage> = picked_idx
    .into_iter()
    .map(|i| slots[i].take().expect("selected GIF frame"))
    .collect();
  write_animated_at(&imgs, &picked_ts, total, output, max_bytes)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::video::DEFAULT_MAX_BYTES;

  fn sample_gif() -> Vec<u8> {
    let mut buf = Vec::new();
    {
      let mut enc = image::codecs::gif::GifEncoder::new(&mut buf);
      for c in [[255u8, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]] {
        let img = RgbaImage::from_pixel(8, 8, image::Rgba(c));
        let frame =
          image::Frame::from_parts(img, 0, 0, image::Delay::from_numer_denom_ms(100, 1));
        enc.encode_frame(frame).unwrap();
      }
    }
    buf
  }

  #[test]
  fn gif_magic_detected() {
    assert!(super::super::is_gif(&sample_gif()));
    assert!(!super::super::is_gif(b"RIFF....WEBP"));
  }

  fn anim_stats(bytes: &[u8]) -> (usize, u32) {
    let mut i = 12usize;
    let mut frames = 0usize;
    let mut total = 0u32;
    while i + 8 <= bytes.len() {
      let size = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().unwrap()) as usize;
      if i + 8 + size > bytes.len() {
        break;
      }
      if &bytes[i..i + 4] == b"ANMF" && size >= 16 {
        frames += 1;
        total += u32::from_le_bytes([bytes[i + 20], bytes[i + 21], bytes[i + 22], 0]);
      }
      i += 8 + size + (size & 1);
    }
    (frames, total)
  }

  #[test]
  fn animated_gif_converts_to_webp() {
    let data = sample_gif();
    let out = std::env::temp_dir().join(format!("wakaru-test-{}.webp", std::process::id()));
    convert_gif(&data, out.to_str().unwrap(), DEFAULT_MAX_BYTES).unwrap();
    let bytes = std::fs::read(&out).unwrap();
    std::fs::remove_file(&out).ok();
    assert!(&bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP");
    assert!(bytes.len() < 500 * 1024);
    let (frames, total) = anim_stats(&bytes);
    assert_eq!(frames, 3);
    assert_eq!(total, 300);
  }

  #[test]
  fn fast_gif_keeps_its_full_duration_and_smooth_frame_count() {
    let mut buf = Vec::new();
    {
      let mut enc = image::codecs::gif::GifEncoder::new(&mut buf);
      for i in 0..20u32 {
        let img = RgbaImage::from_fn(8, 8, |x, y| {
          let on = (x * 3 + y * 5 + i) % 5 < 2;
          image::Rgba(if on { [255, 255, 255, 255] } else { [0, 0, 0, 255] })
        });
        let frame =
          image::Frame::from_parts(img, 0, 0, image::Delay::from_numer_denom_ms(30, 1));
        enc.encode_frame(frame).unwrap();
      }
    }
    let out = std::env::temp_dir().join(format!("wakaru-test-fast-{}.webp", std::process::id()));
    convert_gif(&buf, out.to_str().unwrap(), DEFAULT_MAX_BYTES).unwrap();
    let bytes = std::fs::read(&out).unwrap();
    std::fs::remove_file(&out).ok();
    let (frames, total) = anim_stats(&bytes);
    assert_eq!(total, 600, "20 x 30 ms GIF must stay 0.6 s long");
    assert!(frames >= 12, "fast GIF should keep roughly its 24 fps grid, got {frames}");
  }
}
