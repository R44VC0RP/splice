use crate::fonts::FontRegistry;
use crate::media_store::{MediaStore, SpliceMediaProvider};
use crate::scene::{LoadedProject, PreparedAudioClip, SpliceVideo};
use crate::types::{ExportState, ExportStatus};
use fframes::{
    AudioMap, AudioMixOptions, AudioMixer, AudioTimelineSamples, AudioTimestamp, AudioTrack,
    EncoderOptions, FFramesContext, FFramesLogger, FFramesLoggerVariant, FFramesMode,
    FFramesRenderBackend, FFramesRendererRuntime, RenderOptions, TimeBase, Video, VideoSize, usvgr,
};
use fframes_skia_renderer::{
    SkiaFFramesRenderer, SkiaPipelineConcurrencyPolicy, SkiaPipelineConfig, metal::SkiaMetalCtx,
};
use parking_lot::Mutex;
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use uuid::Uuid;

const EXPORT_AUDIO_SAMPLE_RATE: usize = 48_000;

pub struct ExportManager {
    state: Mutex<ExportState>,
    done: Arc<AtomicUsize>,
    total: AtomicUsize,
    error: Mutex<Option<String>>,
}

impl ExportManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ExportState::Idle),
            done: Arc::new(AtomicUsize::new(0)),
            total: AtomicUsize::new(0),
            error: Mutex::new(None),
        }
    }

    pub fn status(&self) -> ExportStatus {
        let state = *self.state.lock();
        let total = self.total.load(Ordering::Relaxed);
        let done = self.done.load(Ordering::Relaxed).min(total);
        let error = self.error.lock().clone();
        ExportStatus {
            state,
            done,
            total,
            error,
        }
    }

    pub fn start(
        self: &Arc<Self>,
        loaded: Arc<LoadedProject>,
        media: Arc<MediaStore>,
        fonts: Arc<FontRegistry>,
        out: PathBuf,
        from: Option<usize>,
        to: Option<usize>,
    ) -> Result<ExportStatus, (axum::http::StatusCode, String)> {
        let range_start = from.unwrap_or(0);
        let range_end = to
            .unwrap_or(loaded.duration_frames)
            .min(loaded.duration_frames);
        if range_start >= range_end {
            return Err((
                axum::http::StatusCode::BAD_REQUEST,
                format!(
                    "empty export range ({range_start}..{range_end}) for timeline length {}",
                    loaded.duration_frames
                ),
            ));
        }

        let total = range_end - range_start;
        {
            let mut st = self.state.lock();
            if *st == ExportState::Running {
                return Err((
                    axum::http::StatusCode::CONFLICT,
                    "export already running".to_string(),
                ));
            }
            *st = ExportState::Running;
            self.done.store(0, Ordering::Relaxed);
            self.total.store(total, Ordering::Relaxed);
            *self.error.lock() = None;
        }

        let mgr = Arc::clone(self);
        let done_counter = Arc::clone(&self.done);
        let range = range_start..range_end;

        let spawn_res = std::thread::Builder::new()
            .name("splice-export".to_string())
            .spawn(move || {
                let mut guard = ExportFinishGuard {
                    mgr: Arc::clone(&mgr),
                    resolved: false,
                };
                let outcome = catch_unwind(AssertUnwindSafe(|| {
                    run_export_job(loaded, Arc::clone(&media), fonts, &out, range, done_counter)
                }));
                media.release_all_idle_decoders();
                match outcome {
                    Ok(Ok(())) => {
                        mgr.done.store(total, Ordering::Relaxed);
                        *mgr.error.lock() = None;
                        *mgr.state.lock() = ExportState::Done;
                    }
                    Ok(Err(err)) => {
                        eprintln!("export error: {err}");
                        *mgr.error.lock() = Some(err);
                        *mgr.state.lock() = ExportState::Error;
                    }
                    Err(payload) => {
                        let msg = panic_message(&payload);
                        eprintln!("export panic: {msg}");
                        *mgr.error.lock() = Some(format!("export panicked: {msg}"));
                        *mgr.state.lock() = ExportState::Error;
                    }
                }
                guard.resolved = true;
            });

        if let Err(e) = spawn_res {
            let msg = format!("failed to spawn export thread: {e}");
            *self.error.lock() = Some(msg.clone());
            *self.state.lock() = ExportState::Error;
            return Err((axum::http::StatusCode::INTERNAL_SERVER_ERROR, msg));
        }

        Ok(self.status())
    }
}

