use fframes::ffmpeg_sys_fframes::{AVRational, av_d2q};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Exact rational frame rate (frames per second = `num / den`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FpsRational {
    pub num: i32,
    pub den: i32,
}

impl FpsRational {
    /// Recognises standard NTSC rates (23.976, 29.97, 47.952, 59.94, 119.88)
    /// as exact `N*1000 / 1001` rationals; exact integers stay `N / 1`;
    /// any other fractional rate uses FFmpeg's continued-fraction approximation (`av_d2q`).
    pub fn from_f64(fps: f64) -> Result<Self, String> {
        if !fps.is_finite() || fps <= 0.0 {
            return Err(format!("invalid project fps {fps}"));
        }

        const NTSC: &[(i32, i32, f64)] = &[
            (24_000, 1001, 0.01),
            (30_000, 1001, 0.01),
            (48_000, 1001, 0.01),
            (60_000, 1001, 0.01),
            (120_000, 1001, 0.02),
        ];
        for &(num, den, tol) in NTSC {
            if (fps - (num as f64 / den as f64)).abs() < tol {
                return Ok(Self { num, den });
            }
        }

        let rounded = fps.round();
        if (fps - rounded).abs() < 1e-6 && rounded >= 1.0 && rounded <= i32::MAX as f64 {
            return Ok(Self {
                num: rounded as i32,
                den: 1,
            });
        }

        let q = unsafe { av_d2q(fps, 100_000) };
        if q.num > 0 && q.den > 0 {
            Ok(Self {
                num: q.num,
                den: q.den,
            })
        } else {
            Ok(Self {
                num: rounded.max(1.0) as i32,
                den: 1,
            })
        }
    }

    pub fn is_integer(self) -> bool {
        self.den == 1
    }

    pub fn as_f64(self) -> f64 {
        self.num as f64 / self.den as f64
    }

    pub fn rounded_usize(self) -> usize {
        self.as_f64().round().max(1.0) as usize
    }

    /// Duration of one project frame in seconds as an `AVRational` (`den / num`).
    pub fn frame_duration_q(self) -> AVRational {
        AVRational {
            num: self.den,
            den: self.num,
        }
    }

    pub fn frames_to_seconds_f64(self, frames: usize) -> f64 {
        (frames as f64) * (self.den as f64) / (self.num as f64)
    }

    pub fn frames_to_samples(self, frames: usize, sample_rate: usize) -> usize {
        (self.frames_to_seconds_f64(frames) * sample_rate as f64).round() as usize
    }
}

/// Rounds project width and height down to even (minimum 2) in one place
/// shared by preview and export so both always render identical dimensions.
pub fn normalize_even_dims(width: usize, height: usize) -> Result<(usize, usize), String> {
    if width == 0 || height == 0 {
        return Err(format!("invalid project dimensions {width}x{height}"));
    }
    Ok((((width / 2) * 2).max(2), ((height / 2) * 2).max(2)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Video,
    Audio,
    Image,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub id: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub name: String,
    pub file: String,
    pub kind: MediaKind,
    #[serde(default)]
    #[allow(dead_code)]
    pub frames: f64,
    #[serde(default)]
    #[allow(dead_code)]
    pub seconds: f64,
    #[serde(default)]
    #[allow(dead_code)]
    pub width: Option<u32>,
    #[serde(default)]
    #[allow(dead_code)]
    pub height: Option<u32>,
    #[serde(default)]
    #[allow(dead_code)]
    pub fps: Option<f64>,
    #[serde(default)]
    pub has_audio: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Video,
    Audio,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub kind: TrackKind,
    #[serde(default)]
    #[allow(dead_code)]
    pub name: String,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub gain: f32,
    #[serde(default)]
    pub solo: Option<bool>,
    #[serde(default)]
    pub hidden: Option<bool>,
    #[serde(default)]
    #[allow(dead_code)]
    pub locked: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    #[allow(dead_code)]
    pub id: String,
    pub track: String,
    pub media: String,
    pub start: i64,
    #[serde(rename = "in")]
    pub in_frame: i64,
    pub dur: i64,
    #[serde(default)]
    pub gain: f32,
    #[serde(default)]
    pub fade_in: i64,
    #[serde(default)]
    pub fade_out: i64,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    #[allow(dead_code)]
    pub link: Option<String>,
}

impl Clip {
    pub fn start_u(&self) -> usize {
        self.start.max(0) as usize
    }

    pub fn in_u(&self) -> usize {
        self.in_frame.max(0) as usize
    }

    pub fn dur_u(&self) -> usize {
        self.dur.max(0) as usize
    }

    pub fn end_u(&self) -> usize {
        self.start_u().saturating_add(self.dur_u())
    }

    pub fn fade_in_u(&self) -> usize {
        self.fade_in.max(0) as usize
    }

    pub fn fade_out_u(&self) -> usize {
        self.fade_out.max(0) as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MotionKind {
    Title,
    LowerThird,
    Caption,
    Spotlight,
    Box,
    Ring,
    Arrow,
    Matte,
    Camera,
    Progress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Ease {
    Linear,
    Hold,
    In,
    Out,
    #[default]
    Smooth,
    Spring,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MotionAnimation {
    Fade,
    Rise,
    Pop,
    Slide,
    Type,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionKey {
    pub at: f64,
    #[serde(default)]
    pub ease: Option<Ease>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub w: Option<f64>,
    #[serde(default)]
    pub h: Option<f64>,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub rotate: Option<f64>,
    #[serde(default)]
    pub opacity: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Motion {
    #[allow(dead_code)]
    pub id: String,
    pub kind: MotionKind,
    pub start: i64,
    pub dur: i64,
    #[serde(default)]
    #[allow(dead_code)]
    pub note: Option<String>,
    #[serde(default)]
    pub take: Option<String>,
    #[serde(default)]
    pub hidden: Option<bool>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub w: Option<f64>,
    #[serde(default)]
    pub h: Option<f64>,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub rotate: Option<f64>,
    #[serde(default)]
    pub opacity: Option<f64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub accent: Option<String>,
    #[serde(default)]
    pub font: Option<String>,
    #[serde(default)]
    pub size: Option<f64>,
    #[serde(default)]
    pub weight: Option<f64>,
    #[serde(default)]
    pub radius: Option<f64>,
    #[serde(default)]
    pub stroke: Option<f64>,
    #[serde(default)]
    pub dim: Option<f64>,
    #[serde(default)]
    pub enter: Option<f64>,
    #[serde(default)]
    pub exit: Option<f64>,
    #[serde(default)]
    pub animation: Option<MotionAnimation>,
    #[serde(default)]
    pub keys: Vec<MotionKey>,
}

impl Motion {
    pub fn start_u(&self) -> usize {
        self.start.max(0) as usize
    }

    pub fn dur_u(&self) -> usize {
        self.dur.max(0) as usize
    }

    pub fn end_u(&self) -> usize {
        self.start_u().saturating_add(self.dur_u())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default)]
    #[allow(dead_code)]
    pub id: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub name: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub rev: u64,
    pub fps: f64,
    pub width: usize,
    pub height: usize,
    #[serde(default)]
    pub media: Vec<Media>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub clips: Vec<Clip>,
    #[serde(default)]
    #[allow(dead_code)]
    pub annotations: Vec<serde_json::Value>,
    #[serde(default)]
    pub motion: Vec<Motion>,
    #[serde(default)]
    #[allow(dead_code)]
    pub session: Option<String>,
}

impl Project {
    pub fn timeline_frames(&self) -> usize {
        let clip_end = self.clips.iter().map(Clip::end_u).max().unwrap_or(0);
        // An unselected alternative must never lengthen a render.
        let motion_end = self
            .motion
            .iter()
            .filter(|m| m.take.is_none() || !m.hidden.unwrap_or(false))
            .map(Motion::end_u)
            .max()
            .unwrap_or(0);
        clip_end.max(motion_end).max(1)
    }
}

#[derive(Debug, Deserialize)]
pub struct LoadRequest {
    pub dir: PathBuf,
    pub project: Project,
}

#[derive(Debug, Serialize)]
pub struct LoadResponse {
    pub frames: usize,
}

#[derive(Debug, Deserialize)]
pub struct ExportRequest {
    pub out: PathBuf,
    #[serde(default)]
    pub from: Option<usize>,
    #[serde(default)]
    pub to: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportState {
    Idle,
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExportStatus {
    pub state: ExportState,
    pub done: usize,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Default for ExportStatus {
    fn default() -> Self {
        Self {
            state: ExportState::Idle,
            done: 0,
            total: 0,
            error: None,
        }
    }
}