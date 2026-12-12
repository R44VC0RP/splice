use crate::types::{FpsRational, MediaKind, Project};
use crate::video_decoder::{FileKey, VideoFrameProvider};
use fframes::ffmpeg_sys_fframes::*;
use fframes::media::PreloadedAudioData;
use fframes::usvgr::PreloadedImageData;
use fframes::{AudioData, FontSource, MediaProvider};
use parking_lot::RwLock;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ffi::{CString, c_int};
use std::path::Path;
use std::ptr;
use std::sync::Arc;
use std::time::Duration;

/// Cap silence padding at 10 minutes to protect against corrupt container timestamps.
const MAX_AUDIO_PAD_SECONDS: f64 = 600.0;

/// Stereo 48 kHz mix rate matching `server/src/media.ts` audio proxies and export AAC.
const MIX_AUDIO_SAMPLE_RATE: u32 = 48_000;

/// Persistent media cache shared across `/load`, `/frame`, and `/export`.
/// All entries are keyed by `(path, file_size, mtime)` so unchanged files are
/// never re-read or re-decoded when clips are edited, while deleted, modified,
/// or unloaded media is evicted immediately.
pub struct MediaStore {
    images: RwLock<HashMap<FileKey, Arc<PreloadedImageData>>>,
    audio: RwLock<HashMap<FileKey, Arc<AudioData<'static>>>>,
    videos: VideoFrameProvider,
}

impl MediaStore {
    pub fn new() -> Self {
        Self {
            images: RwLock::new(HashMap::new()),
            audio: RwLock::new(HashMap::new()),
            videos: VideoFrameProvider::new(),
        }
    }

    /// Resolves `FileKey`s for all existing media in `project`, eagerly loading only
    /// still images that are not yet cached. Missing or unreadable files are treated
    /// as unresolved (black / silent) instead of failing `/load`, and any cached data
    /// for files no longer in the loaded project (or changed/deleted) is evicted.
    pub fn resolve_project_files(
        &self,
        dir: &Path,
        project: &Project,
    ) -> HashMap<String, FileKey> {
        let media_dir = dir.join("media");
        let mut resolved = HashMap::with_capacity(project.media.len());
        let mut active_keys: HashSet<FileKey> = HashSet::with_capacity(project.media.len());

        for media in &project.media {
            let full_path = media_dir.join(&media.file);
            let key = match FileKey::from_path(&full_path) {
                Ok(k) => k,
                Err(err) => {
                    eprintln!("warning: unresolved media '{}' ({err})", media.id);
                    self.evict_path(&full_path);
                    continue;
                }
            };

            if media.kind == MediaKind::Image {
                let already_loaded = self.images.read().contains_key(&key);
                if !already_loaded {
                    match load_still_image(&full_path, &media.file) {
                        Ok(img) => {
                            self.images.write().insert(key.clone(), img);
                        }
                        Err(err) => {
                            eprintln!("warning: unresolved image '{}' ({err})", media.id);
                            self.evict_path(&full_path);
                            continue;
                        }
                    }
                }
            }

            active_keys.insert(key.clone());
            resolved.insert(media.id.clone(), key);
        }

        // Evict decoders, frames, stills, and audio for media no longer in this project
        // (or superseded by a newer file size / mtime).
        self.evict_except(&active_keys);

        resolved
    }

    /// Validates that `key.path` still exists on disk with matching size/mtime.
    /// If deleted, drops all cached data for that path and returns `None`.
    /// If modified in-place, drops stale entries and returns the fresh `FileKey`.
    fn validate_file_key(&self, key: &FileKey) -> Option<FileKey> {
        match FileKey::from_path(&key.path) {
            Ok(fresh) => {
                if fresh != *key {
                    self.evict_path(&key.path);
                }
                Some(fresh)
            }
            Err(_) => {
                self.evict_path(&key.path);
                None
            }
        }
    }

