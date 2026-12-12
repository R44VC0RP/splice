use crate::types::FpsRational;
use fframes::ffmpeg_sys_fframes::*;
use fframes::usvgr::PreloadedImageData;
use lru::LruCache;
use parking_lot::{Condvar, Mutex};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, CString, c_int};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// Strict cap on concurrently open decoders per video file (requests wait on a Condvar
/// instead of spawning unbounded decoders under parallel bursts).
const MAX_DECODERS_PER_FILE: usize = 4;

/// Global cap on open decoders across all video files to bound resident memory.
const MAX_GLOBAL_DECODERS: usize = 8;

/// Maximum decoded RGBA frame bytes retained in the preview LRU cache (256 MiB).
const FRAME_CACHE_MAX_BYTES: usize = 256 * 1024 * 1024;

static NEXT_FILE_TAG: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileKey {
    pub path: PathBuf,
    pub len: u64,
    pub mtime_ns: i128,
}

impl FileKey {
    pub fn from_path(path: &Path) -> Result<Self, String> {
        let meta = std::fs::metadata(path)
            .map_err(|e| format!("cannot stat media {}: {e}", path.display()))?;
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as i128);
        Ok(Self {
            path: path.to_path_buf(),
            len: meta.len(),
            mtime_ns,
        })
    }
}

fn av_err_str(err: c_int) -> String {
    let mut buf = [0i8; AV_ERROR_MAX_STRING_SIZE];
    unsafe {
        if av_strerror(err, buf.as_mut_ptr(), buf.len()) < 0 {
            return format!("ffmpeg error {err}");
        }
        CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SwsKey {
    src_w: i32,
    src_h: i32,
    dst_w: i32,
    dst_h: i32,
    src_fmt: AVPixelFormat,
    src_cs: c_int,
    src_range: c_int,
}

fn normalize_pix_fmt_and_range(
    fmt: AVPixelFormat,
    range: AVColorRange,
) -> (AVPixelFormat, c_int) {
    match fmt {
        AVPixelFormat::AV_PIX_FMT_YUVJ420P => (AVPixelFormat::AV_PIX_FMT_YUV420P, 1),
        AVPixelFormat::AV_PIX_FMT_YUVJ422P => (AVPixelFormat::AV_PIX_FMT_YUV422P, 1),
        AVPixelFormat::AV_PIX_FMT_YUVJ444P => (AVPixelFormat::AV_PIX_FMT_YUV444P, 1),
        AVPixelFormat::AV_PIX_FMT_YUVJ440P => (AVPixelFormat::AV_PIX_FMT_YUV440P, 1),
        other => (other, c_int::from(range == AVColorRange::AVCOL_RANGE_JPEG)),
    }
}

fn map_colorspace(cs: AVColorSpace) -> c_int {
    match cs {
        AVColorSpace::AVCOL_SPC_BT709 => SWS_CS_ITU709,
        AVColorSpace::AVCOL_SPC_FCC => SWS_CS_FCC,
        AVColorSpace::AVCOL_SPC_BT470BG | AVColorSpace::AVCOL_SPC_SMPTE170M => SWS_CS_ITU601,
        AVColorSpace::AVCOL_SPC_SMPTE240M => SWS_CS_SMPTE240M,
        AVColorSpace::AVCOL_SPC_BT2020_NCL | AVColorSpace::AVCOL_SPC_BT2020_CL => SWS_CS_BT2020,
        _ => SWS_CS_ITU601,
    }
}

fn frame_has_alpha(fmt: AVPixelFormat) -> bool {
    unsafe {
        let desc = av_pix_fmt_desc_get(fmt);
        !desc.is_null() && ((*desc).flags & AV_PIX_FMT_FLAG_ALPHA as u64) != 0
    }
}

/// Axis-aligned display transform derived from a 3x3 ISO/QuickTime display matrix
/// (`x' = ax*x + bx*y`, `y' = ay*x + by*y` with values in `{-1, 0, +1}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DisplayTransform {
    ax: i8,
    ay: i8,
    bx: i8,
    by: i8,
}

impl DisplayTransform {
    const IDENTITY: Self = Self {
        ax: 1,
        ay: 0,
        bx: 0,
        by: 1,
    };

    fn is_identity(self) -> bool {
        self == Self::IDENTITY
    }

    fn swaps_axes(self) -> bool {
        self.ax == 0 && self.by == 0
    }

    /// Parses FFmpeg's 9-element 16.16 fixed-point display matrix.
    /// Matches FFmpeg's autorotate convention (`av_display_rotation_get` returns CCW degrees
    /// to display upright; negative determinant indicates a mirror flip).
    unsafe fn from_matrix(matrix: *const i32) -> Self {
        if matrix.is_null() {
            return Self::IDENTITY;
        }
        let m = unsafe { std::slice::from_raw_parts(matrix, 9) };
        let m0 = f64::from(m[0]);
        let m1 = f64::from(m[1]);
        let m3 = f64::from(m[3]);
        let m4 = f64::from(m[4]);

        let sx = m0.hypot(m3);
        let sy = m1.hypot(m4);
        if sx < 1e-6 || sy < 1e-6 {
            return Self::IDENTITY;
        }

        // Normalize columns to unit vectors and snap to nearest axis-aligned transform.
        let det = (m0 / sx) * (m4 / sy) - (m1 / sy) * (m3 / sx);
        let flipped = det < 0.0;

        // `av_display_rotation_get` returns CCW angle in [-180, 180] needed to make the
        // frame upright. Snap to nearest 90° multiple.
        let ccw_deg = unsafe { av_display_rotation_get(matrix) };
        if !ccw_deg.is_finite() {
            return Self::IDENTITY;
        }
        let steps_ccw = ((ccw_deg / 90.0).round() as i32).rem_euclid(4);

        // Pure CCW rotation in image coordinates (+X right, +Y down):
        //   0° CCW:   (x, y) -> ( x,  y)
        //  90° CCW:   (x, y) -> ( y, -x)
        // 180° CCW:   (x, y) -> (-x, -y)
        // 270° CCW:   (x, y) -> (-y,  x)
        let mut t = match steps_ccw {
            1 => Self {
                ax: 0,
                ay: -1,
                bx: 1,
                by: 0,
            },
            2 => Self {
                ax: -1,
                ay: 0,
                bx: 0,
                by: -1,
            },
            3 => Self {
                ax: 0,
                ay: 1,
                bx: -1,
                by: 0,
            },
            _ => Self::IDENTITY,
        };

        if flipped {
            // Horizontal flip in source space before rotation (matches FFmpeg displaymatrix).
            t.ax = -t.ax;
            t.ay = -t.ay;
        }
        t
    }

    /// Applies this transform to a tightly packed RGBA8 buffer (`w x h`), returning
    /// `(new_w, new_h, transformed_rgba)`.
    fn apply_rgba(self, src: Vec<u8>, w: usize, h: usize) -> (usize, usize, Vec<u8>) {
        if self.is_identity() {
            return (w, h, src);
        }

        let (dst_w, dst_h) = if self.swaps_axes() { (h, w) } else { (w, h) };
        let mut dst = vec![0u8; dst_w * dst_h * 4];

        // Copy in 32x32 tiles as u32 pixels for cache-friendly transposition.
        const TILE: usize = 32;
        let src_px: &[u32] = bytemuck_cast_u32_slice(&src);
        let dst_px: &mut [u32] = bytemuck_cast_u32_slice_mut(&mut dst);

        let w_max = w as isize - 1;
        let h_max = h as isize - 1;
        let ax = self.ax as isize;
        let ay = self.ay as isize;
        let bx = self.bx as isize;
        let by = self.by as isize;

        // Offsets so negative axes map 0..max to max..0.
        let ox = if ax < 0 {
            w_max
        } else if bx < 0 {
            h_max
        } else {
            0
        };
        let oy = if ay < 0 {
            w_max
        } else if by < 0 {
            h_max
        } else {
            0
        };

        for ty in (0..h).step_by(TILE) {
            let y_end = (ty + TILE).min(h);
            for tx in (0..w).step_by(TILE) {
                let x_end = (tx + TILE).min(w);
                for y in ty..y_end {
                    let row = y * w;
                    let yi = y as isize;
                    for x in tx..x_end {
                        let xi = x as isize;
                        let dx = (ax * xi + bx * yi + ox) as usize;
                        let dy = (ay * xi + by * yi + oy) as usize;
                        dst_px[dy * dst_w + dx] = src_px[row + x];
                    }
                }
            }
        }

        (dst_w, dst_h, dst)
    }
}

fn bytemuck_cast_u32_slice(bytes: &[u8]) -> &[u32] {
    debug_assert_eq!(bytes.len() % 4, 0);
    debug_assert_eq!(bytes.as_ptr() as usize % std::mem::align_of::<u32>(), 0);
    unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast::<u32>(), bytes.len() / 4) }
}