/// Ensures the export state never stays stuck at `Running` even if cleanup unwinds.
struct ExportFinishGuard {
    mgr: Arc<ExportManager>,
    resolved: bool,
}

impl Drop for ExportFinishGuard {
    fn drop(&mut self) {
        if !self.resolved {
            *self.mgr.error.lock() = Some("export thread aborted unexpectedly".to_string());
            *self.mgr.state.lock() = ExportState::Error;
        }
    }
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path)
            .map_err(|e| format!("cannot create temp dir {}: {e}", path.display()))?;
        Ok(Self(path))
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ExportProgressLogger {
    done: Arc<AtomicUsize>,
}

impl FFramesLogger for ExportProgressLogger {
    fn log_frame(&self, _index: usize, _thread_number: usize) {
        self.done.fetch_add(1, Ordering::Relaxed);
    }

    fn success(&self, _output_path: &Path, _temp_files_dir: Option<&PathBuf>) {}

    fn warn(&self, message: &str) {
        eprintln!("fframes export warning: {message}");
    }
}

/// Mixes all audible clips at exact `FpsRational` sample bounds using `fframes::AudioMixer`
/// and writes stereo interleaved `f32le` PCM at 48 kHz to `pcm_path`.
fn mix_audio_to_pcm(
    loaded: &LoadedProject,
    active_audio_clips: &[PreparedAudioClip],
    media_provider: &SpliceMediaProvider,
    frame_range: &std::ops::Range<usize>,
    pcm_path: &Path,
) -> Result<(), String> {
    let fps = loaded.fps;
    let first_sample = fps.frames_to_samples(frame_range.start, EXPORT_AUDIO_SAMPLE_RATE);
    let end_sample = fps.frames_to_samples(frame_range.end, EXPORT_AUDIO_SAMPLE_RATE);
    let total_samples = fps.frames_to_samples(loaded.duration_frames, EXPORT_AUDIO_SAMPLE_RATE);
    let output_len = end_sample.saturating_sub(first_sample);

    // Use `fps == sample_rate` so `AudioTimestamp::Frame(sample_idx)` preserves exact
    // `usize` sample positions without f32 precision loss on long timelines.
    let sample_tb = TimeBase {
        fps: EXPORT_AUDIO_SAMPLE_RATE,
        sample_rate: EXPORT_AUDIO_SAMPLE_RATE,
    };

    let tracks: Vec<AudioTrack<'_>> = active_audio_clips
        .iter()
        .map(|c| {
            let start_s = fps.frames_to_samples(c.start, EXPORT_AUDIO_SAMPLE_RATE);
            let end_s = fps.frames_to_samples(c.end, EXPORT_AUDIO_SAMPLE_RATE);
            AudioTrack::new(
                c.media_id.as_str(),
                AudioTimestamp::Frame(start_s)..AudioTimestamp::Frame(end_s),
            )
            .offset(fps.frames_to_seconds_f64(c.in_frame) as f32)
            .gain_db(c.gain_db)
            .fade_in(fps.frames_to_seconds_f64(c.fade_in) as f32)
            .fade_out(fps.frames_to_seconds_f64(c.fade_out) as f32)
        })
        .collect();

    let audio_map = AudioMap::from(tracks);
    let resolved = audio_map
        .resolve_with_scenes::<AudioTimelineSamples>(None, &sample_tb, |_| Ok(0.0))
        .map_err(|e| format!("failed to resolve audio map: {e:?}"))?;

    let mut mixer = AudioMixer::new(
        resolved.as_ref(),
        Some(media_provider),
        EXPORT_AUDIO_SAMPLE_RATE,
        first_sample..end_sample,
        total_samples,
        AudioMixOptions::default(),
    );

    let file = File::create(pcm_path)
        .map_err(|e| format!("cannot create temp audio PCM {}: {e}", pcm_path.display()))?;
    let mut writer = BufWriter::with_capacity(256 * 1024, file);

    const BLOCK: usize = 4096;
    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];
    let mut interleaved = vec![0u8; BLOCK * 2 * 4];

    let mut offset = 0usize;
    while offset < output_len {
        let n = BLOCK.min(output_len - offset);
        mixer.render(first_sample + offset, &mut left[..n], &mut right[..n]);
        for i in 0..n {
            let l_bytes = left[i].to_le_bytes();
            let r_bytes = right[i].to_le_bytes();
            let dst = i * 8;
            interleaved[dst..dst + 4].copy_from_slice(&l_bytes);
            interleaved[dst + 4..dst + 8].copy_from_slice(&r_bytes);
        }
        writer
            .write_all(&interleaved[..n * 8])
            .map_err(|e| format!("failed to write temp audio PCM: {e}"))?;
        offset += n;
    }

    writer
        .flush()
        .map_err(|e| format!("failed to flush temp audio PCM: {e}"))?;
    Ok(())
}