    pub fn get_image(&self, key: &FileKey) -> Option<Arc<PreloadedImageData>> {
        let fresh = self.validate_file_key(key)?;
        if let Some(img) = self.images.read().get(&fresh) {
            return Some(Arc::clone(img));
        }
        let name = fresh
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "image".to_string());
        let img = load_still_image(&fresh.path, &name).ok()?;
        self.images.write().insert(fresh, Arc::clone(&img));
        Some(img)
    }

    pub fn get_video_frame(
        &self,
        key: &FileKey,
        src_proj_frame: usize,
        project_fps: FpsRational,
        use_cache: bool,
    ) -> Result<Option<Arc<PreloadedImageData>>, String> {
        let Some(fresh) = self.validate_file_key(key) else {
            return Ok(None);
        };
        self.videos
            .get_frame(&fresh, src_proj_frame, project_fps, use_cache)
    }

    pub fn get_or_decode_audio(
        &self,
        key: &FileKey,
    ) -> Result<Option<Arc<AudioData<'static>>>, String> {
        let Some(fresh) = self.validate_file_key(key) else {
            return Ok(None);
        };
        if let Some(existing) = self.audio.read().get(&fresh) {
            return Ok(Some(Arc::clone(existing)));
        }

        let preloaded = decode_all_audio_streams_stereo(&fresh.path)?;
        let data = Arc::new(AudioData::Preloaded(preloaded));
        self.audio.write().insert(fresh, Arc::clone(&data));
        Ok(Some(data))
    }

    pub fn evict_except(&self, active: &HashSet<FileKey>) {
        let mut freed = false;
        {
            let mut imgs = self.images.write();
            let before = imgs.len();
            imgs.retain(|k, _| active.contains(k));
            freed |= imgs.len() < before;
        }
        {
            let mut aud = self.audio.write();
            let before = aud.len();
            aud.retain(|k, _| active.contains(k));
            freed |= aud.len() < before;
        }
        freed |= self.videos.retain_files(active);
        if freed {
            trim_system_allocator();
        }
    }

    pub fn evict_path(&self, path: &Path) {
        let mut freed = false;
        {
            let mut imgs = self.images.write();
            let before = imgs.len();
            imgs.retain(|k, _| k.path != path);
            freed |= imgs.len() < before;
        }
        {
            let mut aud = self.audio.write();
            let before = aud.len();
            aud.retain(|k, _| k.path != path);
            freed |= aud.len() < before;
        }
        freed |= self.videos.evict_path(path);
        if freed {
            trim_system_allocator();
        }
    }

    pub fn reap_idle_decoders(&self, max_age: Duration) {
        if self.videos.reap_idle(max_age) {
            trim_system_allocator();
        }
    }

    pub fn release_all_idle_decoders(&self) {
        if self.videos.release_all_idle() {
            trim_system_allocator();
        }
    }
}

struct FormatGuard(*mut AVFormatContext);
impl Drop for FormatGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { avformat_close_input(&raw mut self.0) };
        }
    }
}

struct PacketGuard(*mut AVPacket);
impl Drop for PacketGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { av_packet_free(&raw mut self.0) };
        }
    }
}

struct FrameGuard(*mut AVFrame);
impl Drop for FrameGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { av_frame_free(&raw mut self.0) };
        }
    }
}

struct AudioStreamDecoder {
    time_base: AVRational,
    fallback_start_sec: f64,
    dec_ctx: *mut AVCodecContext,
    swr_ctx: *mut SwrContext,
    cursor_sample: Option<isize>,
}

impl Drop for AudioStreamDecoder {
    fn drop(&mut self) {
        unsafe {
            if !self.swr_ctx.is_null() {
                swr_free(&raw mut self.swr_ctx);
            }
            if !self.dec_ctx.is_null() {
                avcodec_free_context(&raw mut self.dec_ctx);
            }
        }
    }
}