fn bytemuck_cast_u32_slice_mut(bytes: &mut [u8]) -> &mut [u32] {
    debug_assert_eq!(bytes.len() % 4, 0);
    debug_assert_eq!(bytes.as_ptr() as usize % std::mem::align_of::<u32>(), 0);
    unsafe { std::slice::from_raw_parts_mut(bytes.as_mut_ptr().cast::<u32>(), bytes.len() / 4) }
}

/// Computes square-pixel display dimensions from coded `width x height` and sample aspect ratio.
/// Scales the smaller axis up so no coded detail is lost.
fn square_pixel_dims(width: i32, height: i32, sar: AVRational) -> (i32, i32) {
    if sar.num <= 0 || sar.den <= 0 || sar.num == sar.den {
        return (width, height);
    }
    if sar.num > sar.den {
        let disp_w = ((i64::from(width) * i64::from(sar.num) + i64::from(sar.den) / 2)
            / i64::from(sar.den))
        .clamp(1, 16_384) as i32;
        (disp_w, height)
    } else {
        let disp_h = ((i64::from(height) * i64::from(sar.den) + i64::from(sar.num) / 2)
            / i64::from(sar.num))
        .clamp(1, 16_384) as i32;
        (width, disp_h)
    }
}

/// A single in-process FFmpeg software video decoder with a 2-frame lookahead
/// (`current` + `next`) for exact timestamp matching across arbitrary frame rates
/// and random seeks.
pub struct VideoDecoder {
    file_tag: u64,
    fmt_ctx: *mut AVFormatContext,
    codec_ctx: *mut AVCodecContext,
    pkt: *mut AVPacket,
    current: *mut AVFrame,
    next: *mut AVFrame,
    sws_ctx: *mut SwsContext,
    sws_key: Option<SwsKey>,

