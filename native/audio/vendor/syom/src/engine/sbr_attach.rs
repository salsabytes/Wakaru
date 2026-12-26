//! Per-element SBR state, keyed by `(kind, tag)` like [`super::fb_pool`].
//!
//! A FIL `EXT_SBR_DATA` payload attaches to the preceding SCE/CPE/LFE.
//! Each identity keeps its own QMF/header history. Speech downmix runs
//! after HE reconstruction.
//!
//! Header lifecycle (TASK-39 / F14):
//! - Delayed first header: HE declared, no FIL → 2× upsample (no SBR data).
//! - First SBR payload must carry `bs_header_flag=1`; a clear flag with no
//!   prior header is an error, not LC success.
//! - Legal geometry change resets band tables (`SbrHeader::band_geometry_changed`).
//! - A missing FIL after HE is active upsamples and keeps QMF history.
//! - Malformed/truncated SBR side info falls back to 2x upsampled AAC core.

use super::bits::BitReader;
use super::channel_map::{ElemKind, Element, PlaneMap, mono_mix, reorder};
use super::error::{Error, Result};
use super::extension_payload::{ExtensionPayload, ExtensionPayloadOrSbr};
use super::raw_data_block::IdSynEle;
use super::sbr_decoder::SbrDecoder;
use super::sbr_extension::SbrExtensionData;
use super::sbr_header::SbrHeader;

#[derive(Debug)]
struct Slot {
    kind: ElemKind,
    tag: u8,
    seen: bool,
    dec: SbrDecoder,
    hdr: Option<SbrHeader>,
}

#[derive(Debug, Default)]
pub(crate) struct SbrPool {
    slots: Vec<Slot>,
    recycled: Option<Box<SbrExtensionData>>,
}

impl SbrPool {
    pub(crate) fn begin_frame(&mut self) {
        for s in &mut self.slots {
            s.seen = false;
        }
    }

    pub(crate) fn retain_seen(&mut self) {
        self.slots.retain(|s| s.seen);
    }

    /// Drop SBR/PS instances and headers; keep `Vec` capacity.
    pub(crate) fn reset(&mut self) {
        self.slots.clear();
        self.recycled = None;
    }

    pub(crate) fn prev_header(&self, kind: ElemKind, tag: u8) -> Option<SbrHeader> {
        self.slots
            .iter()
            .find(|s| s.kind == kind && s.tag == tag)
            .and_then(|s| s.hdr)
    }

    fn slot(&mut self, kind: ElemKind, tag: u8, fs_sbr: u32) -> Result<&mut Slot> {
        if let Some(i) = self
            .slots
            .iter()
            .position(|s| s.kind == kind && s.tag == tag)
        {
            self.slots[i].seen = true;
            return Ok(&mut self.slots[i]);
        }
        let n_ch = if kind == ElemKind::Cpe { 2 } else { 1 };
        self.slots.push(Slot {
            kind,
            tag,
            seen: true,
            dec: SbrDecoder::new(fs_sbr, n_ch)?,
            hdr: None,
        });
        let i = self.slots.len() - 1;
        Ok(&mut self.slots[i])
    }
}

pub(crate) fn ingest_fil(
    br: &mut BitReader<'_>,
    cnt: u32,
    last_elem: Option<(ElemKind, u8)>,
    fs_sbr: u32,
    pool: &mut SbrPool,
    pending: &mut Vec<((ElemKind, u8), Box<SbrExtensionData>)>,
    sbr_active: &mut bool,
) -> Result<()> {
    if cnt == 0 {
        // fill_element()'s `while (cnt > 0)` loop never runs: a
        // zero-count FIL carries no extension_payload (ISO/IEC
        // 14496-3 §4.4.2.7; lavc's TYPE_FIL arm loops the same way).
        // Seen in the wild: GPAC-muxed Akamai BBB DASH HE-AAC.
        return Ok(());
    }
    // EXT_FILL has no value constraints and contributes no side information.
    // Consume it directly: the structured parser retains opaque padding in a
    // Vec for roundtripping, which would allocate on every padded LC frame.
    // Peek on a copy so all other extensions keep their existing validation.
    let mut peek = *br;
    let ext_type = peek.read(4)?;
    if ext_type == 0 {
        let bits = cnt.checked_mul(8).ok_or(Error::ExtensionPayloadInvalid)? - 4;
        *br = peek;
        return br.skip(bits);
    }
    // EXT_SBR_DATA (13) / EXT_SBR_DATA_CRC (14). Mark HE-AAC even if parsing
    // fails, so a skipped frame cannot change the output rate later.
    let is_sbr = matches!(ext_type, 0x0d | 0x0e);
    let start = br.bit_position();
    let need = u64::from(cnt).saturating_mul(8);
    let start_br = *br;
    let id_aac = match last_elem {
        Some((ElemKind::Cpe, _)) => IdSynEle::Cpe,
        _ => IdSynEle::Sce,
    };
    let prev = last_elem.and_then(|(k, t)| pool.prev_header(k, t));
    // Parse on a copy so bad SBR data can be skipped cleanly.
    let mut sub = start_br;
    let parsed =
        ExtensionPayload::parse_with_sbr(&mut sub, cnt, id_aac, fs_sbr, prev, &mut pool.recycled);
    let attach_res = match parsed {
        Ok(ExtensionPayloadOrSbr::Sbr(ext)) => {
            *br = sub;
            attach(last_elem, pending, ext)
        }
        Ok(_) => {
            *br = sub;
            Ok(())
        }
        Err(e) if recoverable_sbr(e) => {
            // Ignore invalid SBR side info; core audio still plays.
            if is_sbr {
                *sbr_active = true;
            }
            *br = start_br;
            let _ = br.skip(need as u32);
            return Ok(());
        }
        Err(e) => {
            *br = start_br;
            let _ = br.skip(need as u32);
            return Err(e);
        }
    };
    let used = br.bit_position().saturating_sub(start);
    if attach_res.is_err() || used < need {
        // Unattached or duplicate SBR: skip it and keep the core frame.
        if attach_res.is_err() {
            if is_sbr {
                *sbr_active = true;
            }
            *br = start_br;
            let _ = br.skip(need as u32);
            return Ok(());
        }
        let _ = br.skip((need - used) as u32);
    }
    attach_res
}