impl AudioStreamDecoder {
    /// Accumulates `converted` samples from `tmp_l`/`tmp_r` into `mix_left`/`mix_right`
    /// at `self.cursor_sample` (pure unscaled linear sum, matching `server/src/media.ts`'s
    /// `amix=...:duration=longest:dropout_transition=0:normalize=0`).
    fn accumulate(
        &mut self,
        tmp_l: &[f32],
        tmp_r: &[f32],
        converted: usize,
        mix_left: &mut Vec<f32>,
        mix_right: &mut Vec<f32>,
    ) {
        if converted == 0 {
            return;
        }
        let pos = self.cursor_sample.unwrap_or(0);
        let n = converted as isize;
        self.cursor_sample = Some(pos.saturating_add(n));

        if pos + n <= 0 {
            return;
        }
        let src_start = (-pos).max(0) as usize;
        let dst_start = pos.max(0) as usize;
        let count = converted - src_start;
        let dst_end = dst_start + count;

        if dst_end > mix_left.len() {
            mix_left.resize(dst_end, 0.0_f32);
            mix_right.resize(dst_end, 0.0_f32);
        }

        let dst_l = &mut mix_left[dst_start..dst_end];
        let dst_r = &mut mix_right[dst_start..dst_end];
        let src_l = &tmp_l[src_start..src_start + count];
        let src_r = &tmp_r[src_start..src_start + count];
        for i in 0..count {
            dst_l[i] += src_l[i];
            dst_r[i] += src_r[i];
        }
    }

    unsafe fn convert_and_accumulate(
        &mut self,
        in_ptr: *const *const u8,
        in_samples: c_int,
        tmp_l: &mut Vec<f32>,
        tmp_r: &mut Vec<f32>,
        mix_left: &mut Vec<f32>,
        mix_right: &mut Vec<f32>,
    ) -> Result<(), String> {
        unsafe {
            let max_out = swr_get_out_samples(self.swr_ctx, in_samples);
            if max_out <= 0 {
                return Ok(());
            }
            let max_out_usize = max_out as usize;
            if tmp_l.len() < max_out_usize {
                tmp_l.resize(max_out_usize, 0.0_f32);
                tmp_r.resize(max_out_usize, 0.0_f32);
            }
            let out_ptrs: [*mut u8; 2] = [
                tmp_l.as_mut_ptr().cast::<u8>(),
                tmp_r.as_mut_ptr().cast::<u8>(),
            ];
            let converted = swr_convert(
                self.swr_ctx,
                out_ptrs.as_ptr(),
                max_out,
                in_ptr,
                in_samples,
            );
            if converted < 0 {
                return Err(format!("swr_convert failed with code {converted}"));
            }
            self.accumulate(tmp_l, tmp_r, converted as usize, mix_left, mix_right);
            Ok(())
        }
    }

    unsafe fn receive_frames(
        &mut self,
        frame: *mut AVFrame,
        ref_start_sec: f64,
        out_sample_rate: u32,
        tmp_l: &mut Vec<f32>,
        tmp_r: &mut Vec<f32>,
        mix_left: &mut Vec<f32>,
        mix_right: &mut Vec<f32>,
    ) -> Result<(), String> {
        unsafe {
            loop {
                av_frame_unref(frame);
                let r = avcodec_receive_frame(self.dec_ctx, frame);
                if r == AVERROR(EAGAIN) || r == AVERROR_EOF {
                    return Ok(());
                }
                if r < 0 {
                    return Err(format!("avcodec_receive_frame failed with code {r}"));
                }

                if self.cursor_sample.is_none() {
                    let pts = if (*frame).best_effort_timestamp != AV_NOPTS_VALUE {
                        (*frame).best_effort_timestamp
                    } else {
                        (*frame).pts
                    };
                    let first_sec = if pts != AV_NOPTS_VALUE {
                        pts as f64 * av_q2d(self.time_base)
                    } else {
                        self.fallback_start_sec
                    };
                    let delta_sec = (first_sec - ref_start_sec).min(MAX_AUDIO_PAD_SECONDS);
                    let delta_samples = if delta_sec.is_finite() {
                        (delta_sec * f64::from(out_sample_rate)).round() as isize
                    } else {
                        0
                    };
                    self.cursor_sample = Some(delta_samples);
                }

                let in_samples = (*frame).nb_samples;
                if in_samples > 0 {
                    let in_ptr = (*frame).extended_data.cast::<*const u8>();
                    self.convert_and_accumulate(
                        in_ptr,
                        in_samples,
                        tmp_l,
                        tmp_r,
                        mix_left,
                        mix_right,
                    )?;
                }
            }
        }
    }
}

