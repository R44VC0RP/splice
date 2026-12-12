use crate::fonts::FontRegistry;
use crate::media_store::MediaStore;
use crate::motion::{PreparedMotion, apply_cameras, render_graphics};
use crate::types::{FpsRational, MediaKind, MotionKind, Project, TrackKind, normalize_even_dims};
use crate::video_decoder::FileKey;
use fframes::usvgr;
use fframes::{
    AudioMap, Color, Duration, FFramesContext, FFramesMode, Frame, FrameRenderer, RgbaFrame, Svgr,
    TimeBase, Video, VideoDecodersWorker, VideoSize,
};
use fframes_skia_renderer::{SkiaFrameRenderer, metal::SkiaMetalCtx};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use tokio::sync::oneshot;

#[derive(Debug, Clone)]
pub struct PreparedVideoClip {
    pub start: usize,
    pub end: usize,
    pub in_frame: usize,
    pub kind: MediaKind,
    pub file: FileKey,
}

#[derive(Debug, Clone)]
pub struct PreparedVideoTrack {
    pub clips: Vec<PreparedVideoClip>,
}

impl PreparedVideoTrack {
    pub fn clip_at(&self, n: usize) -> Option<&PreparedVideoClip> {
        // Last matching clip wins if overlapping clips ever occur on the same track.
        self.clips.iter().rev().find(|c| c.start <= n && n < c.end)
    }
}

#[derive(Debug, Clone)]
pub struct PreparedAudioClip {
    pub media_id: String,
    pub kind: MediaKind,
    pub file: FileKey,
    pub start: usize,
    pub end: usize,
    pub in_frame: usize,
    pub gain_db: f32,
    pub fade_in: usize,
    pub fade_out: usize,
}

/// Immutable, pre-indexed snapshot of a loaded project ready for both preview and export.
#[derive(Debug, Clone)]
pub struct LoadedProject {
    #[allow(dead_code)]
    pub dir: PathBuf,
    /// Project dimensions normalized once (rounded down to even, min 2) for both preview & export.
    pub width: usize,
    pub height: usize,
    /// Exact rational project frame rate (e.g. `30000/1001` for 29.97).
    pub fps: FpsRational,
    pub duration_frames: usize,
    /// Visible (non-hidden) video tracks ordered bottom-to-top for compositing (`muted` is audio-only).
    pub video_tracks: Vec<PreparedVideoTrack>,
    /// Audible clips on audio tracks (respecting track mute/solo and clip mute).
    pub audio_clips: Vec<PreparedAudioClip>,
    /// Visible camera motion layers in `project.motion` array order (applied to media stack below graphics).
    pub cameras: Vec<PreparedMotion>,
    /// Visible graphic motion layers in `project.motion` array order (drawn bottom-to-top above media).
    pub graphics: Vec<PreparedMotion>,
}