fn recoverable_sbr(e: Error) -> bool {
    matches!(
        e,
        Error::UnexpectedEnd
            | Error::SbrQmfInvalid
            | Error::SbrFreqBandInvalid
            | Error::SbrGridInvalid
            | Error::SbrHuffInvalid
            | Error::PsDataInvalid
            | Error::ExtensionPayloadInvalid
            | Error::UnsupportedExtensionSbr(_)
    )
}

fn attach(
    last: Option<(ElemKind, u8)>,
    pending: &mut Vec<((ElemKind, u8), Box<SbrExtensionData>)>,
    ext: Box<SbrExtensionData>,
) -> Result<()> {
    let key = last.ok_or(Error::Format("SBR without channel element"))?;
    if pending.iter().any(|(k, _)| *k == key) {
        return Err(Error::Format("duplicate SBR extension"));
    }
    pending.push((key, ext));
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_and_layout(
    pool: &mut SbrPool,
    elems: &[Element],
    planar: &mut Vec<Vec<f32>>,
    sample_rate: u32,
    sbr_out_rate: Option<u32>,
    pending: &mut Vec<((ElemKind, u8), Box<SbrExtensionData>)>,
    sbr_active: &mut bool,
    mix_down_mono: bool,
    order: Option<&[PlaneMap]>,
) -> Result<u32> {
    if !pending.is_empty() {
        *sbr_active = true;
    }
    if !*sbr_active || planar.is_empty() {
        return Ok(sample_rate);
    }
    let fs_sbr = match sbr_out_rate {
        Some(out) if out == sample_rate => {
            layout(planar, order, mix_down_mono, false);
            return Ok(sample_rate);
        }
        Some(out) if out == sample_rate.saturating_mul(2) => out,
        Some(_) => return Err(Error::Format("SBR output rate must be 1x or 2x core")),
        None => sample_rate.saturating_mul(2),
    };

    let lone_ok = elems.len() == 1;
    let mut out: Vec<Vec<f32>> = Vec::new();
    let mut out_n = 0usize;
    let mut fallback = false;
    for e in elems {
        let ext = take_pending(pending, (e.kind, e.tag));
        match process_element(pool, e, planar, fs_sbr, ext, lone_ok, &mut out, &mut out_n) {
            Ok(()) => {}
            Err(err) if recoverable_sbr(err) => {
                fallback = true;
                break;
            }
            Err(err) => return Err(err),
        }
    }

    if fallback {
        // SBR DSP failed: reset and output upsampled core at the same rate.
        out.clear();
        out_n = 0;
        for e in elems {
            upsample_element(pool, e, planar, fs_sbr, lone_ok, &mut out, &mut out_n)?;
        }
    }

    *planar = out;
    let lone = out_n == 1;
    layout(planar, order, mix_down_mono, lone);
    if !mix_down_mono && out_n > 0 {
        let want = if lone && planar.len() >= 2 { 2 } else { out_n };
        if planar.len() > want {
            planar.truncate(want);
        }
    }
    Ok(fs_sbr)
}

#[allow(clippy::too_many_arguments)]
fn process_element(
    pool: &mut SbrPool,
    e: &Element,
    planar: &[Vec<f32>],
    fs_sbr: u32,
    ext: Option<Box<SbrExtensionData>>,
    lone_ok: bool,
    out: &mut Vec<Vec<f32>>,
    out_n: &mut usize,
) -> Result<()> {
    let n = e.planes();
    if e.plane + n > planar.len() {
        return Err(Error::Format("SBR element plane missing"));
    }
    let (n_out, ext) = {
        let slot = pool.slot(e.kind, e.tag, fs_sbr)?;
        match n {
            1 => slot.dec.fill_core_f32(&[planar[e.plane].as_slice()])?,
            2 => slot.dec.fill_core_f32(&[
                planar[e.plane].as_slice(),
                planar[e.plane + 1].as_slice(),
            ])?,
            _ => return Err(Error::Format("SBR element plane missing")),
        };
        let n_out = match ext.as_deref() {
            Some(ext) => {
                slot.hdr = Some(ext.header);
                slot.dec.process_prepared(ext)?
            }
            None => slot.dec.upsample_prepared()?,
        };
        if n_out != n && !(lone_ok && n == 1 && n_out == 2) {
            return Err(Error::Format("SBR plane count mismatch"));
        }
        write_element(out, e.plane, n_out, &slot.dec);
        (n_out, ext)
    };
    if let Some(b) = ext {
        pool.recycled = Some(b);
    }
    *out_n = e.plane + n_out;
    Ok(())
}

fn upsample_element(
    pool: &mut SbrPool,
    e: &Element,
    planar: &[Vec<f32>],
    fs_sbr: u32,
    lone_ok: bool,
    out: &mut Vec<Vec<f32>>,
    out_n: &mut usize,
) -> Result<()> {
    let n = e.planes();
    if e.plane + n > planar.len() {
        return Err(Error::Format("SBR element plane missing"));
    }
    let n_out = {
        let slot = pool.slot(e.kind, e.tag, fs_sbr)?;
        let hdr = slot.hdr;
        let n_ch = if e.kind == ElemKind::Cpe { 2 } else { 1 };
        slot.dec = SbrDecoder::new(fs_sbr, n_ch)?;
        slot.hdr = hdr;
        match n {
            1 => slot.dec.fill_core_f32(&[planar[e.plane].as_slice()])?,
            2 => slot.dec.fill_core_f32(&[
                planar[e.plane].as_slice(),
                planar[e.plane + 1].as_slice(),
            ])?,
            _ => return Err(Error::Format("SBR element plane missing")),
        };
        let n_out = slot.dec.upsample_prepared()?;
        if n_out != n && !(lone_ok && n == 1 && n_out == 2) {
            return Err(Error::Format("SBR plane count mismatch"));
        }
        write_element(out, e.plane, n_out, &slot.dec);
        n_out
    };
    *out_n = e.plane + n_out;
    Ok(())
}

fn write_element(out: &mut Vec<Vec<f32>>, plane: usize, n_out: usize, dec: &SbrDecoder) {
    if out.len() < plane + n_out {
        out.resize_with(plane + n_out, || Vec::with_capacity(2048));
    }
    for i in 0..n_out {
        write_f32(&mut out[plane + i], dec.pcm_plane(i));
    }
}

fn write_f32(dst: &mut Vec<f32>, src: &[f32]) {
    if dst.len() != src.len() {
        dst.resize(src.len(), 0.0);
    }
    dst.copy_from_slice(src);
}

fn take_pending(
    pending: &mut Vec<((ElemKind, u8), Box<SbrExtensionData>)>,
    key: (ElemKind, u8),
) -> Option<Box<SbrExtensionData>> {
    pending
        .iter()
        .position(|(k, _)| *k == key)
        .map(|i| pending.remove(i).1)
}

fn layout(
    planar: &mut Vec<Vec<f32>>,
    order: Option<&[PlaneMap]>,
    mix_down_mono: bool,
    duplicate_mono: bool,
) {
    if let Some(order) = order {
        reorder(planar, order);
    }
    if mix_down_mono {
        if let Some(order) = order {
            let mono = mono_mix(planar, order);
            if planar.is_empty() {
                planar.push(mono);
            } else {
                planar[0] = mono;
                planar.truncate(1);
            }
        } else if let Some((left, rest)) = planar.split_first_mut() {
            if let Some(right) = rest.first() {
                for (a, b) in left.iter_mut().zip(right.iter()) {
                    *a = 0.5 * (*a + *b);
                }
            }
            planar.truncate(1);
        }
    } else if duplicate_mono {
        if planar.len() == 1 {
            planar.push(Vec::with_capacity(planar[0].len()));
        }
        if planar.len() >= 2 {
            let (left, rest) = planar.split_at_mut(1);
            rest[0].clear();
            rest[0].extend_from_slice(&left[0]);
        }
    }
}