fn run_export_job(
    loaded: Arc<LoadedProject>,
    media: Arc<MediaStore>,
    fonts: Arc<FontRegistry>,
    out: &Path,
    frame_range: std::ops::Range<usize>,
    done_counter: Arc<AtomicUsize>,
) -> Result<(), String> {
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create output dir {}: {e}", parent.display()))?;
        }
    }

    // 1. Decode/reuse stereo audio for all audible clips; missing or unreadable media
    //    is treated as silent rather than failing export.
    let mut media_provider = SpliceMediaProvider::default();
    let mut seen_media: HashSet<String> = HashSet::new();
    for clip in &loaded.audio_clips {
        if !seen_media.insert(clip.media_id.clone()) {
            continue;
        }
        match media.get_or_decode_audio(&clip.file) {
            Ok(Some(audio_data)) => {
                media_provider.insert_audio(clip.media_id.clone(), audio_data);
            }
            Ok(None) => {
                eprintln!(
                    "warning: missing audio media {}, treating as silent",
                    clip.file.path.display()
                );
            }
            Err(err) => {
                eprintln!(
                    "warning: skipping unreadable audio for {} ({:?}): {err}",
                    clip.file.path.display(),
                    clip.kind
                );
            }
        }
    }

    let active_audio_clips: Vec<PreparedAudioClip> = loaded
        .audio_clips
        .iter()
        .filter(|c| media_provider.has_audio(&c.media_id))
        .cloned()
        .collect();
    let has_audio = !active_audio_clips.is_empty();

    // 2. Render full-resolution video frames with fframes/Skia on Metal into our owned
    //    temp directory (cleaned up unconditionally by TempDirGuard).
    let tmp_guard = TempDirGuard::new("splice-export")?;
    let intermediate_mp4 = tmp_guard.path().join("intermediate.mp4");

    // `loaded.width` and `loaded.height` are already normalized to even (min 2).
    let out_w = loaded.width;
    let out_h = loaded.height;
    let fframes_fps = loaded.fps.rounded_usize();

    let video = SpliceVideo::for_export(Arc::clone(&loaded), media, Arc::clone(&fonts));
    let scenes = video.define_scenes();

    let logger: Arc<dyn FFramesLogger> = Arc::new(ExportProgressLogger { done: done_counter });

    // Segments already encode in parallel; keep each segment's libx264 single-threaded
    // (fframes default) so N segments don't multiply x264 thread pools and frame buffers.
    static INTERMEDIATE_X264_PARAMS: &[(&str, &str)] = &[
        ("preset", "ultrafast"),
        ("crf", "14"),
    ];
    let video_encoder_options = EncoderOptions {
        preferred_encoder: Some("libx264"),
        codec_params: Some(INTERMEDIATE_X264_PARAMS),
        gop_size: 60,
        qmin: 0,
        ..Default::default()
    };
    let audio_encoder_options = EncoderOptions {
        sample_rate: EXPORT_AUDIO_SAMPLE_RATE,
        ..Default::default()
    };

    let render_options = RenderOptions {
        media: None,
        logger: FFramesLoggerVariant::Custom(Arc::clone(&logger)),
        video_encoder_options,
        audio_encoder_options,
        tmp_files_directory: Some(tmp_guard.path()),
        frame_range: Some(frame_range.clone()),
        audio_mix: AudioMixOptions::default(),
        default_font: fonts.default_family(),
        ..Default::default()
    };

    let time_base = TimeBase {
        fps: fframes_fps,
        sample_rate: EXPORT_AUDIO_SAMPLE_RATE,
    };

    let runtime = FFramesRendererRuntime::new(time_base, &video, &scenes, None)
        .map_err(|e| format!("fframes timeline init failed: {e:?}"))?;

    let gpu = SkiaMetalCtx::new(out_w, out_h)
        .map_err(|e| format!("failed to create Metal GPU context for export: {e:?}"))?;
    let backend = SkiaFFramesRenderer::new_metal(
        &gpu,
        SkiaPipelineConfig {
            buffer_queue_size: 4,
            encoder_threads: fframes::get_thread_count().min(8),
            concurrency_policy: SkiaPipelineConcurrencyPolicy::Concurrency(2),
            ..Default::default()
        },
    )
    .map_err(|e| format!("failed to create Skia renderer: {e:?}"))?;

    let usvg_options = usvgr::Options {
        font_family: fonts.default_family().to_string(),
        fast_shapes: backend.fast_shapes(),
        ..Default::default()
    };

    let ctx = FFramesContext {
        time_base,
        mode: FFramesMode::Renderer,
        media_source: None,
        duration_in_frames: runtime.timeline.duration_in_frames,
        scenes: runtime.timeline.scenes.as_ref(),
        font_source: Some(fonts.as_ref()),
        abort_signal: None,
        current_video_size: VideoSize {
            width: out_w,
            height: out_h,
        },
    };

    backend
        .render(
            &intermediate_mp4,
            &video,
            Arc::clone(&logger),
            &usvg_options,
            &render_options,
            fonts.db(),
            &runtime.timeline,
            &ctx,
        )
        .map_err(|e| format!("fframes export render failed: {e:?}"))?;

    // 3. Mix audio at exact FpsRational timestamps (if any audible clips exist).
    let audio_pcm = tmp_guard.path().join("audio.f32");
    if has_audio {
        mix_audio_to_pcm(
            &loaded,
            &active_audio_clips,
            &media_provider,
            &frame_range,
            &audio_pcm,
        )?;
    }

    // 4. Finalize with ffmpeg:
    //    - Stamp exact rational frame rate (e.g. 30000/1001) and matching MP4 timescale
    //      with zero rounding drift.
    //    - Convert fframes' BT.601 YUV output to properly tagged BT.709 H.264 MP4
    //      (FFmpeg 9 drops CLI color tags when a -vf chain runs, so end with setparams).
    //    - Encode mixed stereo 48 kHz audio to AAC alongside video.
    let tmp_final = out.with_file_name(format!(
        ".{}.{}.tmp.mp4",
        out.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "export".to_string()),
        Uuid::new_v4()
    ));

    let fps = loaded.fps;
    let fps_str = format!("{}/{}", fps.num, fps.den);
    let tb_scale: i64 = if fps.num < 1000 { 1000 } else { 1 };
    let tb_den: i64 = i64::from(fps.num) * tb_scale;
    let pts_step: i64 = i64::from(fps.den) * tb_scale;

    let vf = if fps.is_integer() {
        "scale=in_color_matrix=bt601:out_color_matrix=bt709,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv".to_string()
    } else {
        format!(
            "settb=1/{tb_den},setpts=N*{pts_step},scale=in_color_matrix=bt601:out_color_matrix=bt709,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv"
        )
    };

    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-y", "-v", "error", "-i"]).arg(&intermediate_mp4);
    if has_audio {
        cmd.args([
            "-f",
            "f32le",
            "-ar",
            &EXPORT_AUDIO_SAMPLE_RATE.to_string(),
            "-ac",
            "2",
            "-i",
        ])
        .arg(&audio_pcm);
    }

    cmd.args(["-vf", &vf]);
    if !fps.is_integer() {
        cmd.args([
            "-r",
            &fps_str,
            "-video_track_timescale",
            &tb_den.to_string(),
        ]);
    }
    cmd.args([
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
    ]);

    if has_audio {
        cmd.args(["-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k"]);
    } else {
        cmd.args(["-map", "0:v:0", "-an"]);
    }

    cmd.args(["-movflags", "+faststart", "-f", "mp4"])
        .arg(&tmp_final);

    let output = cmd
        .output()
        .map_err(|e| format!("failed to run ffmpeg for BT.709 finalize: {e}"))?;

    if !output.status.success() {
        let _ = std::fs::remove_file(&tmp_final);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ffmpeg BT.709 finalize failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }

    std::fs::rename(&tmp_final, out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_final);
        format!("cannot move finished export to {}: {e}", out.display())
    })?;

    Ok(())
}