    stream_index: i32,
    time_base: AVRational,
    start_time: i64,
    avg_frame_dur: i64,
    seek_threshold: i64,
    stream_transform: DisplayTransform,

    has_current: bool,
    current_pts: i64,
    has_next: bool,
    next_pts: i64,
    draining: bool,
    eof: bool,

    last_converted: Option<(i64, Arc<PreloadedImageData>)>,
}

// SAFETY: A `VideoDecoder` is never shared concurrently; it is only used while
// checked out exclusively from the pool. All FFmpeg contexts inside are owned
// exclusively by this struct.
unsafe impl Send for VideoDecoder {}

impl Drop for VideoDecoder {
    fn drop(&mut self) {
        unsafe {
            if !self.sws_ctx.is_null() {
                sws_freeContext(self.sws_ctx);
            }
            if !self.current.is_null() {
                av_frame_free(&raw mut self.current);
            }
            if !self.next.is_null() {
                av_frame_free(&raw mut self.next);
            }
            if !self.pkt.is_null() {
                av_packet_free(&raw mut self.pkt);
            }
            if !self.codec_ctx.is_null() {
                avcodec_free_context(&raw mut self.codec_ctx);
            }
            if !self.fmt_ctx.is_null() {
                avformat_close_input(&raw mut self.fmt_ctx);
            }
        }
    }
}

impl VideoDecoder {
    pub fn open(path: &Path, file_tag: u64) -> Result<Self, String> {
        let c_path = CString::new(path.to_string_lossy().as_ref())
            .map_err(|_| format!("invalid path: {}", path.display()))?;

        unsafe {
            let mut fmt_ctx: *mut AVFormatContext = ptr::null_mut();
            let ret = avformat_open_input(
                &raw mut fmt_ctx,
                c_path.as_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
            );
            if ret < 0 {
                if !fmt_ctx.is_null() {
                    avformat_close_input(&raw mut fmt_ctx);
                }
                return Err(format!(
                    "avformat_open_input({}): {}",
                    path.display(),
                    av_err_str(ret)
                ));
            }

            let ret = avformat_find_stream_info(fmt_ctx, ptr::null_mut());
            if ret < 0 {
                avformat_close_input(&raw mut fmt_ctx);
                return Err(format!(
                    "avformat_find_stream_info({}): {}",
                    path.display(),
                    av_err_str(ret)
                ));
            }

            let stream_index = av_find_best_stream(
                fmt_ctx,
                AVMediaType::AVMEDIA_TYPE_VIDEO,
                -1,
                -1,
                ptr::null_mut(),
                0,
            );
            if stream_index < 0 {
                avformat_close_input(&raw mut fmt_ctx);
                return Err(format!(
                    "no video stream in {}: {}",
                    path.display(),
                    av_err_str(stream_index)
                ));
            }

            let stream = *(*fmt_ctx).streams.offset(stream_index as isize);
            let codecpar = (*stream).codecpar;
            let codec = avcodec_find_decoder((*codecpar).codec_id);
            if codec.is_null() {
                avformat_close_input(&raw mut fmt_ctx);
                return Err(format!("unsupported video codec in {}", path.display()));
            }

            let mut codec_ctx = avcodec_alloc_context3(codec);
            if codec_ctx.is_null() {
                avformat_close_input(&raw mut fmt_ctx);
                return Err("failed to allocate AVCodecContext".to_string());
            }

            let ret = avcodec_parameters_to_context(codec_ctx, codecpar);
            if ret < 0 {
                avcodec_free_context(&raw mut codec_ctx);
                avformat_close_input(&raw mut fmt_ctx);
                return Err(format!("avcodec_parameters_to_context: {}", av_err_str(ret)));
            }

            // Frame + slice multithreading parallelizes GOP catch-up on random seeks
            // while keeping per-decoder DPB footprint modest.
            (*codec_ctx).thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
            (*codec_ctx).thread_count = 4;

            let ret = avcodec_open2(codec_ctx, codec, ptr::null_mut());
            if ret < 0 {
                avcodec_free_context(&raw mut codec_ctx);
                avformat_close_input(&raw mut fmt_ctx);
                return Err(format!("avcodec_open2: {}", av_err_str(ret)));
            }

            let pkt = av_packet_alloc();
            let current = av_frame_alloc();
            let next = av_frame_alloc();
            if pkt.is_null() || current.is_null() || next.is_null() {
                if !pkt.is_null() {
                    let mut p = pkt;
                    av_packet_free(&raw mut p);
                }
                if !current.is_null() {
                    let mut f = current;
                    av_frame_free(&raw mut f);
                }
                if !next.is_null() {
                    let mut f = next;
                    av_frame_free(&raw mut f);
                }
                avcodec_free_context(&raw mut codec_ctx);
                avformat_close_input(&raw mut fmt_ctx);
                return Err("failed to allocate AVPacket/AVFrame".to_string());
            }

            let time_base = (*stream).time_base;
            let start_time = if (*stream).start_time != AV_NOPTS_VALUE {
                (*stream).start_time
            } else {
                0
            };

            let fps_rat = if (*stream).avg_frame_rate.num > 0 && (*stream).avg_frame_rate.den > 0 {
                (*stream).avg_frame_rate
            } else if (*stream).r_frame_rate.num > 0 && (*stream).r_frame_rate.den > 0 {
                (*stream).r_frame_rate
            } else {
                AVRational { num: 30, den: 1 }
            };
            let avg_frame_dur = av_rescale_q(
                1,
                AVRational {
                    num: fps_rat.den,
                    den: fps_rat.num,
                },
                time_base,
            )
            .max(1);

            let seek_threshold = av_rescale_q(1, AVRational { num: 1, den: 1 }, time_base).max(1);

            // Read stream-level display matrix side data for rotation/flip metadata.
            let sd = av_packet_side_data_get(
                (*codecpar).coded_side_data,
                (*codecpar).nb_coded_side_data,
                AVPacketSideDataType::AV_PKT_DATA_DISPLAYMATRIX,
            );
            let stream_transform = if !sd.is_null() && (*sd).size >= 9 * std::mem::size_of::<i32>() {
                DisplayTransform::from_matrix((*sd).data.cast::<i32>())
            } else {
                DisplayTransform::IDENTITY
            };

            Ok(Self {
                file_tag,
                fmt_ctx,
                codec_ctx,
                pkt,
                current,
                next,
                sws_ctx: ptr::null_mut(),
                sws_key: None,
                stream_index,
                time_base,
                start_time,
                avg_frame_dur,
                seek_threshold,
                stream_transform,
                has_current: false,
                current_pts: i64::MIN,
                has_next: false,
                next_pts: i64::MIN,
                draining: false,
                eof: false,
                last_converted: None,
            })
        }
    }