/// Decodes and linearly sums ALL audio streams in `path` in a single demux pass into
/// one stereo 48 kHz `PreloadedAudioData`, aligning each stream independently against
/// source time 0 (start of the video stream, or container start for audio-only media).
///
/// Matches `server/src/media.ts`'s `amix=inputs=N:duration=longest:dropout_transition=0:normalize=0`
/// to stereo 48 kHz while keeping memory bounded to one stereo mix buffer.
fn decode_all_audio_streams_stereo(path: &Path) -> Result<PreloadedAudioData<'static>, String> {
    let c_path = CString::new(path.to_string_lossy().as_ref())
        .map_err(|_| format!("invalid path {}", path.display()))?;

    unsafe {
        let mut raw_fmt: *mut AVFormatContext = ptr::null_mut();
        let ret = avformat_open_input(
            &raw mut raw_fmt,
            c_path.as_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        );
        if ret < 0 {
            if !raw_fmt.is_null() {
                avformat_close_input(&raw mut raw_fmt);
            }
            return Err(format!("could not open audio file {}", path.display()));
        }
        let fmt = FormatGuard(raw_fmt);

        if avformat_find_stream_info(fmt.0, ptr::null_mut()) < 0 {
            return Err(format!("could not find stream info in {}", path.display()));
        }

        // Source time 0: start of best video stream, or container start for audio-only media.
        let video_idx = av_find_best_stream(
            fmt.0,
            AVMediaType::AVMEDIA_TYPE_VIDEO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );
        let ref_start_sec = if video_idx >= 0 {
            let vst = *(*fmt.0).streams.offset(video_idx as isize);
            if (*vst).start_time != AV_NOPTS_VALUE {
                (*vst).start_time as f64 * av_q2d((*vst).time_base)
            } else {
                0.0
            }
        } else if (*fmt.0).start_time != AV_NOPTS_VALUE {
            (*fmt.0).start_time as f64 / f64::from(AV_TIME_BASE)
        } else {
            0.0
        };

        let nb_streams = (*fmt.0).nb_streams as usize;
        let streams = std::slice::from_raw_parts((*fmt.0).streams, nb_streams);
        let mut decoders: Vec<AudioStreamDecoder> = Vec::new();
        let mut stream_to_dec: HashMap<i32, usize> = HashMap::new();

        for (idx, &st) in streams.iter().enumerate() {
            if st.is_null() || (*st).codecpar.is_null() {
                continue;
            }
            if (*(*st).codecpar).codec_type != AVMediaType::AVMEDIA_TYPE_AUDIO {
                continue;
            }

            let codec = avcodec_find_decoder((*(*st).codecpar).codec_id);
            if codec.is_null() {
                eprintln!(
                    "warning: unsupported audio codec on stream {idx} of {}",
                    path.display()
                );
                continue;
            }

            let mut dec_ctx = avcodec_alloc_context3(codec);
            if dec_ctx.is_null() {
                continue;
            }
            if avcodec_parameters_to_context(dec_ctx, (*st).codecpar) < 0
                || avcodec_open2(dec_ctx, codec, ptr::null_mut()) < 0
            {
                avcodec_free_context(&raw mut dec_ctx);
                eprintln!(
                    "warning: could not open audio decoder on stream {idx} of {}",
                    path.display()
                );
                continue;
            }

            let in_rate = (*dec_ctx).sample_rate;
            if in_rate <= 0 || (*dec_ctx).sample_fmt == AVSampleFormat::AV_SAMPLE_FMT_NONE {
                avcodec_free_context(&raw mut dec_ctx);
                continue;
            }

            let mut out_layout: AVChannelLayout = std::mem::zeroed();
            av_channel_layout_default(&raw mut out_layout, 2);

            let mut in_layout = (*dec_ctx).ch_layout;
            let mut owned_in_layout = false;
            if in_layout.order == AVChannelOrder::AV_CHANNEL_ORDER_UNSPEC {
                in_layout = std::mem::zeroed();
                av_channel_layout_default(
                    &raw mut in_layout,
                    (*dec_ctx).ch_layout.nb_channels.max(1),
                );
                owned_in_layout = true;
            }

            let mut swr_ctx: *mut SwrContext = ptr::null_mut();
            let swr_ret = swr_alloc_set_opts2(
                &raw mut swr_ctx,
                &raw const out_layout,
                AVSampleFormat::AV_SAMPLE_FMT_FLTP,
                MIX_AUDIO_SAMPLE_RATE as c_int,
                &raw const in_layout,
                (*dec_ctx).sample_fmt,
                in_rate,
                0,
                ptr::null_mut(),
            );
            if owned_in_layout {
                av_channel_layout_uninit(&raw mut in_layout);
            }
            av_channel_layout_uninit(&raw mut out_layout);

            if swr_ret < 0 || swr_ctx.is_null() || swr_init(swr_ctx) < 0 {
                if !swr_ctx.is_null() {
                    swr_free(&raw mut swr_ctx);
                }
                avcodec_free_context(&raw mut dec_ctx);
                eprintln!(
                    "warning: could not initialize resampler on stream {idx} of {}",
                    path.display()
                );
                continue;
            }

            let fallback_start_sec = if (*st).start_time != AV_NOPTS_VALUE {
                (*st).start_time as f64 * av_q2d((*st).time_base)
            } else {
                0.0
            };

            let dec_slot = decoders.len();
            stream_to_dec.insert(idx as i32, dec_slot);
            decoders.push(AudioStreamDecoder {
                time_base: (*st).time_base,
                fallback_start_sec,
                dec_ctx,
                swr_ctx,
                cursor_sample: None,
            });
        }

        if decoders.is_empty() {
            return Err(format!("no decodable audio streams in {}", path.display()));
        }

        // Pre-allocate one stereo mix buffer from container duration to avoid 2x Vec growth spikes.
        let est_samples = if (*fmt.0).duration != AV_NOPTS_VALUE && (*fmt.0).duration > 0 {
            let dur_sec = ((*fmt.0).duration as f64 / f64::from(AV_TIME_BASE)).min(7200.0);
            ((dur_sec + 0.5) * f64::from(MIX_AUDIO_SAMPLE_RATE)) as usize
        } else {
            0
        };
        let mut mix_left: Vec<f32> = Vec::with_capacity(est_samples);
        let mut mix_right: Vec<f32> = Vec::with_capacity(est_samples);

        let pkt = PacketGuard(av_packet_alloc());
        let frame = FrameGuard(av_frame_alloc());
        if pkt.0.is_null() || frame.0.is_null() {
            return Err("failed to allocate audio AVPacket/AVFrame".to_string());
        }

        let mut tmp_l: Vec<f32> = Vec::with_capacity(8192);
        let mut tmp_r: Vec<f32> = Vec::with_capacity(8192);

        // Single sequential demux pass routing each audio packet to its stream decoder.
        loop {
            av_packet_unref(pkt.0);
            let r = av_read_frame(fmt.0, pkt.0);
            if r < 0 {
                break;
            }
            let sidx = (*pkt.0).stream_index;
            let Some(&dec_slot) = stream_to_dec.get(&sidx) else {
                continue;
            };
            let dec = &mut decoders[dec_slot];
            let sr = avcodec_send_packet(dec.dec_ctx, pkt.0.cast_const());
            if sr < 0 && sr != AVERROR(EAGAIN) && sr != AVERROR_EOF {
                // Keep going on minor corrupted packets rather than aborting whole mix.
                continue;
            }
            dec.receive_frames(
                frame.0,
                ref_start_sec,
                MIX_AUDIO_SAMPLE_RATE,
                &mut tmp_l,
                &mut tmp_r,
                &mut mix_left,
                &mut mix_right,
            )?;
        }

        // Drain every audio stream decoder and resampler at EOF.
        for dec in &mut decoders {
            let _ = avcodec_send_packet(dec.dec_ctx, ptr::null());
            dec.receive_frames(
                frame.0,
                ref_start_sec,
                MIX_AUDIO_SAMPLE_RATE,
                &mut tmp_l,
                &mut tmp_r,
                &mut mix_left,
                &mut mix_right,
            )?;
            if dec.cursor_sample.is_some() {
                dec.convert_and_accumulate(
                    ptr::null(),
                    0,
                    &mut tmp_l,
                    &mut tmp_r,
                    &mut mix_left,
                    &mut mix_right,
                )?;
            }
        }

        mix_left.shrink_to_fit();
        mix_right.shrink_to_fit();

        Ok(PreloadedAudioData {
            samples: Cow::Owned(mix_left),
            sample_rate: MIX_AUDIO_SAMPLE_RATE,
            right: Some(Cow::Owned(mix_right)),
        })
    }
}

