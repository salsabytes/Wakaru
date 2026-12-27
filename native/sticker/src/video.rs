use std::io::Cursor;

use image::imageops::FilterType;
use image::RgbaImage;
use mp4::{MediaType, Mp4Reader};
use openh264::decoder::{DecodedYUV, Decoder, DecoderConfig, Flush};
use openh264::formats::YUVSource;
use openh264::OpenH264API;
use webp_animation::prelude::*;

const SIZE: u32 = 512;
const MAX_FRAMES: usize = 240;
const MAX_DURATION_MS: u32 = 10_000;
const TARGET_FPS: u32 = 24;
pub(crate) const DEFAULT_MAX_BYTES: usize = 500 * 1024;

pub fn convert_video(data: &[u8], output: &str, max_ms: Option<u32>, max_bytes: usize) -> Result<(), Box<dyn std::error::Error>> {
  // a caller-trimmed sticker (sound stickers: the picture must end with the
  // sound) can only shorten, never lengthen, the default
  let limit = max_ms.map_or(MAX_DURATION_MS, |ms| ms.clamp(200, MAX_DURATION_MS));
  let mut mp4 = Mp4Reader::read_header(Cursor::new(data), data.len() as u64)?;

  let track = mp4
    .tracks()
    .values()
    .find(|t| matches!(t.media_type(), Ok(MediaType::H264)))
    .ok_or("no H.264 video track found")?;

  let track_id = track.track_id();
  let total_raw = track.duration().as_millis() as u32;
  let total_ms = total_raw.clamp(1, limit);
  let sample_count = track.sample_count();
  let cap = if total_raw > limit {
    ((sample_count as u64 * limit as u64) / total_raw as u64).max(1) as u32
  } else {
    sample_count
  };

  let avc1 = track
    .trak
    .mdia
    .minf
    .stbl
    .stsd
    .avc1
    .as_ref()
    .ok_or("no avc1 sample entry")?;
  let avcc = &avc1.avcc;
  let length_size = avcc.length_size_minus_one + 1;
  let sps: Vec<Vec<u8>> = avcc.sequence_parameter_sets.iter().map(|s| s.bytes.clone()).collect();
  let pps: Vec<Vec<u8>> = avcc.picture_parameter_sets.iter().map(|p| p.bytes.clone()).collect();

  let target_frames = (((total_ms as u64 * TARGET_FPS as u64) + 500) / 1000)
    .min(MAX_FRAMES as u64)
    .max(1) as usize;
  // Sample source frames evenly; integer strides cut a 30 fps clip to 15 fps.
  let selected = sample_indices(cap as usize, target_frames);

  let mut decoder = Decoder::with_api_config(
    OpenH264API::from_source(),
    DecoderConfig::new().flush_after_decode(Flush::NoFlush),
  )?;
  let mut buffer = Vec::new();
  let mut frames: Vec<RgbaImage> = Vec::with_capacity(target_frames);
  let mut decoded_count = 0usize;
  let mut next_selected = 0usize;
  let mut done = false;

  for i in 1..=cap {
    let Some(sample) = mp4.read_sample(track_id, i)? else {
      continue;
    };
    avc_to_annex_b(&sample.bytes, length_size, &sps, &pps, &mut buffer);
    let Ok(Some(img)) = decoder.decode(&buffer) else {
      continue;
    };
    if selected.get(next_selected) == Some(&decoded_count) {
      next_selected += 1;
      if let Some(canvas) = yuv_to_512(&img) {
        frames.push(canvas);
      }
      if frames.len() >= target_frames || next_selected >= selected.len() {
        done = true;
        break;
      }
    }
    decoded_count += 1;
  }

  // Drain pictures still buffered by B-frames.
  if !done {
    if let Ok(rest) = decoder.flush_remaining() {
      for img in rest {
        if frames.len() >= target_frames || next_selected >= selected.len() {
          break;
        }
        if selected.get(next_selected) == Some(&decoded_count) {
          next_selected += 1;
          if let Some(canvas) = yuv_to_512(&img) {
            frames.push(canvas);
          }
        }
        decoded_count += 1;
      }
    }
  }

  if frames.is_empty() {
    return Err("no decodable frames".into());
  }

  write_animated(&frames, total_ms, output, max_bytes)
}