    /// Drops the cached converted RGBA buffer so idle decoders don't hold duplicate
    /// 8+ MB RGBA images in addition to the frame LRU cache.
    pub fn clear_cached_rgba(&mut self) {
        self.last_converted = None;
    }

    /// Releases decoded `AVFrame` references and flushes the codec DPB so an idle
    /// decoder retains minimal memory.
    pub fn release_frames(&mut self) {
        unsafe {
            av_frame_unref(self.current);
            av_frame_unref(self.next);
            av_packet_unref(self.pkt);
            avcodec_flush_buffers(self.codec_ctx);
        }
        self.has_current = false;
        self.current_pts = i64::MIN;
        self.has_next = false;
        self.next_pts = i64::MIN;
        self.draining = false;
        self.eof = false;
        self.last_converted = None;
    }

    /// Exact largest stream PTS `<= start_time + src_proj_frame / project_fps`.
    /// Uses `AV_ROUND_DOWN` so integer PTS comparison `pts <= target_pts` is
    /// mathematically equivalent to exact rational `frame_time <= source_time`.
    pub fn target_pts_for(&self, src_proj_frame: usize, project_fps: FpsRational) -> i64 {
        unsafe {
            self.start_time.saturating_add(av_rescale_q_rnd(
                src_proj_frame as i64,
                project_fps.frame_duration_q(),
                self.time_base,
                AVRounding::AV_ROUND_DOWN,
            ))
        }
    }

    /// Returns a score if this decoder can advance sequentially to `target_pts` without seeking.
    /// Lower distance means closer to `target_pts`.
    fn sequential_distance(&self, target_pts: i64) -> Option<i64> {
        if !self.has_current {
            if target_pts <= self.start_time.saturating_add(self.seek_threshold) {
                return Some((target_pts - self.start_time).max(0));
            }
            return None;
        }
        if self.current_pts <= target_pts
            && target_pts.saturating_sub(self.current_pts) <= self.seek_threshold
        {
            Some(target_pts.saturating_sub(self.current_pts).max(0))
        } else {
            None
        }
    }

    fn decode_next_into(&mut self, dst: *mut AVFrame, prev_pts: Option<i64>) -> Result<Option<i64>, String> {
        if self.eof {
            return Ok(None);
        }
        unsafe {
            loop {
                av_frame_unref(dst);
                let ret = avcodec_receive_frame(self.codec_ctx, dst);
                if ret == 0 {
                    let raw_pts = if (*dst).best_effort_timestamp != AV_NOPTS_VALUE {
                        (*dst).best_effort_timestamp
                    } else if (*dst).pts != AV_NOPTS_VALUE {
                        (*dst).pts
                    } else {
                        prev_pts
                            .map(|p| p.saturating_add(self.avg_frame_dur))
                            .unwrap_or(self.start_time)
                    };
                    return Ok(Some(raw_pts));
                }
                if ret == AVERROR_EOF {
                    self.eof = true;
                    return Ok(None);
                }
                if ret != AVERROR(EAGAIN) {
                    return Err(format!("avcodec_receive_frame: {}", av_err_str(ret)));
                }
                if self.draining {
                    self.eof = true;
                    return Ok(None);
                }

                // Read packets until we get one for our video stream or hit demuxer EOF.
                let read_ret = loop {
                    av_packet_unref(self.pkt);
                    let r = av_read_frame(self.fmt_ctx, self.pkt);
                    if r < 0 || (*self.pkt).stream_index == self.stream_index {
                        break r;
                    }
                };

                if read_ret < 0 && read_ret != AVERROR_EOF {
                    av_packet_unref(self.pkt);
                    return Err(format!("av_read_frame: {}", av_err_str(read_ret)));
                }

                let send_pkt = if read_ret == AVERROR_EOF {
                    self.draining = true;
                    ptr::null()
                } else {
                    self.pkt.cast_const()
                };

                let send_ret = avcodec_send_packet(self.codec_ctx, send_pkt);
                av_packet_unref(self.pkt);
                if send_ret < 0 && send_ret != AVERROR_EOF {
                    return Err(format!("avcodec_send_packet: {}", av_err_str(send_ret)));
                }
            }
        }
    }