impl LoadedProject {
    pub fn build(
        dir: PathBuf,
        project: &Project,
        files: &HashMap<String, FileKey>,
        fonts: &FontRegistry,
    ) -> Result<Self, String> {
        let (width, height) = normalize_even_dims(project.width, project.height)?;
        let fps = FpsRational::from_f64(project.fps)?;
        let duration_frames = project.timeline_frames();

        let media_by_id: HashMap<&str, _> = project
            .media
            .iter()
            .map(|m| (m.id.as_str(), m))
            .collect();
        let track_by_id: HashMap<&str, _> = project
            .tracks
            .iter()
            .map(|t| (t.id.as_str(), t))
            .collect();

        // Video tracks bottom-to-top (project.tracks[0] is on top).
        // `muted` is audio-only; `hidden` omits a video track from drawing and occlusion.
        let mut video_tracks = Vec::new();
        for track in project.tracks.iter().rev() {
            if track.kind != TrackKind::Video || track.hidden.unwrap_or(false) {
                continue;
            }
            let mut clips = Vec::new();
            for clip in &project.clips {
                if clip.track != track.id {
                    continue;
                }
                let dur = clip.dur_u();
                if dur == 0 {
                    continue;
                }
                let Some(media) = media_by_id.get(clip.media.as_str()) else {
                    continue;
                };
                if media.kind == MediaKind::Audio {
                    continue;
                }
                // Missing/unresolved media is omitted so it renders as black.
                let Some(file) = files.get(&media.id) else {
                    continue;
                };
                clips.push(PreparedVideoClip {
                    start: clip.start_u(),
                    end: clip.end_u(),
                    in_frame: clip.in_u(),
                    kind: media.kind,
                    file: file.clone(),
                });
            }
            video_tracks.push(PreparedVideoTrack { clips });
        }

        // Audible clips for export: audio tracks only (video-track clips are picture-only).
        // If any audio track is soloed, only soloed audio tracks sound; mute still wins.
        let any_audio_solo = project
            .tracks
            .iter()
            .any(|t| t.kind == TrackKind::Audio && t.solo.unwrap_or(false));

        let mut audio_clips = Vec::new();
        for clip in &project.clips {
            let dur = clip.dur_u();
            if dur == 0 || clip.muted {
                continue;
            }
            let Some(track) = track_by_id.get(clip.track.as_str()) else {
                continue;
            };
            if track.kind != TrackKind::Audio || track.muted {
                continue;
            }
            if any_audio_solo && !track.solo.unwrap_or(false) {
                continue;
            }
            let Some(media) = media_by_id.get(clip.media.as_str()) else {
                continue;
            };
            if !media.has_audio {
                continue;
            }
            let Some(file) = files.get(&media.id) else {
                continue;
            };

            audio_clips.push(PreparedAudioClip {
                media_id: media.id.clone(),
                kind: media.kind,
                file: file.clone(),
                start: clip.start_u(),
                end: clip.end_u(),
                in_frame: clip.in_u(),
                gain_db: clip.gain + track.gain,
                fade_in: clip.fade_in_u(),
                fade_out: clip.fade_out_u(),
            });
        }

        let mut cameras = Vec::new();
        let mut graphics = Vec::new();
        for (idx, layer) in project.motion.iter().enumerate() {
            let Some(prepared) = PreparedMotion::from_raw(idx, layer, fonts) else {
                continue;
            };
            if prepared.kind == MotionKind::Camera {
                cameras.push(prepared);
            } else {
                graphics.push(prepared);
            }
        }

        Ok(Self {
            dir,
            width,
            height,
            fps,
            duration_frames,
            video_tracks,
            audio_clips,
            cameras,
            graphics,
        })
    }
}

/// `fframes::Video` implementation shared identically by preview and export.
pub struct SpliceVideo {
    loaded: Arc<LoadedProject>,
    media: Arc<MediaStore>,
    fonts: Arc<FontRegistry>,
    use_frame_cache: bool,
}

impl SpliceVideo {
    pub fn for_preview(
        loaded: Arc<LoadedProject>,
        media: Arc<MediaStore>,
        fonts: Arc<FontRegistry>,
    ) -> Self {
        Self {
            loaded,
            media,
            fonts,
            use_frame_cache: true,
        }
    }

    pub fn for_export(
        loaded: Arc<LoadedProject>,
        media: Arc<MediaStore>,
        fonts: Arc<FontRegistry>,
    ) -> Self {
        Self {
            loaded,
            media,
            fonts,
            use_frame_cache: false,
        }
    }

    fn resolve_clip_image(
        &self,
        clip: &PreparedVideoClip,
        timeline_frame: usize,
    ) -> Option<Arc<usvgr::PreloadedImageData>> {
        match clip.kind {
            MediaKind::Image => self.media.get_image(&clip.file),
            MediaKind::Video => {
                let src_frame = clip
                    .in_frame
                    .saturating_add(timeline_frame.saturating_sub(clip.start));
                match self.media.get_video_frame(
                    &clip.file,
                    src_frame,
                    self.loaded.fps,
                    self.use_frame_cache,
                ) {
                    Ok(img) => img,
                    Err(err) => {
                        eprintln!(
                            "warning: failed to decode {} at frame {src_frame}: {err}",
                            clip.file.path.display()
                        );
                        None
                    }
                }
            }
            MediaKind::Audio => None,
        }
    }
}