/// Evenly spaced frame indices, including the first and last frame.
pub(crate) fn sample_indices(total: usize, wanted: usize) -> Vec<usize> {
  if total == 0 {
    return Vec::new();
  }
  let n = wanted.max(1).min(total);
  if n == total {
    return (0..total).collect();
  }
  if n == 1 {
    return vec![0];
  }
  (0..n)
    .map(|k| (k * (total - 1) + (n - 1) / 2) / (n - 1))
    .collect()
}

/// Spread frame start times evenly over `total_ms`.
pub(crate) fn frame_timestamps(total_ms: u32, frames: usize) -> Vec<u32> {
  if frames == 0 {
    return Vec::new();
  }
  let total = total_ms.max(1) as u64;
  let n = frames as u64;
  (0..n)
    .map(|j| ((j * total + n / 2) / n) as u32)
    .collect()
}

fn yuv_to_512(img: &DecodedYUV<'_>) -> Option<RgbaImage> {
  let (fw, fh) = img.dimensions();
  let mut rgb_buf = fw.checked_mul(fh).and_then(|n| n.checked_mul(3)).map(|n| vec![0u8; n])?;
  img.write_rgb8(&mut rgb_buf);
  frame_to_512(&rgb_buf, fw as u32, fh as u32)
}

fn avc_to_annex_b(sample: &[u8], length_size: u8, sps: &[Vec<u8>], pps: &[Vec<u8>], out: &mut Vec<u8>) {
  out.clear();
  let mut i = 0;
  let ls = length_size as usize;
  let mut first_idr = true;
  while i + ls <= sample.len() {
    let mut n: usize = 0;
    for _ in 0..ls {
      n = (n << 8) | sample[i] as usize;
      i += 1;
    }
    if n == 0 || i + n > sample.len() {
      break;
    }
    let nal = &sample[i..i + n];
    i += n;
    if nal[0] & 0x1f == 5 && first_idr {
      first_idr = false;
      for s in sps {
        out.extend_from_slice(&[0, 0, 1]);
        out.extend_from_slice(s);
      }
      for p in pps {
        out.extend_from_slice(&[0, 0, 1]);
        out.extend_from_slice(p);
      }
    }
    out.extend_from_slice(&[0, 0, 1]);
    out.extend_from_slice(nal);
  }
}

fn frame_to_512(rgb: &[u8], w: u32, h: u32) -> Option<RgbaImage> {
  let img = image::RgbImage::from_raw(w, h, rgb.to_vec())?;
  Some(rgba_to_512(&image::DynamicImage::ImageRgb8(img).to_rgba8()))
}