    fn seek_to(&mut self, seek_ts: i64) -> Result<(), String> {
        unsafe {
            let ret = av_seek_frame(
                self.fmt_ctx,
                self.stream_index,
                seek_ts,
                AVSEEK_FLAG_BACKWARD,
            );
            if ret < 0 {
                return Err(format!("av_seek_frame({seek_ts}): {}", av_err_str(ret)));
            }
            avcodec_flush_buffers(self.codec_ctx);
            av_packet_unref(self.pkt);
            av_frame_unref(self.current);
            av_frame_unref(self.next);
            self.has_current = false;
            self.current_pts = i64::MIN;
            self.has_next = false;
            self.next_pts = i64::MIN;
            self.draining = false;
            self.eof = false;
            Ok(())
        }
    }

    /// Decodes the last frame whose PTS <= `src_proj_frame / project_fps`.
    pub fn decode_frame(
        &mut self,
        src_proj_frame: usize,
        project_fps: FpsRational,
    ) -> Result<Option<Arc<PreloadedImageData>>, String> {
        let target_pts = self.target_pts_for(src_proj_frame, project_fps);

        let needs_seek = if !self.has_current {
            target_pts > self.start_time.saturating_add(self.seek_threshold)
        } else {
            target_pts < self.current_pts
                || target_pts.saturating_sub(self.current_pts) > self.seek_threshold
        };

        if needs_seek {
            self.seek_to(target_pts)?;
            if let Some(pts) = self.decode_next_into(self.current, None)? {
                self.has_current = true;
                self.current_pts = pts;
            }
            // If av_seek_frame landed after target_pts (e.g. edit-list / early B-frames),
            // retry from the beginning of the stream so we never miss an earlier frame.
            if self.has_current && self.current_pts > target_pts && target_pts > self.start_time {
                self.seek_to(self.start_time)?;
                if let Some(pts) = self.decode_next_into(self.current, None)? {
                    self.has_current = true;
                    self.current_pts = pts;
                }
            }
        }

        if !self.has_current {
            match self.decode_next_into(self.current, None)? {
                Some(pts) => {
                    self.has_current = true;
                    self.current_pts = pts;
                }
                None => return Ok(None),
            }
        }

        // Advance `current` / `next` until `current_pts <= target_pts < next_pts` or EOF.
        loop {
            if !self.has_next && !self.eof {
                if let Some(pts) = self.decode_next_into(self.next, Some(self.current_pts))? {
                    self.has_next = true;
                    self.next_pts = pts;
                }
            }

            if self.has_next && self.next_pts <= target_pts {
                std::mem::swap(&mut self.current, &mut self.next);
                self.current_pts = self.next_pts;
                self.has_next = false;
                self.next_pts = i64::MIN;
            } else {
                break;
            }
        }

        if let Some((pts, ref img)) = self.last_converted {
            if pts == self.current_pts {
                return Ok(Some(Arc::clone(img)));
            }
        }

        let img = self.convert_current_to_rgba()?;
        self.last_converted = Some((self.current_pts, Arc::clone(&img)));
        Ok(Some(img))
    }