impl Video for SpliceVideo {
    // Trait-required defaults; runtime dimensions and exact rational fps are handled
    // via `LoadedProject`, `FFramesContext::current_video_size`, and the export mixer/muxer.
    const FPS: usize = 30;
    const WIDTH: usize = 1920;
    const HEIGHT: usize = 1080;
    const BACKGROUND_COLOR: Color = Color::BLACK;

    fn duration(&self) -> Duration<'_> {
        Duration::Frames(self.loaded.duration_frames)
    }

    fn audio(&self) -> AudioMap<'_> {
        // Export mixes audio directly with `fframes::AudioMixer` at exact `FpsRational`
        // sample positions so fractional frame rates (29.97, 23.976, 59.94) never drift.
        AudioMap::none()
    }

    fn render_frame<'a>(&'a self, frame: Frame, _ctx: &FFramesContext<'a, '_>) -> Svgr<'a> {
        let n = frame.index;
        let w = self.loaded.width;
        let h = self.loaded.height;

        // Walk top-to-bottom so we can skip decoding lower tracks completely hidden
        // behind an opaque full-frame video clip, then draw bottom-to-top.
        let mut visible_top_to_bottom: Vec<Arc<usvgr::PreloadedImageData>> =
            Vec::with_capacity(self.loaded.video_tracks.len());
        for track in self.loaded.video_tracks.iter().rev() {
            let Some(clip) = track.clip_at(n) else {
                continue;
            };
            let Some(img) = self.resolve_clip_image(clip, n) else {
                continue;
            };
            let fills_canvas = (img.width as u64) * (h as u64) == (img.height as u64) * (w as u64);
            let fully_occludes =
                clip.kind == MediaKind::Video && fills_canvas && !img.id.starts_with("vfa:");
            visible_top_to_bottom.push(img);
            if fully_occludes {
                break;
            }
        }

        let media_layers: Vec<Svgr<'a>> = visible_top_to_bottom
            .into_iter()
            .rev()
            .map(|img| {
                fframes::svgr!(
                    <image
                        href={img}
                        x="0"
                        y="0"
                        width={w}
                        height={h}
                        preserveAspectRatio="xMidYMid meet"
                    />
                )
            })
            .collect();

        // Fast path: when no camera or graphic motion layer is active on frame `n`,
        // emit the exact flat SVG tree without extra groups or motion evaluation.
        let has_active_camera = self.loaded.cameras.iter().any(|c| c.is_active(n));
        let has_active_graphic = self.loaded.graphics.iter().any(|g| g.is_active(n));

        if !has_active_camera && !has_active_graphic {
            return fframes::svgr!(
                <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox={format!("0 0 {w} {h}")}
                    width={w}
                    height={h}
                >
                    <rect x="0" y="0" width={w} height={h} fill="#000000" />
                    {media_layers}
                </svg>
            );
        }

        let fps = self.loaded.fps.as_f64();
        let transformed_media = if has_active_camera {
            apply_cameras(media_layers, &self.loaded.cameras, n, w, h, fps)
        } else {
            media_layers
        };

        let graphic_layers = if has_active_graphic {
            render_graphics(&self.loaded.graphics, n, w, h, fps, &self.fonts)
        } else {
            Vec::new()
        };

        fframes::svgr!(
            <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox={format!("0 0 {w} {h}")}
                width={w}
                height={h}
            >
                <rect x="0" y="0" width={w} height={h} fill="#000000" />
                {transformed_media}
                {graphic_layers}
            </svg>
        )
    }
}

struct GpuJob {
    tree: usvgr::Tree,
    width: u32,
    height: u32,
    reply: oneshot::Sender<Result<RgbaFrame, String>>,
}

/// Dedicated Metal/Skia thread for preview frame rasterization.
/// Keeps the Metal `DirectContext`, surface, and `RenderCache` alive on one OS thread.
pub struct PreviewGpuWorker {
    tx: mpsc::SyncSender<GpuJob>,
}