#[cfg(target_os = "macos")]
fn trim_system_allocator() {
    unsafe extern "C" {
        fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
    }
    unsafe {
        let _ = malloc_zone_pressure_relief(ptr::null_mut(), 0);
    }
}

#[cfg(not(target_os = "macos"))]
fn trim_system_allocator() {}

fn load_still_image(path: &Path, name: &str) -> Result<Arc<PreloadedImageData>, String> {
    let bytes =
        std::fs::read(path).map_err(|e| format!("cannot read image {}: {e}", path.display()))?;
    let decoded = image::load_from_memory(&bytes)
        .map_err(|e| format!("cannot decode image {}: {e}", path.display()))?;
    let rgba = decoded.to_rgba8();
    let (w, h) = rgba.dimensions();
    let preloaded = PreloadedImageData::new(format!("img:{name}"), w, h, &rgba.into_raw());
    Ok(Arc::new(preloaded))
}

/// Lightweight `fframes::MediaProvider` backed by `Arc<AudioData<'static>>`
/// for zero-copy audio mixing during export.
#[derive(Debug, Default)]
pub struct SpliceMediaProvider {
    audio: HashMap<String, Arc<AudioData<'static>>>,
}

impl SpliceMediaProvider {
    pub fn insert_audio(&mut self, key: String, data: Arc<AudioData<'static>>) {
        self.audio.insert(key, data);
    }

    pub fn has_audio(&self, key: &str) -> bool {
        self.audio.contains_key(key)
    }
}

impl<'a> MediaProvider<'a> for SpliceMediaProvider {
    fn resolve_audio(&'a self, name: &str) -> Option<&'a AudioData<'a>> {
        self.audio.get(name).map(|a| a.as_ref())
    }

    fn resolve_image(&'a self, _name: &str) -> Option<&'a fframes::media::ImageData<'a>> {
        None
    }

    fn resolve_subtitles(&'a self, _name: &str) -> Option<&'a fframes::media::Subtitles<'a>> {
        None
    }

    fn resolve_video(&'a self, _name: &str) -> Option<&'a fframes::media::VideoMedia> {
        None
    }

    fn populate_font_source(&'a self, _font_source: &mut dyn FontSource) {}

    fn populate_image_source(
        &'a self,
        _image_data: &mut HashMap<String, Arc<PreloadedImageData>>,
    ) {
    }
}