    fn convert_current_to_rgba(&mut self) -> Result<Arc<PreloadedImageData>, String> {
        unsafe {
            let frame = self.current;
            let width = (*frame).width;
            let height = (*frame).height;
            if width <= 0 || height <= 0 {
                return Err(format!("decoded frame has invalid dimensions {width}x{height}"));
            }

            let stream = *(*self.fmt_ctx).streams.offset(self.stream_index as isize);
            let sar = av_guess_sample_aspect_ratio(self.fmt_ctx, stream, frame);
            let (dst_w, dst_h) = square_pixel_dims(width, height, sar);

            let raw_fmt: AVPixelFormat = std::mem::transmute((*frame).format);
            let (src_fmt, src_range) = normalize_pix_fmt_and_range(raw_fmt, (*frame).color_range);
            let src_cs = map_colorspace((*frame).colorspace);
            let key = SwsKey {
                src_w: width,
                src_h: height,
                dst_w,
                dst_h,
                src_fmt,
                src_cs,
                src_range,
            };

            if self.sws_ctx.is_null() || self.sws_key != Some(key) {
                if !self.sws_ctx.is_null() {
                    sws_freeContext(self.sws_ctx);
                }
                let sws_flags = if dst_w != width || dst_h != height {
                    SwsFlags::SWS_BICUBIC as c_int
                } else {
                    SwsFlags::SWS_BILINEAR as c_int
                };
                self.sws_ctx = sws_getContext(
                    width,
                    height,
                    src_fmt,
                    dst_w,
                    dst_h,
                    AVPixelFormat::AV_PIX_FMT_RGBA,
                    sws_flags,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                if self.sws_ctx.is_null() {
                    return Err("sws_getContext returned null".to_string());
                }
                sws_setColorspaceDetails(
                    self.sws_ctx,
                    sws_getCoefficients(src_cs),
                    src_range,
                    sws_getCoefficients(SWS_CS_DEFAULT),
                    1,
                    0,
                    1 << 16,
                    1 << 16,
                );
                self.sws_key = Some(key);
            }

            let byte_len = dst_w as usize * dst_h as usize * 4;
            let mut rgba = vec![0u8; byte_len];
            let dst_data = [rgba.as_mut_ptr(), ptr::null_mut(), ptr::null_mut(), ptr::null_mut()];
            let dst_linesize = [dst_w * 4, 0, 0, 0];

            let ret = sws_scale(
                self.sws_ctx,
                (*frame).data.as_ptr().cast::<*const u8>(),
                (*frame).linesize.as_ptr(),
                0,
                height,
                dst_data.as_ptr(),
                dst_linesize.as_ptr(),
            );
            if ret < 0 {
                return Err(format!("sws_scale failed: {}", av_err_str(ret)));
            }

            // Prefer per-frame display matrix side data if present, else stream-level matrix.
            let frame_sd = av_frame_get_side_data(
                frame,
                AVFrameSideDataType::AV_FRAME_DATA_DISPLAYMATRIX,
            );
            let transform = if !frame_sd.is_null()
                && (*frame_sd).size >= 9 * std::mem::size_of::<i32>()
            {
                DisplayTransform::from_matrix((*frame_sd).data.cast::<i32>())
            } else {
                self.stream_transform
            };

            let (out_w, out_h, final_rgba) =
                transform.apply_rgba(rgba, dst_w as usize, dst_h as usize);

            let has_alpha = frame_has_alpha(src_fmt);
            let preloaded = if has_alpha {
                let id = format!("vfa:{}:{}", self.file_tag, self.current_pts);
                Arc::new(PreloadedImageData::new(
                    id,
                    out_w as u32,
                    out_h as u32,
                    &final_rgba,
                ))
            } else {
                let id = format!("vf:{}:{}", self.file_tag, self.current_pts);
                Arc::new(PreloadedImageData {
                    id,
                    data: Cow::Owned(final_rgba),
                    width: out_w as u32,
                    height: out_h as u32,
                })
            };

            Ok(preloaded)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FrameCacheKey {
    file: FileKey,
    project_fps: FpsRational,
    src_proj_frame: usize,
}

struct FrameCache {
    lru: LruCache<FrameCacheKey, Arc<PreloadedImageData>>,
    current_bytes: usize,
    max_bytes: usize,
}

impl FrameCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            lru: LruCache::unbounded(),
            current_bytes: 0,
            max_bytes,
        }
    }

    fn get(&mut self, key: &FrameCacheKey) -> Option<Arc<PreloadedImageData>> {
        self.lru.get(key).map(Arc::clone)
    }

    fn put(&mut self, key: FrameCacheKey, img: Arc<PreloadedImageData>) {
        let bytes = img.data.len();
        if bytes > self.max_bytes {
            return;
        }
        if let Some(old) = self.lru.put(key, img) {
            self.current_bytes = self.current_bytes.saturating_sub(old.data.len());
        }
        self.current_bytes = self.current_bytes.saturating_add(bytes);
        while self.current_bytes > self.max_bytes {
            if let Some((_, evicted)) = self.lru.pop_lru() {
                self.current_bytes = self.current_bytes.saturating_sub(evicted.data.len());
            } else {
                break;
            }
        }
    }

    fn retain_files(&mut self, keep: &HashSet<FileKey>) -> bool {
        let remove: Vec<FrameCacheKey> = self
            .lru
            .iter()
            .filter(|(k, _)| !keep.contains(&k.file))
            .map(|(k, _)| k.clone())
            .collect();
        let any = !remove.is_empty();
        for k in remove {
            if let Some(old) = self.lru.pop(&k) {
                self.current_bytes = self.current_bytes.saturating_sub(old.data.len());
            }
        }
        any
    }

    fn evict_path(&mut self, path: &Path) -> bool {
        let remove: Vec<FrameCacheKey> = self
            .lru
            .iter()
            .filter(|(k, _)| k.file.path == path)
            .map(|(k, _)| k.clone())
            .collect();
        let any = !remove.is_empty();
        for k in remove {
            if let Some(old) = self.lru.pop(&k) {
                self.current_bytes = self.current_bytes.saturating_sub(old.data.len());
            }
        }
        any
    }
}

struct FileSlot {
    file_tag: u64,
    in_use: usize,
    idle: Vec<(VideoDecoder, Instant)>,
}

struct PoolState {
    slots: HashMap<FileKey, FileSlot>,
    total_open: usize,
}

enum CheckoutResult {
    Existing(VideoDecoder),
    OpenNew {
        file_tag: u64,
        evicted: Option<VideoDecoder>,
    },
}

/// Thread-safe bounded pool of video decoders + byte-bounded LRU cache of decoded RGBA frames.
pub struct VideoFrameProvider {
    pool: Mutex<PoolState>,
    pool_cv: Condvar,
    cache: Mutex<FrameCache>,
}

impl VideoFrameProvider {
    pub fn new() -> Self {
        unsafe {
            av_log_set_level(AV_LOG_FATAL);
        }
        Self {
            pool: Mutex::new(PoolState {
                slots: HashMap::new(),
                total_open: 0,
            }),
            pool_cv: Condvar::new(),
            cache: Mutex::new(FrameCache::new(FRAME_CACHE_MAX_BYTES)),
        }
    }