impl PreviewGpuWorker {
    pub fn spawn() -> Result<Self, String> {
        let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
        let (tx, rx) = mpsc::sync_channel::<GpuJob>(16);

        std::thread::Builder::new()
            .name("splice-metal-preview".to_string())
            .spawn(move || {
                let gpu = match SkiaMetalCtx::new(1920, 1080) {
                    Ok(g) => g,
                    Err(e) => {
                        let _ = init_tx.send(Err(format!("failed to create Metal context: {e:?}")));
                        return;
                    }
                };
                let mut renderer = SkiaFrameRenderer::new(&gpu);
                let _ = init_tx.send(Ok(()));

                while let Ok(job) = rx.recv() {
                    let res = renderer
                        .render_tree(&job.tree, Color::BLACK, job.width, job.height)
                        .map_err(|e| format!("skia render_tree failed: {e:?}"));
                    let _ = job.reply.send(res);
                }
            })
            .map_err(|e| format!("failed to spawn Metal preview thread: {e}"))?;

        init_rx
            .recv()
            .map_err(|_| "Metal preview thread exited during init".to_string())??;

        Ok(Self { tx })
    }

    pub async fn rasterize(
        &self,
        tree: usvgr::Tree,
        width: u32,
        height: u32,
    ) -> Result<RgbaFrame, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = GpuJob {
            tree,
            width,
            height,
            reply: reply_tx,
        };
        self.tx
            .send(job)
            .map_err(|_| "Metal preview worker channel closed".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Metal preview worker dropped reply".to_string())?
    }
}

/// Builds the fframes `usvgr::Tree` for a single preview frame (runs on a blocking thread
/// so decoding can proceed in parallel without blocking the Metal GPU thread).
pub fn build_preview_tree(
    loaded: Arc<LoadedProject>,
    media: Arc<MediaStore>,
    fonts: Arc<FontRegistry>,
    frame_index: usize,
    out_w: usize,
    out_h: usize,
) -> Result<usvgr::Tree, String> {
    let fps_int = loaded.fps.rounded_usize();
    let video = SpliceVideo::for_preview(Arc::clone(&loaded), media, Arc::clone(&fonts));
    let ctx = FFramesContext {
        time_base: TimeBase {
            fps: fps_int,
            sample_rate: 48_000,
        },
        mode: FFramesMode::Renderer,
        media_source: None,
        duration_in_frames: loaded.duration_frames,
        scenes: None,
        font_source: Some(fonts.as_ref()),
        abort_signal: None,
        current_video_size: VideoSize {
            width: out_w,
            height: out_h,
        },
    };

    let frame = Frame::__internal_make_for_renderer(
        frame_index,
        frame_index,
        fps_int,
        None,
        VideoDecodersWorker::new(1),
    );

    let svgr = fframes::render_frame_guarded(&video, frame, &ctx)
        .map_err(|e| format!("render_frame failed: {e}"))?;

    let usvg_options = usvgr::Options {
        font_family: fonts.default_family().to_string(),
        fast_shapes: true,
        ..Default::default()
    };
    let mut cache = usvgr::Cache::new_with_text_cache(0);

    svgr.into_svg_tree(&usvg_options, &mut cache, fonts.db())
        .map_err(|e| format!("into_svg_tree failed: {e:?}"))
}

pub fn encode_jpeg(frame: &RgbaFrame, quality: u8) -> Result<Vec<u8>, String> {
    let w = u16::try_from(frame.width)
        .map_err(|_| format!("frame width {} exceeds JPEG limit", frame.width))?;
    let h = u16::try_from(frame.height)
        .map_err(|_| format!("frame height {} exceeds JPEG limit", frame.height))?;
    let mut buf = Vec::with_capacity((frame.width as usize * frame.height as usize) / 8);
    let encoder = jpeg_encoder::Encoder::new(&mut buf, quality);
    encoder
        .encode(&frame.pixels, w, h, jpeg_encoder::ColorType::Rgba)
        .map_err(|e| format!("jpeg encode failed: {e}"))?;
    Ok(buf)
}