pub(crate) fn rgba_to_512(img: &RgbaImage) -> RgbaImage {
  let (w, h) = (img.width(), img.height());
  let scale = SIZE as f32 / w.max(h) as f32;
  let (nw, nh) = (((w as f32 * scale) as u32).max(1), ((h as f32 * scale) as u32).max(1));
  let resized = image::imageops::resize(img, nw, nh, FilterType::Triangle);
  let mut canvas = RgbaImage::from_pixel(SIZE, SIZE, image::Rgba([0, 0, 0, 0]));
  image::imageops::overlay(&mut canvas, &resized, ((SIZE - nw) / 2) as i64, ((SIZE - nh) / 2) as i64);
  canvas
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn portrait_fills_height_with_transparent_sides() {
    let rgb = vec![255u8; (360 * 640 * 3) as usize];
    let c = frame_to_512(&rgb, 360, 640).unwrap();
    assert_eq!(c.dimensions(), (SIZE, SIZE));
    assert_eq!(c.get_pixel(0, SIZE / 2)[3], 0);
    assert_eq!(c.get_pixel(SIZE / 2, SIZE / 2)[3], 255);
  }

  #[test]
  fn small_landscape_upscales_to_fill_width() {
    let rgb = vec![255u8; (320 * 240 * 3) as usize];
    let c = frame_to_512(&rgb, 320, 240).unwrap();
    assert_eq!(c.dimensions(), (SIZE, SIZE));
    assert_eq!(c.get_pixel(0, 0)[3], 0);
    assert_eq!(c.get_pixel(SIZE / 2, SIZE / 2)[3], 255);
  }

  #[test]
  fn samples_spread_across_the_clip_instead_of_halving_fps() {
    let picked = sample_indices(150, 120);
    assert_eq!(picked.len(), 120, "30 fps 5 s should keep 120 frames at 24 fps");
    assert_eq!(picked[0], 0);
    assert_eq!(picked[119], 149);
    assert!(picked.windows(2).all(|w| w[1] > w[0]));
    assert_eq!(sample_indices(90, 120), (0..90).collect::<Vec<_>>());
  }

  #[test]
  fn frame_timestamps_keep_a_steady_fps_and_the_full_duration() {
    let ts = frame_timestamps(5000, 120);
    assert_eq!(ts.len(), 120);
    assert_eq!(ts[0], 0);
    assert_eq!(ts[119], 4958);
    assert_eq!(5000 - ts[119], 42);
    assert!(
      ts.windows(2).all(|w| matches!(w[1] - w[0], 41 | 42)),
      "24 fps timestamps must stay at 41/42 ms steps"
    );
  }

  #[test]
  fn ten_second_clip_keeps_24_fps() {
    let picked = sample_indices(300, 240);
    assert_eq!(picked.len(), 240);
    assert_eq!(picked[0], 0);
    assert_eq!(picked[239], 299);
    let ts = frame_timestamps(10_000, 240);
    assert_eq!(ts.len(), 240);
    assert_eq!(ts[0], 0);
    assert_eq!(10_000 - ts[239], 42);
    assert!(ts.windows(2).all(|w| matches!(w[1] - w[0], 41 | 42)));
  }
}

// Lower quality before dropping frames, so motion stays at 24 fps as long as possible.
const ENCODE_ATTEMPTS: &[(usize, f32)] = &[
  (1, 70.0),
  (1, 55.0),
  (1, 45.0),
  (1, 35.0),
  (1, 25.0),
  (1, 20.0),
  (1, 15.0),
  (1, 10.0),
  (2, 50.0),
  (2, 40.0),
  (2, 30.0),
  (3, 45.0),
  (3, 35.0),
  (3, 25.0),
  (4, 40.0),
  (4, 30.0),
  (6, 35.0),
  (6, 25.0),
  (8, 30.0),
  (8, 20.0),
];

pub(crate) fn write_animated(frames: &[RgbaImage], total_ms: u32, output: &str, max_bytes: usize) -> Result<(), Box<dyn std::error::Error>> {
  let total = total_ms.max(100);
  let timestamps = frame_timestamps(total, frames.len());
  write_animated_at(frames, &timestamps, total, output, max_bytes)
}

pub(crate) fn write_animated_at(
  frames: &[RgbaImage],
  timestamps: &[u32],
  total_ms: u32,
  output: &str,
  max_bytes: usize,
) -> Result<(), Box<dyn std::error::Error>> {
  if frames.is_empty() {
    return Err("no frames to encode".into());
  }
  let total = total_ms.max(100);
  for &(stride, quality) in ENCODE_ATTEMPTS {
    let indices: Vec<usize> = (0..frames.len()).step_by(stride).collect();
    let kept_ts = if stride == 1 && timestamps.len() == frames.len() {
      timestamps.to_vec()
    } else {
      frame_timestamps(total, indices.len())
    };
    let options = EncoderOptions {
      encoding_config: Some(EncodingConfig::new_lossy(quality)),
      ..Default::default()
    };
    let mut encoder = Encoder::new_with_options((SIZE, SIZE), options)?;
    for (&idx, &ts) in indices.iter().zip(&kept_ts) {
      encoder.add_frame(frames[idx].as_raw(), ts as i32)?;
    }
    let done = encoder.finalize(total as i32)?;
    if done.as_ref().len() <= max_bytes {
      std::fs::write(output, done.as_ref())?;
      return Ok(());
    }
  }
  Err(format!("animated sticker too large after compression ({} frames, {}ms)", frames.len(), total).into())
}