    fn checkout(
        &self,
        file: &FileKey,
        src_proj_frame: usize,
        project_fps: FpsRational,
    ) -> CheckoutResult {
        let mut state = self.pool.lock();
        loop {
            if !state.slots.contains_key(file) {
                let tag = NEXT_FILE_TAG.fetch_add(1, Ordering::Relaxed);
                state.slots.insert(
                    file.clone(),
                    FileSlot {
                        file_tag: tag,
                        in_use: 0,
                        idle: Vec::new(),
                    },
                );
            }

            let total_open = state.total_open;
            let slot = state.slots.get_mut(file).expect("slot just inserted");

            // 1. Prefer an idle decoder that can advance sequentially without seeking.
            let mut best_seq: Option<(usize, i64)> = None;
            for (i, (d, _)) in slot.idle.iter().enumerate() {
                let target_pts = d.target_pts_for(src_proj_frame, project_fps);
                if let Some(dist) = d.sequential_distance(target_pts) {
                    if best_seq.is_none_or(|(_, best_d)| dist < best_d) {
                        best_seq = Some((i, dist));
                    }
                }
            }
            if let Some((idx, _)) = best_seq {
                let (dec, _) = slot.idle.remove(idx);
                slot.in_use += 1;
                return CheckoutResult::Existing(dec);
            }

            // 2. Reuse an idle decoder of this file if we already have >= 2 for it,
            //    or if we're already at the per-file / global cap.
            let file_total = slot.in_use + slot.idle.len();
            if !slot.idle.is_empty()
                && (slot.idle.len() >= 2
                    || file_total >= MAX_DECODERS_PER_FILE
                    || total_open >= MAX_GLOBAL_DECODERS)
            {
                let (dec, _) = slot.idle.remove(0);
                slot.in_use += 1;
                return CheckoutResult::Existing(dec);
            }

            // 3. Open a new decoder if below the per-file cap.
            if file_total < MAX_DECODERS_PER_FILE {
                let file_tag = slot.file_tag;
                if total_open < MAX_GLOBAL_DECODERS {
                    slot.in_use += 1;
                    state.total_open += 1;
                    return CheckoutResult::OpenNew {
                        file_tag,
                        evicted: None,
                    };
                }

                // At global cap: try evicting the oldest idle decoder from another file.
                let oldest_other = state
                    .slots
                    .iter()
                    .filter(|(k, s)| *k != file && !s.idle.is_empty())
                    .map(|(k, s)| (k.clone(), s.idle[0].1))
                    .min_by_key(|(_, ts)| *ts)
                    .map(|(k, _)| k);

                if let Some(other_key) = oldest_other {
                    let (evicted_dec, _) = state
                        .slots
                        .get_mut(&other_key)
                        .expect("other key exists")
                        .idle
                        .remove(0);
                    let slot = state.slots.get_mut(file).expect("file slot exists");
                    slot.in_use += 1;
                    // `total_open` stays constant: 1 evicted, 1 opened.
                    return CheckoutResult::OpenNew {
                        file_tag,
                        evicted: Some(evicted_dec),
                    };
                }
            }

            // 4. All permitted decoders are actively busy: wait until one returns.
            self.pool_cv.wait(&mut state);
        }
    }

    fn checkin(&self, file: &FileKey, mut dec: Option<VideoDecoder>, use_cache: bool) {
        if let Some(ref mut d) = dec {
            if use_cache {
                // Preview frames live in FrameCache; drop duplicate RGBA reference on decoder.
                d.clear_cached_rgba();
            }
        }

        let dropped: Option<VideoDecoder>;
        {
            let mut state = self.pool.lock();
            if let Some(slot) = state.slots.get_mut(file) {
                slot.in_use = slot.in_use.saturating_sub(1);
                if let Some(d) = dec {
                    if slot.in_use + slot.idle.len() < MAX_DECODERS_PER_FILE {
                        slot.idle.push((d, Instant::now()));
                        dropped = None;
                    } else {
                        state.total_open = state.total_open.saturating_sub(1);
                        dropped = Some(d);
                    }
                } else {
                    state.total_open = state.total_open.saturating_sub(1);
                    dropped = None;
                }
            } else {
                // Slot was evicted while this decoder was checked out.
                state.total_open = state.total_open.saturating_sub(1);
                dropped = dec;
            }
            self.pool_cv.notify_all();
        }
        drop(dropped);
    }

    pub fn get_frame(
        &self,
        file: &FileKey,
        src_proj_frame: usize,
        project_fps: FpsRational,
        use_cache: bool,
    ) -> Result<Option<Arc<PreloadedImageData>>, String> {
        let cache_key = FrameCacheKey {
            file: file.clone(),
            project_fps,
            src_proj_frame,
        };
        if use_cache {
            if let Some(hit) = self.cache.lock().get(&cache_key) {
                return Ok(Some(hit));
            }
        }

        let mut dec = match self.checkout(file, src_proj_frame, project_fps) {
            CheckoutResult::Existing(d) => d,
            CheckoutResult::OpenNew { file_tag, evicted } => {
                drop(evicted);
                match VideoDecoder::open(&file.path, file_tag) {
                    Ok(d) => d,
                    Err(e) => {
                        self.checkin(file, None, use_cache);
                        return Err(e);
                    }
                }
            }
        };

        let result = dec.decode_frame(src_proj_frame, project_fps);
        match result {
            Ok(maybe_img) => {
                self.checkin(file, Some(dec), use_cache);
                if use_cache {
                    if let Some(ref img) = maybe_img {
                        self.cache.lock().put(cache_key, Arc::clone(img));
                    }
                }
                Ok(maybe_img)
            }
            Err(err) => {
                self.checkin(file, None, use_cache);
                Err(err)
            }
        }
    }

    /// Drops idle decoders untouched for at least `max_age` (freeing their DPB and frames),
    /// and flushes frames on remaining idle decoders untouched for at least half `max_age`.
    pub fn reap_idle(&self, max_age: Duration) -> bool {
        let flush_age = max_age / 2;
        let mut to_drop: Vec<VideoDecoder> = Vec::new();
        let mut flushed_any = false;
        {
            let mut state = self.pool.lock();
            let now = Instant::now();
            let mut empty_keys = Vec::new();
            for (k, slot) in state.slots.iter_mut() {
                let mut kept = Vec::with_capacity(slot.idle.len());
                for (mut dec, ts) in slot.idle.drain(..) {
                    let age = now.saturating_duration_since(ts);
                    if age >= max_age {
                        to_drop.push(dec);
                    } else {
                        if age >= flush_age && dec.has_current {
                            dec.release_frames();
                            flushed_any = true;
                        }
                        kept.push((dec, ts));
                    }
                }
                slot.idle = kept;
                if slot.in_use == 0 && slot.idle.is_empty() {
                    empty_keys.push(k.clone());
                }
            }
            for k in empty_keys {
                state.slots.remove(&k);
            }
            if !to_drop.is_empty() {
                state.total_open = state.total_open.saturating_sub(to_drop.len());
                self.pool_cv.notify_all();
            }
        }
        let dropped_any = !to_drop.is_empty();
        drop(to_drop);
        dropped_any || flushed_any
    }

    /// Releases all idle decoders immediately (e.g. after an export finishes).
    pub fn release_all_idle(&self) -> bool {
        self.reap_idle(Duration::ZERO)
    }

    /// Evicts all decoders and cached frames belonging to files not in `keep`.
    pub fn retain_files(&self, keep: &HashSet<FileKey>) -> bool {
        let cache_freed = self.cache.lock().retain_files(keep);
        let mut to_drop: Vec<VideoDecoder> = Vec::new();
        {
            let mut state = self.pool.lock();
            let remove_keys: Vec<FileKey> = state
                .slots
                .keys()
                .filter(|k| !keep.contains(*k))
                .cloned()
                .collect();
            for k in remove_keys {
                if let Some(slot) = state.slots.remove(&k) {
                    for (dec, _) in slot.idle {
                        to_drop.push(dec);
                    }
                }
            }
            if !to_drop.is_empty() {
                state.total_open = state.total_open.saturating_sub(to_drop.len());
                self.pool_cv.notify_all();
            }
        }
        let dropped_any = !to_drop.is_empty();
        drop(to_drop);
        cache_freed || dropped_any
    }

    /// Evicts all decoders and cached frames for a specific file path (e.g. deleted/changed).
    pub fn evict_path(&self, path: &Path) -> bool {
        let cache_freed = self.cache.lock().evict_path(path);
        let mut to_drop: Vec<VideoDecoder> = Vec::new();
        {
            let mut state = self.pool.lock();
            let remove_keys: Vec<FileKey> = state
                .slots
                .keys()
                .filter(|k| k.path == path)
                .cloned()
                .collect();
            for k in remove_keys {
                if let Some(slot) = state.slots.remove(&k) {
                    for (dec, _) in slot.idle {
                        to_drop.push(dec);
                    }
                }
            }
            if !to_drop.is_empty() {
                state.total_open = state.total_open.saturating_sub(to_drop.len());
                self.pool_cv.notify_all();
            }
        }
        let dropped_any = !to_drop.is_empty();
        drop(to_drop);
        cache_freed || dropped_any
    }
}